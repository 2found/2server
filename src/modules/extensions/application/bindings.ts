import { findNode,nodeConfig,nodeGuard } from '../../cluster/application/access';
import { placementOf } from '../../apps/domain/placement';
import { masterAddress } from '../../cluster/domain/placement';
import { CliError } from '../../../shared/domain/errors';
import type { Bindings } from '../../../shared/domain/schema';
import { isTransportError } from '../../../shared/infrastructure/causes';
import { quote,remote,CommandError } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import type { Extension } from '../domain/types';
import { enabledExtensions,extensionFor,extensionKey } from './registry';
import { exposedPort,extensionProject,requiredSecret } from './stateful';

export const bindingOperations = { remote };
const keyOf = (name: string,c:Config) => c.extensionApps[name]?name:extensionKey(name) ?? name;
export function extensionSpec(c: Config, ext: Extension): unknown {
  return ext.spec?.(c) ?? (c.extensions as Record<string, unknown>)[ext.name];
}
export function extensionBindings(c: Config, ext: Extension): Bindings {
  const spec = extensionSpec(c, ext);
  return spec && typeof spec === 'object' && 'bindings' in spec ? (spec.bindings as Bindings) : {};
}
function provider(c: Config, ref: Bindings[string]) {
  const ext = extensionFor(c, keyOf(ref.extension,c));
  if (!ext || !extensionSpec(c, ext)) throw new Error(`Missing binding extension ${ref.extension}`);
  const output = Object.hasOwn(ext.outputs ?? {}, ref.output) ? ext.outputs![ref.output] : undefined;
  if (!output) throw new Error(`Unknown output ${ref.extension}.${ref.output}`);
  return { ext, output };
}

