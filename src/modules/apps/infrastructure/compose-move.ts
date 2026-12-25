// The shell of a master move for adopted Compose Apps. No env value passes
// through here: the old VM is asked for names only, and the new VM reads the
// saved template from its own control snapshot.
import { quote } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import { ensureNetwork } from '../../domains/infrastructure/edge-move';
import type { MoveUnit } from '../../extensions/domain/move';
import type { App } from '../domain/schema';
import type { Color } from '../domain/workload';
import { composeProbe,ownership } from './compose';

const snapshotFile = '/opt/2server/control/current/snapshot.json';
const colors = ['blue','green'] as const;
const stateKey = (a: App) => `compose/${a.name}/template.json`;

// What the old VM runs of one adopted App, next to what its saved template says.
export interface SavedCompose {
  name: string; owner: string; app: string; current: string;
  services: Record<string, {image: string}>;
  volumes: Record<string, string>; networks: Record<string, string>;
  sameImage: boolean;   // the serving container runs the template's image
  route: boolean;       // the upstream file points at it
}
export function savedComposeScript(apps: App[]): string {
  if (!apps.length) return '';
  return `{
${apps.map(a => {
    const p = a.compose!, root = `/opt/2server/apps/${a.name}`;
    return `color=$(cat ${quote(`${root}/current`)} 2>/dev/null || true)
case "$color" in
  blue) container=${quote(p.containers.blue)}; service=${quote(p.services.blue)};;
  green) container=${quote(p.containers.green)}; service=${quote(p.services.green)};;
  *) container=;;
esac
if [ -n "$container" ] && [ -f ${snapshotFile} ]; then
  saved=$(jq -c --arg n ${quote(a.name)} --arg key ${quote(stateKey(a))} '(.state[$key] // empty) | fromjson
    | {name: $n, owner: ."x-2server".owner, app: ."x-2server".app, current: ."x-2server".current,
       services: (.services | with_entries(.value |= {image: .image})),
       volumes: ((.volumes // {}) | with_entries(.value |= .name)), networks: ((.networks // {}) | with_entries(.value |= .name))}' ${snapshotFile})
  if [ -n "$saved" ]; then
    image=$(jq -r --arg s "$service" '.services[$s].image // ""' <<< "$saved")
    wanted=$(docker image inspect -f '{{.Id}}' "$image" 2>/dev/null || true)
    same=false; if [ -n "$wanted" ] && [ "$(docker inspect -f '{{.Image}}' "$container" 2>/dev/null || true)" = "$wanted" ]; then same=true; fi
    port=$(jq -r '.port // ""' "${root}/$color.json" 2>/dev/null || true)
    route=false; if grep -qF -- "$container:$port" ${quote(p.upstreamFile)} 2>/dev/null; then route=true; fi
    jq -c --argjson same "$same" --argjson route "$route" '. + {sameImage: $same, route: $route}' <<< "$saved"
  fi
fi`;
  }).join('\n')}
} | jq -s '{templates: .}'`;
}

export const readyLoop = (probe: string, seconds: number, app: string) => `ready=false
deadline=$((SECONDS + ${seconds}))
while [ "$SECONDS" -lt "$deadline" ]; do
  remaining=$((deadline - SECONDS))
  if ${probe}; then ready=true; break; fi
  sleep 2
done
[ "$ready" = true ] || { echo ${quote(`App ${app} failed its readiness check`)} >&2; exit 1; }`;

// Compose reads $$ as one $. A `literal` template holds plain text. In an older
// one a service that a rollout rendered was escaped as a whole, and one as adoption
// captured it came from `compose config`, which wrote every field escaped except the
// environment taken from `inspect`. The new VM runs what the old one ran.
const writeTemplate = (c: Config, a: App, color: Color) => `python3 - <<'PY'
import json, os
t = json.loads(json.load(open(${JSON.stringify(snapshotFile)}))['state'][${JSON.stringify(stateKey(a))}])
meta = t['x-2server']
assert (meta['owner'], meta['app'], meta['current']) == (${JSON.stringify(c.name)}, ${JSON.stringify(a.name)}, ${JSON.stringify(color)})
def literal(v):
    if isinstance(v, str): return v.replace('$', '$$')
    if isinstance(v, list): return [literal(x) for x in v]
    if isinstance(v, dict): return {k: literal(x) for k, x in v.items()}
    return v
for key, value in t.items():
    if key != 'services': t[key] = literal(value)
for service in t['services'].values():
    for key in (list(service) if meta.get('literal') or 'io.2server.runtime' in service.get('labels', {}) else ['environment']):
        if key in service: service[key] = literal(service[key])
fd = os.open(${JSON.stringify(`/opt/2server/apps/${a.name}/move-compose.json`)}, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
os.fchmod(fd, 0o600)
with os.fdopen(fd, 'w') as f:
    json.dump(t, f)
PY`;

export interface AdoptedMove {
  app: App;                             // the spec of the serving generation
  color: Color;
  networks: string[];                   // external networks of the template
  restart: Record<string, string>;      // container name → policy, those that exist
}
export function composeMoveScripts(c: Config, o: AdoptedMove): MoveUnit['scripts'] {
  const {app: a, color} = o, p = a.compose!, root = `/opt/2server/apps/${a.name}`;
  const target = p.containers[color];
  return {
    stop: `${ownership(c,a)}
for pair in ${colors.map(k => quote(`${p.containers[k]}:${p.services[k]}`)).join(' ')}; do
  n="\${pair%%:*}"
  docker inspect "$n" >/dev/null 2>&1 || continue
  assert_container "$n" "\${pair#*:}"
  docker update --restart=no "$n" >/dev/null
  docker stop -t ${a.stopTimeoutSeconds} "$n" >/dev/null
done`,
    resume: `${Object.entries(o.restart).map(([name,policy]) => `docker update --restart=${quote(policy)} ${quote(name)} >/dev/null`).join('\n')}
docker start ${quote(target)} >/dev/null`,
    start: `${ownership(c,a)}
test "$(cat ${quote(`${root}/current`)})" = ${quote(color)}
if [ "$(docker inspect -f '{{.State.Running}}' ${quote(target)} 2>/dev/null || true)" != true ]; then
${writeTemplate(c,a,color)}
${o.networks.map(ensureNetwork).join('\n')}
docker compose -p ${quote(p.project)} -f ${quote(`${root}/move-compose.json`)} up -d --no-deps --pull never ${quote(p.services[color])} >/dev/null
fi
assert_container ${quote(target)} ${quote(p.services[color])}
rm -f ${quote(`${root}/previous`)}
if [ -f /opt/2server/security/metadata-firewall.py ]; then python3 /opt/2server/security/metadata-firewall.py; fi`,
    verify: readyLoop(composeProbe(c,a,target,true), p.gateTimeoutSeconds, a.name),
  };
}
