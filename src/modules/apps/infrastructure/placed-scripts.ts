// The VM scripts of a placed App: each step runs on one node under the App's
// lock there. Which containers a generation has comes from the master's records,
// passed in as names; a node's own files are never trusted for that.
import { quote } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import type { App } from '../domain/schema';
import type { Color } from '../domain/workload';
import { appLock, pullUnlessPresent, startBatches, waitForBatch } from './rollout';
import { mountScript, probe } from './runtime';
import { candidateReport, containerRunScript } from './workload';

export const appRoot = (a: Pick<App, 'name'>) => `/opt/2server/apps/${a.name}`;
const words = (values: string[]) => values.map(quote).join(' ');
const docker = (command: string, names: string[]) => names.length ? `docker ${command} ${words(names)} >/dev/null` : ':';
export const stopContainers = (names: string[], seconds: number) => docker(`stop -t ${seconds}`, names);
export const startContainers = (names: string[]) => docker('start', names);

export const reachScript = (guard: string) => `set -euo pipefail
if (
${guard}
) 2>/dev/null; then echo ok; else echo foreign; fi
`;
export function nodeScript(a: App, guard: string, body: string): string {
  return `set -Eeuo pipefail
${guard}
root=${appRoot(a)}
mkdir -p "$root"
${appLock(a)}
${body}
`;
}

// `left` names containers a failed rollout could not remove, per node.
export const leftFile = (color: Color) => `$root/${color}.left.json`;
const writeRecord = (file: string, nodes: Record<string, unknown[]>) =>
  Object.keys(nodes).length ? `printf '%s\\n' ${quote(JSON.stringify(nodes))} > "${file}"` : `rm -f "${file}"`;
export const writeLeft = (color: Color, nodes: Record<string, string[]>) => writeRecord(leftFile(color), nodes);
export const writeNodes = (color: Color, nodes: Record<string, number[]>) => writeRecord(`$root/${color}.nodes.json`, nodes);
// What the master recorded of every App: the serving colour, and what was left.
export const recordsScript = `set -euo pipefail
for d in /opt/2server/apps/*/; do
  jq -cn --arg app "$(basename "$d")" --arg current "$(cat "$d/current" 2>/dev/null || true)" \\
    --slurpfile blue <(cat "$d/blue.left.json" 2>/dev/null || true) --slurpfile green <(cat "$d/green.left.json" 2>/dev/null || true) \\
    --slurpfile nodes <(cat "$d/blue.nodes.json" "$d/green.nodes.json" 2>/dev/null || true) \\
    '{app: $app, current: $current, nodes: ([$nodes[] | keys[]] | unique), left: [($blue[], $green[]) | to_entries[] | {node: .key, containers: .value}]}'
done | jq -cs .
`;

// Removes containers of one colour by name, refusing any this server does not own.
export function removeContainers(c: Config, a: App, color: Color, names: string[]): string {
  return `for n in ${words(names)}; do
  docker inspect "$n" >/dev/null 2>&1 || continue
  label=$(docker inspect -f '{{index .Config.Labels "io.2server.owner"}}' "$n")
  if [ "$label" != ${quote(c.name)} ]; then
    # Earlier releases did not label containers; their saved generation contract is required.
    test -f "$root/${color}.json"
    test "$(jq -r .name "$root/${color}.json")" = ${quote(a.name)}
    test "$n" = ${quote(`two-${c.name}-${a.name}-${color}`)}
    test "$label" = '<no value>' || test -z "$label"
  fi
  docker rm -f "$n" >/dev/null
done`;
}
export function prepareScript(c: Config, a: App, color: Color, names: string[], pull: boolean): string {
  const check = pull && a.kind === 'worker' && !a.healthCheck
    ? `health=$(docker image inspect -f '{{if .Config.Healthcheck}}{{index .Config.Healthcheck.Test 0}}{{end}}' ${quote(a.image)})
case "$health" in CMD|CMD-SHELL) ;; *) echo 'Workers require an image HEALTHCHECK' >&2; exit 1;; esac` : '';
  return `${removeContainers(c, a, color, names)}
${pull ? pullUnlessPresent(a.image, `docker pull ${quote(a.image)} >/dev/null`) : ''}
${check}`;
}

