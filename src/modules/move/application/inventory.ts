import { quote,remote } from '../../../shared/infrastructure/process';
import { adoptedMoveUnit,appMoveUnit } from '../../apps/application/move';
import { replicaNames } from '../../apps/domain/replicas';
import { appSchema,type App } from '../../apps/domain/schema';
import type { Color } from '../../apps/domain/workload';
import { savedComposeScript,type SavedCompose } from '../../apps/infrastructure/compose-move';
import type { Config } from '../../config/application/config';
import { anonymous,existingEdge,inside,unique,type EdgeFacts,type VmContainer } from '../../domains/application/edge-move';
import { edgeReadScript } from '../../domains/infrastructure/edge-move';
import { orderedExtensions } from '../../extensions/application/bindings';
import { extensionMove,withTimers,type MoveProbe } from '../../extensions/application/move';
import { extensionForCliName,withExtensionDomains } from '../../extensions/application/registry';
import type { MoveBlocker,MoveInventory,MoveUnit } from '../../extensions/domain/move';
import { sharedPaths,unsafePath } from '../domain/trees';

export const inventoryOperations = { remote };

// What the old VM holds, read once. Env values and secret files are never read.
interface OldVm extends EdgeFacts {
  paths: string[];
  bundles: {path: string; images: {ref: string; local: boolean}[]}[];
  timers: Record<string, string>;
  containers: VmContainer[];
  templates?: SavedCompose[];
  volumes: {name: string; driver: string; options: boolean; labels: Record<string, string>}[];
  hosts: string[] | 'stopped' | 'unreadable';
  retired: string[];
  apps: {name: string; color: Color; release: string; app: unknown}[];
}

const words = (items: string[]) => items.map(quote).join(' ');
const jsonLines = (key: string) => `jq -R . | jq -s '{${key}: .}'`;

function readScript(c: Config, roots: string[], paths: string[], timers: string[]) {
  const edge = quote(c.edge.container), apps = c.apps.map(a => a.name);
  return `set -Eeuo pipefail
{
for p in ${words(paths)}; do if [ -e "$p" ]; then printf '%s\\n' "$p"; fi; done | ${jsonLines('paths')}
# A unit's first path is its root; the compose bundle there names its images.
for p in ${words(roots)}; do
  for f in "$p/current/compose.json" "$p/compose.json"; do
    if [ -f "$f" ]; then jq --arg p "$p" '{path: $p, images: [.services[] | {ref: .image, local: has("build")}]}' "$f"; break; fi
  done
done | jq -s '{bundles: .}'
# One that was switched off keeps its unit file, and must not come back.
for t in ${words(timers)}; do
  systemctl is-enabled --quiet "$t" 2>/dev/null || continue
  for f in "/etc/systemd/system/$t" "/etc/systemd/system/\${t%.timer}.service"; do
    if [ -f "$f" ]; then jq -n --arg n "\${f##*/}" --rawfile content "$f" '{($n): $content}'; fi
  done
done | jq -s '{timers: (add // {})}'
{ docker ps -aq | xargs -r docker inspect 2>/dev/null || true; } | jq -s '{containers: (add // [] | map({
  name: (.Name | ltrimstr("/")), running: .State.Running,
  labels: ((.Config.Labels // {}) | with_entries(select(.key | startswith("io.2server.") or startswith("com.docker.compose.")))),
  mounts: [.Mounts[]? | select(.Type == "volume") | {name: .Name, path: .Destination}],
  binds: [.Mounts[]? | select(.Type == "bind") | {source: .Source, path: .Destination}],
  image: .Config.Image, networks: ((.NetworkSettings.Networks // {}) | keys),
  health: (.State.Health.Status // ""),
  restart: (.HostConfig.RestartPolicy | if .Name == "on-failure" and .MaximumRetryCount > 0 then "on-failure:\\(.MaximumRetryCount)" elif (.Name // "") == "" then "no" else .Name end)}))}'
{ docker volume ls -q | xargs -r docker volume inspect 2>/dev/null || true; } | jq -s '{volumes: (add // [] | map({
  name: .Name, driver: .Driver, options: (((.Options // {}) | length) > 0), labels: (.Labels // {})}))}'
if [ "$(docker inspect -f '{{.State.Running}}' ${edge} 2>/dev/null || true)" = true ]; then
  docker exec ${edge} caddy adapt --config ${quote(c.edge.configPath)} --adapter caddyfile 2>/dev/null \\
    | jq '{hosts: ([.apps.http.servers[]?.routes[]?.match[]?.host[]?] | unique),
      logFiles: [.logging.logs[]?.writer | select(.output == "file") | .filename]}' || echo '{"hosts":"unreadable"}'
else
  echo '{"hosts":"stopped"}'
fi
for d in /opt/2server/extensions/*; do if [ -f "$d/retired" ]; then printf '%s\\n' "\${d##*/}"; fi; done | ${jsonLines('retired')}
for a in ${words(apps)}; do
  root=/opt/2server/apps/$a
  color=$(cat "$root/current" 2>/dev/null || true)
  case "$color" in blue|green) ;; *) continue;; esac
  release=$(cat "$root/$color.release" 2>/dev/null || true)
  file="$root/releases/$release/app.json"
  if [ -z "$release" ] || [ ! -f "$file" ] || [ ! -f "$root/releases/$release/app.env" ]; then file="$root/$color.json"; release=; fi
  jq --arg name "$a" --arg color "$color" --arg release "$release" '{name: $name, color: $color, release: $release, app: .}' "$file"
done | jq -s '{apps: .}'
${savedComposeScript(c.apps.filter(a => a.compose))}
${c.edge.mode === 'existing' ? edgeReadScript(c.edge.container) : ''}
} | jq -s add`;
}