// Used by config validation as well as runtime entry points. Nothing resolves
// secrets here, so plans/state/history only retain references.
export function validateBindings(c: Config) {
  for (const a of c.apps) for (const ref of Object.values(a.bindings)) provider(c, ref);
  // Dropping an expose must not silently cut off the workers that use it.
  for (const a of c.apps) for (const node of c.cluster?.nodes ?? []) {
    if (!placementOf(a)[node.name]) continue;
    for (const [key, ref] of Object.entries(a.bindings)) if (provider(c, ref).output.type !== 'secret') clusterAddress(c, a.bindings, key, node.name, a.name);
  }
  for (const a of c.apps) for (const [key, ref] of Object.entries(a.bindings)) if (toSatellite(c, ref)) satelliteAddress(c, a.bindings, key, 'master', a.name);
  orderedExtensions(c);
}
export function orderedExtensions(c: Config): Extension[] {
  const visiting = new Set<string>(), visited = new Set<string>(), result: Extension[] = [];
  const visit = (ext: Extension) => {
    if (visiting.has(ext.name)) throw new Error(`Extension binding cycle at ${ext.name}`);
    if (visited.has(ext.name)) return;
    visiting.add(ext.name);
    for (const ref of Object.values(extensionBindings(c, ext))) visit(provider(c, ref).ext);
    visiting.delete(ext.name); visited.add(ext.name); result.push(ext);
  };
  for (const ext of enabledExtensions(c)) visit(ext);
  return result;
}
export function assertExtensionUnused(c: Config, name: string) {
  const target = keyOf(name,c);
  const consumers = [
    ...c.apps.map(a => ({ name: `App/${a.name}`, bindings: a.bindings })),
    ...enabledExtensions(c).filter(e => e.name !== target).map(e => ({ name: `Extension/${e.cliName ?? e.name}`, bindings: extensionBindings(c, e) })),
  ].filter(a => Object.values(a.bindings).some(r => keyOf(r.extension,c) === target));
  if (consumers.length) throw new Error(`Extension ${name} is used by ${consumers.map(a => a.name).join(', ')}; remove its bindings first`);
}
// Whether a binding connects to a container of the App on a worker.
function toSatellite(c: Config, ref: Bindings[string]): boolean {
  const output = extensionFor(c, keyOf(ref.extension, c))?.stateful?.satelliteOutput;
  return !!output && output.name === ref.output;
}
// The one on the same node, else for the master the first: workers have a
// tunnel to the master only, so they cannot reach each other's.
function satelliteAddress(c: Config, bindings: Bindings, key: string, node: string, app = key): {host: string; port: number} {
  const ref = bindings[key]!, { ext } = provider(c, ref), port = exposedPort(c, ext.name);
  const all = port === undefined ? [] : ext.stateful!.satellites?.(c) ?? [];
  const found = all.find(s => s.node === node) ?? (node === 'master' ? all[0] : undefined);
  if (found) return {host: findNode(c, found.node).address, port: port!};
  // The fix is in the message: a refusal inside config validation keeps nothing else.
  throw new CliError('E_NOT_EXPOSED', `${app} on ${node} binds to ${ref.extension}.${ref.output}, but ${ref.extension} has nothing there to connect to. ${ext.stateful!.satelliteOutput!.hint(node)}`, {exit: 2});
}
// Replicas on the master keep the address they were deployed with. Refuses to drop
// a satellite they read from, and says which Apps move when another comes first.
export async function movedSatellites(before: Config, after: Config, name: string): Promise<string[]> {
  const nodes = (c: Config) => (extensionFor(c, name)?.stateful?.satellites?.(c) ?? []).map(s => s.node);
  const old = nodes(before), now = nodes(after), gone = old.filter(node => !now.includes(node));
  const users = after.apps.filter(a => placementOf(a).master && Object.values(a.bindings).some(ref => keyOf(ref.extension, after) === name && toSatellite(after, ref))).map(a => a.name);
  if (!old.length || !now.length || !users.length) return [];
  // The file does not say which one a running container uses: an App may not have
  // been deployed since the order changed. Only its environment does.
  const port = exposedPort(before, name);
  const reads = gone.length && port !== undefined ? (await bindingOperations.remote(before, `set -euo pipefail
${users.flatMap(app => gone.map(node => `for id in $(docker ps -q --filter ${quote(`label=io.2server.owner=${before.name}`)} --filter ${quote(`label=io.2server.app=${app}`)}); do
  if docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$id" | grep -F ${quote(`@${findNode(before, node).address}:${port}`)} >/dev/null; then echo ${quote(`${app} ${node}`)}; fi
done`)).join('\n')}`)).trim().split('\n').filter(Boolean).map(line => line.split(' ') as [string, string]) : [];
  if (reads.length) {
    const apps = [...new Set(reads.map(([app]) => app))], from = [...new Set(reads.map(([, node]) => node))].join(', ');
    throw new CliError('E_NODE_IN_USE', `${apps.join(', ')} on the master connect to the copy of ${name} on ${from}, which this file drops; nothing was changed`,
      {exit: 3, details: {apps}, hint: `Put ${now[0]} first and keep ${from}, deploy ${name}, deploy ${apps.join(' and ')} again, then drop ${from}`});
  }
  return old[0] === now[0] || !now.includes(old[0]!) ? []
    : [`${users.join(', ')} on the master still connect to ${old[0]}; deploy ${users.length === 1 ? 'it' : 'them'} again to use ${now[0]}.`];
}
// The port a binding connects to from a worker, on the master's cluster address.
function clusterAddress(c: Config, bindings: Bindings, key: string, node: string, app = key): {host: string; port: number} {
  if (toSatellite(c, bindings[key]!)) return satelliteAddress(c, bindings, key, node, app);
  const ref = bindings[key]!, name = keyOf(ref.extension, c), port = exposedPort(c, name);
  if (port !== undefined && c.cluster) return {host: masterAddress(c.cluster.cidr), port};
  const ext = extensionFor(c, name), output = ext?.outputs?.[ref.output];
  const exposable = !!output && output.type !== 'secret' && !!(c.extensions.services[name]
    || c.extensionApps[name] && Object.values(ext!.outputs ?? {}).some(o => o.type === 'connection'));
  throw new CliError('E_NOT_EXPOSED', `${app} on ${node} binds to ${ref.extension}, which only the master can reach`,
    {exit: 2, hint: exposable && 'port' in output! ? `Add to ${ref.extension}.yaml:  expose: {cluster: ${output.port}}`
      : `${ref.extension} cannot be exposed to workers; place this App on the master`});
}

// The container a binding on the master connects to by name.
function masterContainer(c: Config, ext: Extension, container: string | undefined): string {
  const bound = ext.context?.(c);
  return extensionProject(bound ?? c, container ?? (bound?.instance?.template ?? ext.name));
}
// What an isolated App on the master connects to: containers that must join its
// network, and copies on other nodes. A binding to a secret output (a token) is
// a binding to that service too.
export function bindingTargets(c: Config, bindings: Bindings): {containers: string[]; remote: {host: string; port: number}[]} {
  const containers = new Set<string>(), remote: {host: string; port: number}[] = [];
  for (const [key, ref] of Object.entries(bindings)) {
    const { ext, output } = provider(c, ref);
    if (toSatellite(c, ref)) remote.push(satelliteAddress(c, bindings, key, 'master'));
    else containers.add(output.type === 'secret' ? ext.logTarget?.(c) ?? extensionProject(c, ext.name) : masterContainer(c, ext, output.container));
  }
  return {containers: [...containers], remote};
}