export interface Start {
  color: Color;
  release: string;
  names: string[];
  // A worker gets its env and saved App with the script; the master has the release.
  worker?: {env: string; app: string; publish: string[]};
  create?: boolean;
}
// Prints `ready` or `unhealthy`; `create` leaves the containers stopped.
export function startScript(c: Config, a: App, o: Start): string {
  const {color, release, names, worker} = o;
  const setup = worker ? `install -d -m 700 /run/2server
env_file=/run/2server/${release}.env
trap 'rm -f "$env_file"' EXIT
(umask 077; printf '%s' ${quote(worker.env)} > "$env_file"; printf '%s' ${quote(worker.app)} > "$root/${color}.json")` : '';
  const volumes = !worker && a.volumeMounts.length;
  const mounts = volumes ? mountScript(c, {...a, replicas: names.length}) : '';
  const run = (name: string, i: number) => {
    const publish = worker?.publish[i];
    return `new=${quote(name)}
mount_args=()
${mounts}
${containerRunScript(c, a, {name: '"$new"', color, release, volumes: volumes ? '"${mount_args[@]}"' : '', create: o.create,
  ...(publish ? {publish: [publish]} : {}), ...(worker ? {envFile: '"$env_file"'} : {})})}
if [ -f /opt/2server/security/metadata-firewall.py ]; then python3 /opt/2server/security/metadata-firewall.py >&2; fi`;
  };
  const failed = `{ ${candidateReport('$new')}; echo unhealthy; exit 0; }`;
  const batches = startBatches(names.map((name, i) => ({name, i}))).map(batch => {
    const started = batch.map(({name, i}, at) => `${run(name, i)}${o.create ? '' : `\ndeadline[${at}]=$((SECONDS + ${a.progressDeadlineSeconds}))`}`).join('\n');
    return o.create ? started : `batch=(${words(batch.map(({name}) => name))})
deadline=()
${started}
${waitForBatch(probe(c, a, '$new', true), failed)}`;
  });
  return `${setup}
${batches.join('\n')}
echo ready`;
}
// Starts a parked generation again; prints `ready` or `unhealthy`.
export function resumeScript(c: Config, a: App, names: string[]): string {
  return `${startContainers(names)}
for new in ${words(names)}; do
  ready=false
  for attempt in $(seq 1 30); do
    if ${probe(c, a, '$new')}; then ready=true; break; fi
    sleep 2
  done
  [ "$ready" = true ] || { ${candidateReport('$new')}; echo unhealthy; exit 0; }
done
echo ready`;
}
// `held` when the node still has all of these containers.
export const heldScript = (names: string[]) => `if docker inspect ${names.map(quote).join(' ')} >/dev/null 2>&1; then echo held; else echo gone; fi`;
// `present` on a node that already runs (or holds, stopped) exactly these replicas.
export function presentScript(names: string[], ports: string[], running: boolean): string {
  return `${names.map((name, i) => `[ "$(docker inspect -f '{{range .HostConfig.PortBindings}}{{range .}}{{.HostIp}}:{{.HostPort}}{{end}}{{end}} {{.State.Running}}' ${quote(name)} 2>/dev/null)" = ${quote(`${ports[i] ?? ''} ${running}`)} ] || { echo absent; exit 0; }`).join('\n')}
echo present`;
}
// The master asks each worker replica through the tunnel, as Caddy will.
export function tunnelScript(a: App, targets: string[]): string {
  const curl = `-s --connect-timeout 2 --max-time 3 -o /dev/null -w '%{http_code}' "http://$target"${quote(a.healthPath)}`;
  return `set -euo pipefail
for target in ${words(targets)}; do
  ready=false
  for attempt in $(seq 1 15); do
    if command -v curl >/dev/null 2>&1; then code=$(curl ${curl} || true); else code=$(docker run --rm --network host curlimages/curl:8.12.1 ${curl} || true); fi
    if [[ "$code" =~ ^2[0-9][0-9]$ ]]; then ready=true; break; fi
    sleep 2
  done
  [ "$ready" = true ] || { echo unreachable; exit 0; }
done
echo ready
`;
}
export function removeAppScript(c: Config, a: App, deleteRoot: boolean): string {
  return `ids=$(docker ps -aq --filter label=io.2server.owner=${c.name} --filter label=io.2server.app=${a.name})
if [ -n "$ids" ]; then docker stop -t ${a.stopTimeoutSeconds} $ids >/dev/null; docker rm $ids >/dev/null; fi
${deleteRoot ? 'rm -rf "$root"' : ''}`;
}