// Everything a master move carries from the VM `from` reaches to the one `to`
// reaches, in dependency order, and what stops it. Reads only, except that
// `probe` lets a template run a check in a container on the new VM, so a preview
// leaves it out. `to` is used as passed: it may carry its
// own SSH binding, which a copy would lose.
export async function moveInventory(from: Config, to: Config, leaveBehind: string[], probe = true): Promise<MoveInventory> {
  const blockers: MoveBlocker[] = [], notes: string[] = [], probes: MoveProbe[] = [];
  const templates: {unit: MoveUnit; blockers: MoveBlocker[]; probe?: MoveProbe}[] = [];
  for (const ext of orderedExtensions(from)) {
    const instance = from.extensionApps[ext.name];
    const answer = extensionMove(from, to, ext, instance ? extensionForCliName(instance.template)! : ext);
    if (answer.note) notes.push(answer.note);
    if (!answer.unit) { blockers.push(...answer.blockers); continue; }
    const kind = from.extensions.services?.[ext.name] ? 'service' as const : 'template' as const;
    templates.push({unit: {...answer.unit, name: ext.name, kind}, blockers: answer.blockers, probe: answer.probe});
  }
  const existing = from.edge.mode === 'existing';
  const appRoot = (a: App) => `/opt/2server/apps/${a.name}`;
  const vm = JSON.parse(await inventoryOperations.remote(from, readScript(from,
    templates.map(t => t.unit.paths[0]),
    unique([...templates.flatMap(t => t.unit.paths), ...from.apps.map(appRoot)]),
    templates.flatMap(t => t.unit.timers)))) as OldVm;

  // A unit's volumes are the named ones its containers mount, and those labelled
  // as its own that nothing mounts now (a parked colour, removed receivers).
  const carry = (unit: MoveUnit, containers: OldVm['containers'], labelled: (labels: Record<string, string>) => boolean) => {
    for (const c of containers) for (const m of c.mounts) if (anonymous(m.name))
      notes.push(`${unit.name}: data in the unnamed volume ${c.name} has at ${m.path} does not move`);
    unit.volumes = unique([
      ...containers.flatMap(c => c.mounts.map(m => m.name)),
      ...vm.volumes.filter(v => labelled(v.labels)).map(v => v.name),
    ]).filter(name => !anonymous(name));
  };
  const units: MoveUnit[] = [], claimed = new Set<string>();
  const appContainers = from.apps.flatMap(a => a.compose ? Object.values(a.compose.containers) : []);
  const edgeMove = existing ? existingEdge(from, vm.containers, vm, {shared: sharedPaths, apps: appContainers}) : undefined;
  // Its directories must be ones a move may write and later delete.
  const add = (unit: MoveUnit) => {
    for (const path of unit.paths) {
      const reason = unsafePath(path);
      if (reason) blockers.push({code: 'unsafe-path', subject: unit.name, reason: `its directory ${path} is ${reason}`, fix: 'Move it to a directory of its own, then rerun'});
    }
    unit.paths = unit.paths.filter(path => !unsafePath(path));
    units.push(unit);
  };
  const addEdge = (start: MoveUnit['start']) => {
    for (const {unit, containers} of edgeMove?.parts.filter(p => p.unit.start === start) ?? []) {
      carry(unit, containers, () => false);
      add(unit);
    }
  };
  for (const name of edgeMove?.claimed ?? []) claimed.add(name);
  blockers.push(...edgeMove?.blockers ?? []);
  notes.push(...edgeMove?.notes ?? []);
  addEdge('before-open');

  for (const {unit, blockers: own, probe: check} of templates) {
    const root = unit.paths[0], bundle = vm.bundles.find(b => b.path === root);
    if (!bundle) { notes.push(`${unit.name}: not deployed on this VM; nothing of it moves`); continue; }
    const containers = vm.containers.filter(c => inside(c.labels['com.docker.compose.project.working_dir'], root));
    for (const c of containers) claimed.add(c.name);
    const projects = containers.map(c => c.labels['com.docker.compose.project']);
    carry(unit, containers, labels => projects.includes(labels['com.docker.compose.project']));
    unit.paths = unique(unit.paths.filter(p => vm.paths.includes(p)));
    unit.images = bundle.images.filter((image, i) => bundle.images.findIndex(x => x.ref === image.ref) === i);
    add(withTimers(unit, vm.timers));
    blockers.push(...own);
    if (check) probes.push(check);
  }
  addEdge('after-open');

  // An adopted App's upstream file is a file: it travels inside a directory that
  // already moves, the edge's or a shared one.
  const directories = [...sharedPaths, ...units.filter(u => u.name === 'edge').flatMap(u => u.paths)];
  const adoptedUnit = (desired: App, live: OldVm['apps'][number]) => {
    const app = appSchema.safeParse(live.app), saved = vm.templates?.find(t => t.name === desired.name);
    const redeploy = (reason: string) => blockers.push({code: 'app-release', subject: desired.name, reason, fix: `Deploy ${desired.name} again, then rerun`});
    const compose = app.data?.compose;
    if (!app.success || !compose) return redeploy('the release it serves cannot be read');
    const image = saved?.services[compose.services[live.color]]?.image;
    if (!saved || saved.owner !== from.name || saved.app !== desired.name || !image) return redeploy('its saved Compose template cannot be read');
    const containers = vm.containers.filter(c => Object.values(compose.containers).includes(c.name));
    for (const c of containers) claimed.add(c.name);
    if (saved.current !== live.color || !saved.sameImage || !saved.route || !containers.some(c => c.name === compose.containers[live.color] && c.running))
      return redeploy('what the VM serves differs from its saved Compose template');
    if (!directories.some(d => inside(compose.upstreamFile, d))) blockers.push({code: 'app-upstream', subject: desired.name,
      reason: `its upstream file ${compose.upstreamFile} is outside the directories that move`, fix: 'Keep upstream files in the Caddy project directory, then rerun'});
    const unit = adoptedMoveUnit(from, {app: app.data, color: live.color, image, networks: Object.values(saved.networks), volumes: [],
      restart: Object.fromEntries(containers.map(c => [c.name, c.restart ?? 'no']))});
    carry(unit, containers, () => false);
    unit.volumes = unique([...Object.values(saved.volumes).filter(name => vm.volumes.some(v => v.name === name)), ...unit.volumes]);
    unit.paths = unit.paths.filter(p => vm.paths.includes(p));
    add(unit);
  };

  for (const desired of from.apps) {
    const live = vm.apps.find(a => a.name === desired.name);
    if (!live) {
      // Running but never adopted here: nothing would start it on the new VM.
      if (desired.compose && vm.containers.some(c => c.running && Object.values(desired.compose!.containers).includes(c.name)))
        blockers.push({code: 'app-release', subject: desired.name, reason: 'its containers run, but this VM has no record that it was adopted', fix: `Adopt ${desired.name} again, then rerun`});
      else notes.push(`${desired.name}: not deployed on this VM; nothing of it moves`);
      continue;
    }
    if (desired.compose) { adoptedUnit(desired, live); continue; }
    const app = appSchema.safeParse(live.app);
    if (!live.release || !app.success) {
      blockers.push({code: 'app-release', subject: desired.name, reason: 'the release it serves cannot be read', fix: `Deploy ${desired.name} again, then rerun`});
      continue;
    }
    const unit = appMoveUnit(from, {app: app.data, color: live.color, release: live.release});
    const mine = (labels: Record<string, string>) => labels['io.2server.owner'] === from.name && labels['io.2server.app'] === desired.name;
    const legacy = (['blue', 'green'] as const).flatMap(color => replicaNames(from, app.data, color));
    const containers = vm.containers.filter(c => mine(c.labels) || legacy.includes(c.name));
    for (const c of containers) claimed.add(c.name);
    carry(unit, containers, mine);
    unit.paths = unit.paths.filter(p => vm.paths.includes(p));
    add(unit);
  }

  for (const volume of unique(units.flatMap(u => u.volumes))) {
    const v = vm.volumes.find(x => x.name === volume);
    if (v && (v.driver !== 'local' || v.options))
      blockers.push({code: 'volume-driver', subject: volume, reason: `its volume driver (${v.driver}${v.options ? ' with options' : ''}) cannot be copied`, fix: 'Move its data to a plain local volume'});
  }

  // What 2server does not manage would silently stop existing with the old VM.
  const edgeProject = vm.containers.find(c => c.name === from.edge.container)?.labels['com.docker.compose.project'];
  for (const c of vm.containers) {
    const project = c.labels['com.docker.compose.project'];
    if (claimed.has(c.name) || appContainers.includes(c.name)
      || c.name === from.edge.container || (edgeProject && project === edgeProject)) continue;
    if (!c.running && c.labels['io.2server.owner'] !== from.name) { if (!leaveBehind.includes(`container:${c.name}`)) notes.push(`stopped container ${c.name} is not managed by 2server; it does not move`); continue; }
    if (!c.running) continue;
    if (c.labels['io.2server.owner'] === from.name) notes.push(`container ${c.name} is not part of the config; it does not move`);
    else blockers.push({code: 'unmanaged-container', subject: `container:${c.name}`, reason: 'a running container 2server does not manage', fix: `Adopt it or deploy it as an App, or pass --leave-behind container:${c.name}`});
  }
  if (vm.hosts === 'unreadable') blockers.push({code: 'edge-unreadable', subject: 'edge', reason: 'the Caddy config cannot be read, so its hosts are unknown', fix: 'Fix the Caddyfile and reload Caddy'});
  else if (vm.hosts === 'stopped') {
    // Without it nobody would see the maintenance page.
    if (withExtensionDomains(from).domains.length) blockers.push({code: 'edge-stopped', subject: 'edge', reason: 'the web server (Caddy) of the old VM is not running', fix: `Start it on the old VM: docker start ${from.edge.container}`});
    else notes.push('the edge is not running; hand-written Caddy sites were not checked');
  }
  else {
    const {domains} = withExtensionDomains(from), known = new Set(domains.flatMap(d => d.hosts));
    // The move waits until every domain answers, so one without a site would hold it after the stop.
    for (const d of domains) if (!d.hosts.every(h => (vm.hosts as string[]).includes(h)) || (existing && !vm.sites?.includes(d.name)))
      blockers.push({code: 'unpublished-domain', subject: `domain:${d.name}`, reason: 'configured, but the web server does not serve it', fix: 'Deploy it, or remove it from the server'});
    for (const host of vm.hosts) if (!known.has(host))
      blockers.push({code: 'unmanaged-host', subject: `host:${host}`,
        reason: `served by a Caddy site that is not a declared Domain${existing ? ', so it has no maintenance page and fails while Apps are down' : ''}`,
        fix: `Declare it as a Domain (adoptDns takes over its DNS record), or pass --leave-behind host:${host}`});
  }
  const carried = new Set(units.flatMap(u => u.volumes));
  for (const v of vm.volumes) if (v.labels['io.2server.owner'] === from.name && !carried.has(v.name))
    notes.push(`volume ${v.name} belongs to no configured App or template; it does not move`);
  for (const name of vm.retired) if (!units.some(u => u.name === name))
    notes.push(`${name} was removed; its kept data does not move`);

  const checked: string[] = [];
  for (const {ready, script, ...blocker} of probes) {
    if (!probe) { notes.push(`${blocker.subject}: ${blocker.code} is checked when the move runs`); continue; }
    const result = await inventoryOperations.remote(to, `if ! docker info >/dev/null 2>&1 || ! bash -Eeuo pipefail -c ${quote(ready)} >/dev/null 2>&1; then echo waiting
elif bash -Eeuo pipefail -c ${quote(script)} >/dev/null 2>&1; then echo ok
else echo failed; fi`);
    if (result.trim() === 'failed') blockers.push(blocker);
    else if (result.trim() === 'waiting') notes.push(`${blocker.subject}: ${blocker.code} is checked once its image is on the new VM`);
    else checked.push(`${blocker.subject} ${blocker.code}`);
  }

  // A name that matches nothing is more likely a typo than something left behind.
  const known = new Set([...blockers.map(b => b.subject), ...vm.containers.map(c => `container:${c.name}`),
    ...(typeof vm.hosts === 'string' ? [] : vm.hosts.map(h => `host:${h}`))]);
  for (const item of leaveBehind) if (!known.has(item) && !(item.startsWith('host:') && typeof vm.hosts === 'string'))
    notes.push(`--leave-behind ${item} matches nothing on the old VM`);
  const left = (b: MoveBlocker) => b.code.startsWith('unmanaged-') && leaveBehind.includes(b.subject);
  for (const {code, subject} of blockers.filter(left)) notes.push(code === 'unmanaged-container'
    ? `${subject} is left behind: it stays on the old VM until server move finish stops it`
    : `${subject} is left behind: ${existing ? 'it has no maintenance page, and ' : ''}its DNS record keeps pointing at the old VM, which server move finish empties`);
  return {units, blockers: blockers.filter(b => !left(b)), notes, ...(checked.length ? {checked} : {})};
}
