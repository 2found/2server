import { quote } from '../../../shared/infrastructure/process';
import { reattachNetworks } from '../../../shared/infrastructure/app-networks';
import type { Config } from '../../config/application/config';
import { backupRoot } from '../domain/instance';
import type { MoveBlocker,MoveUnit } from '../domain/move';
import type { Extension,StatefulHooks } from '../domain/types';
import { extensionProject,extensionRoot,specOf } from './stateful';

// The move answer of an extension, and the compose-project unit that the
// stateful engine and the self-deploying templates share. Nothing here renders a
// bundle or reads a secret: the new VM starts the files copied from the old one.
export type MoveProbe = MoveBlocker & {ready: string; script: string};
export interface MoveAnswer { unit?: MoveUnit; blockers: MoveBlocker[]; note?: string; probe?: MoveProbe }

const ids = (project: string) => `ids=$(docker ps -aq --filter ${quote(`label=com.docker.compose.project=${project}`)})`;
const waitHealthy = `healthy() {
  local state attempt
  for attempt in $(seq 1 90); do
    state=$(docker inspect -f '{{.State.Running}}/{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$1" 2>/dev/null || true)
    case "$state" in true/|true/healthy) return 0;; esac
    sleep 2
  done
  echo 'A moved container did not become healthy' >&2
  return 1
}`;
// `up` brings the project up on the new VM from the copied files.
export function composeUnit(o: {name: string; project: string; paths: string[]; up: string; verify?: string; timers?: string[]}): MoveUnit {
  return {
    name: o.name, kind: 'template', start: 'after-open', paths: o.paths, volumes: [], timers: o.timers ?? [], images: [],
    scripts: {
      stop: `${ids(o.project)}
if [ -n "$ids" ]; then
  docker update --restart=no $ids >/dev/null
  docker stop $ids >/dev/null
fi`,
      resume: `${ids(o.project)}
test -n "$ids"
docker update --restart=unless-stopped $ids >/dev/null
docker start $ids >/dev/null`,
      start: o.up,
      verify: `${waitHealthy}
${ids(o.project)}
test -n "$ids"
for id in $ids; do healthy "$id"; done${o.verify ? `\n${o.verify}` : ''}`,
    },
  };
}
export const composeUp = (project: string, files: string) =>
  `docker compose -p ${quote(project)} ${files} up -d --no-build --wait --wait-timeout 150 >/dev/null
${reattachNetworks}`;

// Extra engine arguments live beside the bundle, so the next deploy drops them.
export const extraArgsFile = (project: string, extra: string[]) => `jq --arg service ${quote(project)} --argjson extra ${quote(JSON.stringify(extra).replaceAll('$', '$$$$'))} \\
  '{services:{($service):{command:(.services[$service].command + $extra)}}}' "$release/compose.json" > "$release/move.json"`;

// `c` is the server config; `hooks` are the registered template's own, and `ctx`
// is the config they expect (bound to the instance for a template App).
function statefulMove(c: Config, ext: Extension, hooks: StatefulHooks, ctx: Config, to: Config): MoveAnswer {
  const move = hooks.move ?? {};
  // Same identities as deployStateful: the engine names releases and projects by
  // the extension or instance name.
  const root = extensionRoot(ext.name), project = extensionProject(c, ext.name);
  const data = specOf(c, ext).dataPath;
  const extra = move.extraArgs?.(ctx) ?? [];
  const beforeStart = move.beforeStart?.(ctx);
  const up = `${hooks.prepareHost?.(ctx) ?? ''}
release=$(readlink -f ${quote(`${root}/current`)})
${beforeStart ? `# Never again once it runs: a rerun must not undo what the running engine did.
if [ "$(docker inspect -f '{{.State.Running}}' ${quote(project)} 2>/dev/null || true)" != true ]; then
${beforeStart}
fi` : ''}
files=(-f "$release/compose.json")
${extra.length ? `${extraArgsFile(project, extra)}
files+=(-f "$release/move.json")` : ''}
${composeUp(project, '"${files[@]}"')}
${hooks.verify?.(ctx) ?? ''}`;
  const unit = composeUnit({
    name: ext.name, project, up, verify: hooks.verify?.(ctx), timers: move.timers?.(ctx),
    paths: [root, ...(data ? [data] : []), backupRoot(ctx), ...(move.paths?.(ctx) ?? [])],
  });
  unit.start = move.start ?? 'after-open';
  unit.scripts.settle = move.settle?.(ctx);
  unit.scripts.open = move.open?.(ctx);
  unit.scripts.facts = move.facts?.(ctx);
  return {unit, blockers: move.blockers?.(ctx, ext.context?.(to) ?? to) ?? [], probe: move.probe?.(ctx)};
}

// `ext` is one configured extension, `template` the registered definition behind
// it. The hooks are taken from the template and given the bound config here.
export function extensionMove(from: Config, to: Config, ext: Extension, template: Extension): MoveAnswer {
  const bind = (c: Config) => ext.context?.(c) ?? c;
  if (ext.source) return {blockers: [], note: `${ext.name}: runs at the provider, not on this VM`};
  if (template.move) return template.move(bind(from), bind(to));
  if (template.stateful) return statefulMove(from, ext, template.stateful, bind(from), to);
  return {blockers: [{code: 'no-move-answer', subject: ext.name, reason: 'its template does not say how it moves', fix: 'Upgrade 2server, or remove it before the move'}]};
}

// Timer unit files are not under any copied path: the new VM gets the ones the
// old VM runs, installed before the switch and enabled only when the unit opens.
export function withTimers(unit: MoveUnit, files: Record<string, string>): MoveUnit {
  const timers = unit.timers.filter(t => files[t]);
  if (!timers.length) return {...unit, timers};
  const install = Object.entries(files)
    .filter(([name]) => timers.includes(name) || timers.includes(name.replace(/\.service$/, '.timer')))
    .map(([name, content]) => `printf '%s' ${quote(content)} > ${quote(`/etc/systemd/system/${name}`)}`).join('\n');
  const enable = `systemctl enable --now ${timers.map(quote).join(' ')} >/dev/null`;
  const disable = `systemctl disable --now ${timers.map(quote).join(' ')} >/dev/null 2>&1 || true
systemctl stop ${timers.map(t => quote(t.replace(/\.timer$/, '.service'))).join(' ')} 2>/dev/null || true`;
  const s = unit.scripts, opened = unit.start === 'before-open';
  return {...unit, timers, scripts: {
    ...s,
    stop: `${disable}\n${s.stop}`,
    resume: `${s.resume}\n${enable}`,
    start: `${install}\nsystemctl daemon-reload\n${s.start}${opened ? '' : `\n${enable}`}`,
    ...(opened ? {open: `${s.open ? `${s.open}\n` : ''}${enable}`} : {}),
  }};
}