export function stateScript(a: App): string {
  const files = ['blue', 'green'].flatMap(color => [[color, `${color}.json`], [`${color}Nodes`, `${color}.nodes.json`], [`${color}Left`, `${color}.left.json`]]);
  return `set -euo pipefail
root=${appRoot(a)}
saved() { if [ -s "$root/$1" ]; then cat "$root/$1"; else echo null; fi; }
jq -cn --arg current "$(cat "$root/current" 2>/dev/null || true)" --arg previous "$(cat "$root/previous" 2>/dev/null || true)" \\
  ${files.map(([key, file]) => `--slurpfile ${key} <(saved ${file})`).join(' ')} \\
  '{current: $current, previous: $previous, blue: {app: $blue[0], nodes: ($blueNodes[0] // {}), left: ($blueLeft[0] // {})}, green: {app: $green[0], nodes: ($greenNodes[0] // {}), left: ($greenLeft[0] // {})}}'
`;
}

// Ports are handed out on the master. Every recorded one counts as used, so a
// lost ports.json cannot hand out a port a parked colour still holds.
const portsFile = '/opt/2server/apps/ports.json';
const portsLock = `set -euo pipefail
exec 7>/var/lock/2server-ports.lock
flock -w 120 7
mkdir -p /opt/2server/apps
[ -s ${portsFile} ] || echo '{}' > ${portsFile}`;
const writePorts = (filter: string, args: string) => `jq -c ${args} ${quote(filter)} ${portsFile} > ${portsFile}.next
mv ${portsFile}.next ${portsFile}`;
export function allocatePortsScript(a: App, color: Color, wanted: Record<string, number>): string {
  const pick = '([range(20000;30000)] - $used) as $free | reduce ($wanted|to_entries[]) as $e ({at: 0, nodes: {}}; .nodes[$e.key] = $free[.at:.at+$e.value] | .at += $e.value) | if .at > ($free|length) then error("no free port") else .nodes end';
  return `${portsLock}
used=$({ cat ${portsFile}; cat /opt/2server/apps/*/blue.nodes.json /opt/2server/apps/*/green.nodes.json 2>/dev/null || true; } | jq -cs '[.. | numbers] | unique')
nodes=$(jq -cn --argjson used "$used" --argjson wanted ${quote(JSON.stringify(wanted))} ${quote(pick)})
${writePorts('if $nodes == {} then del(.[$app][$color]) | if .[$app] == {} then del(.[$app]) else . end else .[$app][$color] = $nodes end', `--arg app ${a.name} --arg color ${color} --argjson nodes "$nodes"`)}
echo "$nodes"
`;
}
export const forgetPortsScript = (a: App) => `${portsLock}
${writePorts('del(.[$app])', `--arg app ${a.name}`)}
`;

export function makeCurrent(color: Color, previous: string): string {
  return `printf '%s\\n' ${color} > "$root/current.next"
printf '%s\\n' ${quote(previous)} > "$root/previous.next"
mv "$root/current.next" "$root/current"
mv "$root/previous.next" "$root/previous"`;
}
// The only traffic change. The Caddy route and the records move together under
// the edge lock; a rejected config puts the old route back.
export function switchScript(c: Config, a: App, o: {current: string; snippet?: string; record: string; after?: string}): string {
  const reload = `docker exec ${quote(c.edge.container)} caddy reload --config ${quote(c.edge.configPath)} >/dev/null`;
  const route = o.snippet === undefined ? '' : `exec 9>/var/lock/2server-edge.lock
flock -w 120 9
snippet=/opt/2server/edge/apps/${a.name}.caddy
backup=$(mktemp)
existed=false
if [ -f "$snippet" ]; then cp "$snippet" "$backup"; existed=true; fi
restore() {
  trap - ERR
  if [ "$existed" = true ]; then cp "$backup" "$snippet"; else rm -f "$snippet"; fi
  ${reload} 2>&1 || true
  rm -f "$backup"
}
trap 'restore' ERR
printf '%s' ${quote(o.snippet)} > "$snippet"
${reload}`;
  return nodeScript(a, '', `test "$(cat "$root/current" 2>/dev/null || true)" = ${quote(o.current)}
${route}
${o.record}
${o.snippet === undefined ? '' : 'trap - ERR\nrm -f "$backup"\nflock -u 9'}
${o.after ?? ''}
echo committed`);
}