// `app` names the App in an error; without it the binding's key does.
export function resolveBindings(c: Config, bindings: Bindings, node = 'master', app?: string): Record<string, string> {
  return Object.fromEntries(Object.entries(bindings).map(([key, ref]) => {
    // A worker hears that a target is not exposed, configured or not.
    const target = extensionFor(c, keyOf(ref.extension,c));
    if (node !== 'master' && !(target && extensionSpec(c, target))) clusterAddress(c, bindings, key, node, app);
    const { ext, output } = provider(c, ref);
    const spec = extensionSpec(c, ext) as Record<string, unknown>;
    const field = (name: string) => {
      const value = spec[name];
      if (typeof value !== 'string' || !value) throw new Error(`Invalid output field ${ext.name}.${name}`);
      return value;
    };
    if (output.type === 'secret') return [key, requiredSecret(field(output.envField),ext.context?.(c)??c)];
    // On the master a container name; from a worker the exposed cluster port.
    const {host, port} = node === 'master' && !toSatellite(c, ref)
      ? {host: masterContainer(c, ext, output.container), port: output.port}
      : clusterAddress(c, bindings, key, node, app);
    let credentials = '', path = '';
    if (output.type === 'connection') {
      const user = encodeURIComponent(output.usernameField ? field(output.usernameField) : output.username ?? '');
      credentials = `${user}:${encodeURIComponent(requiredSecret(field(output.passwordEnvField),ext.context?.(c)??c))}@`;
      if (output.databaseField) path = `/${encodeURIComponent(field(output.databaseField))}`;
    }
    return [key, `${output.protocol}://${credentials}${host}:${port}${path}`];
  }));
}

// Do not silently deploy dependencies from an app rollout. Require their
// declared health checks to have passed; fail before hooks or traffic changes.
// A worker must also reach each exposed port through the tunnel.
export async function assertBindingsReady(c: Config, bindings: Bindings, node = 'master') {
  const containers = new Set<string>();
  for (const ref of Object.values(bindings)) {
    if (toSatellite(c, ref)) continue; // Checked by its port below: it serves without the master's.
    const { ext, output } = provider(c, ref);
    containers.add(output.type !== 'secret' && output.container
      ? extensionProject(ext.context?.(c)??c, output.container) : ext.logTarget?.(c) ?? extensionProject(c, ext.name));
  }
  const targets = Object.keys(bindings)
    .filter(key => node === 'master' ? toSatellite(c, bindings[key]!) : provider(c, bindings[key]!).output.type !== 'secret')
    .map(key => ({name: bindings[key]!.extension, ...clusterAddress(c, bindings, key, node)}));
  if (containers.size) await bindingOperations.remote(c, `set -euo pipefail
${[...containers].map(container => `test "$(docker inspect -f '{{if .State.Running}}{{if .State.Health}}{{.State.Health.Status}}{{end}}{{end}}' ${quote(container)})" = healthy || { echo ${quote(`Binding dependency ${container} is not healthy; apply its extension with a health check first`)} >&2; exit 1; }`).join('\n')}`);
  if (!targets.length) return;
  const guard = node === 'master' ? '' : nodeGuard(c, findNode(c, node));
  try {
    await bindingOperations.remote(nodeConfig(c, node), `set -euo pipefail
${guard}
${targets.map(t => `timeout 5 bash -c ${quote(`exec 3<>/dev/tcp/${t.host}/${t.port}`)} 2>/dev/null </dev/null || { echo ${t.host}:${t.port}; exit 0; }`).join('\n')}`).then(out => {
      const closed = targets.find(t => `${t.host}:${t.port}` === out.trim());
      if (closed) throw new CliError('E_FAILED', `${node} cannot connect to ${closed.name} at ${closed.host}:${closed.port}; apply its file so the port is published`);
    });
  } catch (error) {
    if (error instanceof CliError && !(error instanceof CommandError)) throw error;
    // A refused key or sudo is the reason, not another host at that address.
    throw new CliError('E_NODE_UNREACHABLE', isTransportError(error) ? `${node} does not answer: ${(error as Error).message}` : `${node} does not answer as this node`, {exit: 4, retryable: true});
  }
}
