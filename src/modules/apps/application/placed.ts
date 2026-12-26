// An App with replicas on workers: the CLI drives each step on every node while
// the caller holds the App reservation. Caddy on the master switches once.
import { CliError, reasonOf as reason } from '../../../shared/domain/errors';
import type { Bindings } from '../../../shared/domain/schema';
import { progress } from '../../../shared/cli/output';
import { unhealthyHint } from '../../../shared/infrastructure/causes';
import { remote } from '../../../shared/infrastructure/process';
import { failureTail,hiddenLogLines } from '../../../shared/infrastructure/redact';
import { nodeConfig, nodeGuard, onHost } from '../../cluster/application/access';
import type { ClusterNode } from '../../cluster/domain/schema';
import type { Config } from '../../config/application/config';
import { upload } from '../../domains/infrastructure/edge';
import { assertBindingsReady } from '../../extensions/application/bindings';
import { asSource, onMaster, placementOf, replicaTotal, workerNodes } from '../domain/placement';
import { replicaNames } from '../domain/replicas';
import { appSchema, type App } from '../domain/schema';
import { instanceEnv, type Color } from '../domain/workload';
import { preDeployScript } from '../infrastructure/pre-deploy';
import { drainInBackground } from '../infrastructure/rollout';
import { upstreamSnippet } from '../infrastructure/runtime';
import { candidateMark } from '../infrastructure/workload';
import {
  allocatePortsScript, appRoot, forgetPortsScript, heldScript, makeCurrent, nodeScript, prepareScript, presentScript, reachScript,
  removeAppScript, recordsScript, removeContainers, resumeScript, startContainers, startScript, stateScript, stopContainers, switchScript, tunnelScript, writeLeft, writeNodes,
} from '../infrastructure/placed-scripts';
import { placedNode } from './bind-workload';
import { resolveEnv } from './environment';
import { appRetention } from "../../control/infrastructure/retention";
import { linkScript, settleScript, stopAndSettle, unlinkScript } from '../infrastructure/isolation';
import { linkRecord } from './isolation';

export const placedOperations = {
  remote, upload, resolveEnv, progress, nodeGuard,
  assertBindingsReady: assertBindingsReady as (c: Config, bindings: Bindings, node?: string) => Promise<void>,
};

interface Generation { app: (Record<string, unknown> & { replicas?: number; kind?: string; stopTimeoutSeconds?: number }) | null; nodes: Record<string, number[]>; left?: Record<string, string[]> }
interface AppState { current: Color | ''; previous: Color | ''; blue: Generation; green: Generation }
// One node a step runs on. `node` is absent for the master.
interface Target { name: string; config: Config; guard: string; node?: ClusterNode }

const empty: Generation = { app: null, nodes: {} };
const master = (c: Config): Target => ({ name: 'master', config: c, guard: '' });
const on = (c: Config, node: ClusterNode): Target => ({ name: node.name, config: onHost(c, node.ssh), guard: placedOperations.nodeGuard(c, node), node });
// Recorded workers that are still part of the cluster; a removed node is skipped.
const members = (c: Config, names: string[]) => (c.cluster?.nodes ?? []).filter(node => names.includes(node.name));
const countOn = (g: Generation, node: string) => node === 'master' ? (g.app ? g.app.replicas ?? 1 : 0) : g.nodes[node]?.length ?? 0;
const names = (c: Config, a: App, color: string, count: number) => replicaNames(c, { ...a, compose: undefined, replicas: count }, color);
const savedApp = (g: Generation): App => appSchema.parse(g.app);
const sorted = (nodes: Record<string, number[]>) => Object.entries(nodes).sort(([x], [y]) => x < y ? -1 : 1);
const last = (output: string) => output.trim().split('\n').at(-1) ?? '';
const run = (target: Target, script: string) => placedOperations.remote(target.config, script);
const step = (target: Target, a: App, body: string) => run(target, nodeScript(a, target.guard, body));

// Before any change: each worker answers over SSH as the node the config names.
async function assertReachable(c: Config, nodes: ClusterNode[]): Promise<void> {
  await Promise.all(nodes.map(async node => {
    const target = on(c, node);
    let answer: string;
    try { answer = last(await run(target, reachScript(target.guard))); }
    catch {
      throw new CliError('E_NODE_UNREACHABLE', `${node.name} does not answer; nothing was changed`, { exit: 4, retryable: true,
        hint: `Wait for it, or take it out: 2srv node remove ${node.name} --lost --apply, then remove it from placement in the App file` });
    }
    if (answer !== 'ok') throw new CliError('E_FAILED', `The host at ${node.name}'s SSH target is not node ${node.name} of ${c.name}; nothing was changed`);
  }));
}

async function readState(c: Config, a: App): Promise<AppState> {
  const state = JSON.parse(await placedOperations.remote(c, stateScript(a))) as AppState;
  if (!['', 'blue', 'green'].includes(state.current) || !['', 'blue', 'green'].includes(state.previous))
    throw new Error(`${a.name}: unreadable generation records on the master`);
  return state;
}

// Whether a rollout of this App has to touch workers: it places replicas there,
// or a recorded generation still has some.
export async function usesNodes(c: Config, a: App): Promise<boolean> {
  if (workerNodes(a).length) return true;
  if (!c.cluster) return false;
  return last(await placedOperations.remote(c, `if [ -f ${appRoot(a)}/blue.nodes.json ] || [ -f ${appRoot(a)}/green.nodes.json ] || [ -f ${appRoot(a)}/blue.left.json ] || [ -f ${appRoot(a)}/green.left.json ]; then echo nodes; fi`)) === 'nodes';
}

// Asked for nothing, it still gives back what this colour held.
async function allocate(c: Config, a: App, color: Color, wanted: Record<string, number>): Promise<Record<string, number[]>> {
  return JSON.parse(last(await placedOperations.remote(c, allocatePortsScript(a, color, wanted))));
}
const addresses = (node: ClusterNode, ports: number[]) => ports.map(port => `${node.address}:${port}`);
function snippetFor(c: Config, a: App, color: Color, masterCount: number, nodes: Record<string, number[]>, moved?: ClusterNode): string | undefined {
  if (a.kind !== 'service') return undefined;
  const known = [...(c.cluster?.nodes ?? []).filter(node => node.name !== moved?.name), ...(moved ? [moved] : [])];
  return upstreamSnippet(a, names(c, a, color, masterCount), known.flatMap(node => addresses(node, nodes[node.name] ?? [])));
}

// Each replica is checked on its own host, then from the master through the tunnel.
class Unready extends Error {
  constructor(readonly node: string, readonly reason: 'unhealthy' | 'tunnel', readonly report = '') { super(`${node} ${reason}`); }
}
// Refuses any answer but `ready`; the lines before it say why.
function assertReady(node: string, answer: string): void {
  if (last(answer) === 'ready') return;
  const report = failureTail(answer.split('\n').filter(line => line.startsWith(candidateMark)).join('\n'));
  throw new Unready(node, 'unhealthy', report.split('\n').map(line => line.slice(candidateMark.length)).join('\n'));
}
async function reachable(c: Config, a: App, node: ClusterNode, ports: number[]): Promise<void> {
  if (a.kind !== 'service' || !ports.length) return;
  if (last(await placedOperations.remote(c, tunnelScript(a, addresses(node, ports)))) !== 'ready') throw new Unready(node.name, 'tunnel');
}
function rolloutError(a: App, failures: { node: string; error: unknown }[], after: string): CliError {
  const known = failures.every(f => f.error instanceof Unready);
  const what = failures.map(({ node, error }) => !(error instanceof Unready) ? `${a.name} on ${node}: ${reason(error)}`
    : error.reason === 'tunnel' ? `${a.name} on ${node} is not reachable from the master through the tunnel`
      : `${a.name} on ${node} did not pass ${a.kind === 'worker' ? 'its health check' : a.healthPath}`);
  const reports = failures.flatMap(({ node, error }) => error instanceof Unready && error.report ? [`${node}:\n${error.report}`] : []);
  const hidden = hiddenLogLines(reports.join('\n'));
  return new CliError(known ? 'E_ROLLOUT_UNHEALTHY' : 'E_FAILED', [`${what.join('; ')}; ${after}`, ...reports].join('\n'), { ...(known ? { hint: unhealthyHint } : {}), details: { nodes: failures.map(f => f.node), ...(hidden ? { hiddenLogLines: hidden } : {}) } });
}
// Runs `start` on every target at once and waits for all of them, so a cleanup
// never races a start still running.
async function startAll(targets: Target[], start: (target: Target) => Promise<void>): Promise<{ node: string; error: unknown }[]> {
  const results = await Promise.allSettled(targets.map(start));
  return results.flatMap((r, i) => r.status === 'rejected' ? [{ node: targets[i]!.name, error: r.reason }] : []);
}
async function bestEffort(targets: Target[], a: App, body: (target: Target) => string): Promise<string[]> {
  const failed = await startAll(targets, async target => { await step(target, a, body(target)); });
  return failed.map(f => f.node);
}
const warn = (nodes: string[], what: string) => { if (nodes.length) placedOperations.progress(`Warning: ${what} on ${nodes.join(', ')}`); };
const summary = (placement: Record<string, number>) => Object.entries(placement).map(([node, count]) => `${node} ${count}`).join(', ');

// The switch may have committed although the command failed (a lost session).
// Waits on the App lock for a script still running, then reads what it left.
async function committed(c: Config, a: App, color: Color): Promise<boolean> {
  try { return last(await step(master(c), a, 'cat "$root/current" 2>/dev/null || true')) === color; }
  catch {
    throw new CliError('E_PARTIAL', `${a.name}: the master did not answer during the traffic switch; the candidates are kept`,
      { exit: 5, hint: `Run 2srv app ${a.name} logs, then deploy again` });
  }
}

export async function rolloutPlaced(c: Config, a: App): Promise<void> {
  if (a.compose) throw new CliError('E_USAGE', `${a.name}: placement does not apply to an adopted Compose App`, { exit: 2 });
  const placement = placementOf(a), total = replicaTotal(a);
  const wanted = Object.keys(placement).filter(name => name !== 'master' && placement[name]).map(name => placedNode(c, a, name));
  const state = await readState(c, a);
  const old = state.current, color: Color = old === 'blue' ? 'green' : 'blue';
  const serving = old ? state[old] : empty, parked = state[color];
  if (old && (serving.app?.kind ?? 'service') !== a.kind) throw new Error('Changing a workload between service and worker requires a new app name');
  const required = members(c, [...wanted.map(node => node.name), ...Object.keys(serving.nodes)]);
  await assertReachable(c, required);
  const nodes = ['master', ...wanted.map(node => node.name)];
  if (total) await Promise.all(nodes.map(node => placedOperations.assertBindingsReady(c, a.bindings, node)));

  const release = crypto.randomUUID(), root = appRoot(a);
  const instance = Object.entries(instanceEnv(a, color)).map(([key, value]) => `${key}=${value}\n`).join('');
  const envs: Record<string, string> = {};
  for (const node of nodes) envs[node] = (total ? await placedOperations.resolveEnv(a, c, node) : '\n') + instance;
  const hookSecrets = total && a.preDeploy ? await placedOperations.resolveEnv({ name: a.name, env: {}, secrets: a.preDeploy.secrets ?? {} }, c) : '\n';
  const saved = JSON.stringify(onMaster(a));
  await placedOperations.upload(c, { 'app.env': envs.master!, 'pre-deploy.env': hookSecrets, 'app.json': saved }, `${root}/releases/${release}`);

  // Remove what is parked under this colour and fetch the image, everywhere.
  const masterCount = placement.master ?? 0;
  const prepare = (target: Target) => prepareScript(c, a, color,
    [...new Set([...names(c, a, color, Math.max(countOn(parked, target.name), placement[target.name] ?? 0)), ...parked.left?.[target.name] ?? []])],
    !!placement[target.name] || (!target.node && !!a.preDeploy && total > 0));
  const targets = [master(c), ...required.map(node => on(c, node))];
  for (const failed of await startAll(targets, async target => { await step(target, a, prepare(target)); }))
    throw new CliError('E_FAILED', `${a.name} on ${failed.node}: ${reason(failed.error)}; the previous version keeps serving`);
  // A failed candidate on a node this rollout does not use stays, and stays recorded.
  const left = Object.fromEntries(Object.entries(parked.left ?? {}).filter(([name]) => !targets.some(target => target.name === name)));
  let recorded = Object.keys(parked.left ?? {}).length > 0;
  const parkedOnly = members(c, Object.keys(parked.nodes)).filter(node => !required.includes(node)).map(node => on(c, node));
  warn(await bestEffort(parkedOnly, a, prepare), 'stopped containers of an earlier release stay');

  const ports = await allocate(c, a, color, Object.fromEntries(wanted.map(node => [node.name, placement[node.name]!])));
  // An isolated App has replicas on the master only. Each step that uses its
  // network makes it again first: between two steps nothing holds it.
  const links = total ? linkRecord(c, a) : undefined;
  const linked = (body: string) => links ? `${linkScript(a, links, color)}\n${body}` : body;
  if (total && a.preDeploy) await step(master(c), a, linked(preDeployScript(c, { ...a, replicas: total }, `${root}/releases/${release}/app.env`)));

  const starting = targets.filter(target => placement[target.name]);
  const oldNames = (target: Target) => names(c, a, old, countOn(serving, target.name));
  const stopTimeout = serving.app?.stopTimeoutSeconds ?? 60;
  const stopping = a.kind === 'worker' && old ? targets.filter(target => oldNames(target).length) : [];
  const candidates = (target: Target) => names(c, a, color, placement[target.name] ?? 0);
  const started = (names: string[]) => Object.fromEntries(starting.filter(target => names.includes(target.name)).map(target => [target.name, candidates(target)]));
  const abandon = async (): Promise<string> => {
    const unremoved = await bestEffort(starting, a, target => removeContainers(c, a, color, candidates(target)));
    if (recorded) await bestEffort([master(c)], a, () => writeLeft(color, { ...left, ...started(unremoved) }));
    if (links) await bestEffort([master(c)], a, () => unlinkScript(color));
    const stopped = await bestEffort(stopping, a, target => startContainers(oldNames(target)));
    warn(stopped, 'the previous version could not be started again');
    return unremoved.length ? `candidates on ${unremoved.join(', ')} could not be removed and may still run (2srv node status shows them; the next deploy there removes them)` : 'candidates removed';
  };
  const kept = stopping.length ? 'the previous version is started again' : 'the previous version keeps serving';

  try {
    // A worker App stops the previous version on every node before the new one starts.
    for (const failed of await startAll(stopping, async target => { await step(target, a, stopContainers(oldNames(target), stopTimeout)); }))
      throw new CliError('E_FAILED', `${a.name} on ${failed.node}: the previous version did not stop`);
    // Written first, so what a killed run leaves running is known.
    if (starting.length || recorded) await step(master(c), a, writeLeft(color, { ...left, ...started(starting.map(target => target.name)) }));
    recorded = true;
    const failures = await startAll(starting, async target => {
      const node = target.node;
      const start = startScript(c, a, {
        color, release, names: candidates(target),
        ...(node ? { worker: { env: envs[node.name]!, app: JSON.stringify({ ...a, placement: undefined, replicas: placement[node.name]! }),
          publish: a.kind === 'service' ? addresses(node, ports[node.name]!).map(address => `${address}:${a.port}`) : [] } } : {}),
      });
      const answer = await step(target, a, node ? start : linked(start));
      assertReady(target.name, answer);
      if (node) await reachable(c, a, node, ports[node.name]!);
      placedOperations.progress(`${target.name.padEnd(9)} candidate ready${node && a.kind === 'service' ? ', reachable from the master' : ''}`);
    });
    if (failures.length) throw rolloutError(a, failures, `${await abandon()}, ${kept}`);
  } catch (error) {
    if (!(error instanceof CliError && error.options.details?.nodes)) await abandon();
    throw error;
  }

  // The only traffic change.
  const masterOld = names(c, a, old, countOn(serving, 'master'));
  const script = switchScript(c, a, {
    current: old, snippet: snippetFor(c, a, color, masterCount, ports),
    record: `cp "$root/releases/${release}/app.json" "$root/${color}.json"
printf '%s\\n' ${release} > "$root/${color}.release"
${writeNodes(color, ports)}
${writeLeft(color, left)}
${makeCurrent(color, old)}`,
    after: [links ? settleScript : '', appRetention(a.name), a.kind === 'service' && masterOld.length ? drainInBackground(a.name, a.drainSeconds, stopAndSettle(stopContainers(masterOld, stopTimeout), a.isolated)) : ''].join('\n'),
  });
  try {
    if (last(await placedOperations.remote(c, script)) !== 'committed') throw new CliError('E_FAILED', `${a.name}: the traffic switch did not run`);
  } catch (error) {
    if (!await committed(c, a, color)) throw new CliError('E_FAILED', `${a.name}: the traffic switch failed (${reason(error)}); ${await abandon()}, ${kept}`);
  }

  if (a.kind === 'service') {
    const draining = members(c, Object.keys(serving.nodes)).map(node => on(c, node));
    warn(await bestEffort(draining, a, target => drainInBackground(a.name, a.drainSeconds, stopContainers(oldNames(target), stopTimeout))),
      'the previous version still runs');
  }
  console.log(`App deployed: ${a.name} (${total} replicas: ${summary(placement)})`);
}

export const noPrevious = (name: string) => new CliError('E_FAILED', `${name} has no previous release to roll back to; nothing was changed`,
  { hint: 'An App released once has none, and a failed release removes the one that was kept. To go back, deploy the earlier image: 2srv deploy -f FILE --image IMAGE --apply' });
// Traffic back to the parked generation, on every node that holds it.
export async function rollbackPlaced(c: Config, a: App): Promise<App> {
  const state = await readState(c, a);
  const old = state.current, color = state.previous;
  if (!old || !color || old === color || !state[color].app) throw noPrevious(a.name);
  const serving = state[old], parked = state[color];
  const prior = savedApp(parked);
  const holders = members(c, Object.keys(parked.nodes));
  const gone = Object.keys(parked.nodes).filter(name => !holders.some(node => node.name === name));
  warn(gone, 'replicas of the previous version are lost with the removed node');
  // A node that joined or grew since then has no container to start.
  const fewer = ['master', ...Object.keys(serving.nodes)].filter(name => countOn(parked, name) < countOn(serving, name));
  if (fewer.length) placedOperations.progress(`Warning: ${a.name}: the previous version has fewer replicas on ${fewer.join(', ')}; deploy it to fill them`);
  const masterCount = countOn(parked, 'master');
  if (!masterCount && !holders.length && replicaTotal(prior))
    throw new CliError('E_FAILED', `${a.name}: no node holds the previous version any more; deploy it instead`);
  const required = members(c, [...Object.keys(parked.nodes), ...Object.keys(serving.nodes)]);
  await assertReachable(c, required);
  const targets = [master(c), ...required.map(node => on(c, node))];
  const oldNames = (target: Target) => names(c, a, old, countOn(serving, target.name));
  const priorNames = (target: Target) => names(c, prior, color, countOn(parked, target.name));
  const stopTimeout = serving.app?.stopTimeoutSeconds ?? 60;
  const stopping = prior.kind === 'worker' ? targets.filter(target => oldNames(target).length) : [];
  const starting = targets.filter(target => priorNames(target).length);
  const held = await Promise.all(starting.map(async target => last(await step(target, a, heldScript(priorNames(target)))) === 'held'));
  if (held.includes(false)) throw noPrevious(a.name);
  const links = countOn(parked, 'master') ? linkRecord(c, prior) : undefined;
  // The replaced generation may be the isolated one.
  const settles = !!(prior.isolated || serving.app?.isolated);
  const abandon = async () => {
    warn(await bestEffort(starting, a, target => stopContainers(priorNames(target), prior.stopTimeoutSeconds)), 'the previous version could not be stopped again');
    if (links) await bestEffort([master(c)], a, () => settleScript);
    warn(await bestEffort(stopping, a, target => startContainers(oldNames(target))), 'the current version could not be started again');
  };

  try {
    for (const failed of await startAll(stopping, async target => { await step(target, a, stopContainers(oldNames(target), stopTimeout)); }))
      throw new CliError('E_FAILED', `${a.name} on ${failed.node}: the current version did not stop`);
    const failures = await startAll(starting, async target => {
      const resume = resumeScript(c, prior, priorNames(target));
      assertReady(target.name, await step(target, a, links && !target.node ? `${linkScript(a, links, color)}\n${resume}` : resume));
      if (target.node) await reachable(c, prior, target.node, parked.nodes[target.name]!);
    });
    if (failures.length) throw rolloutError(prior, failures, 'the current version keeps serving');
    const script = switchScript(c, a, {
      current: old, snippet: snippetFor(c, prior, color, masterCount, parked.nodes),
      record: `test "$(cat "$root/previous")" = ${color}\n${makeCurrent(color, old)}`,
      after: [settles ? settleScript : '', prior.kind === 'service' && oldNames(master(c)).length
        ? drainInBackground(a.name, prior.drainSeconds, stopAndSettle(stopContainers(oldNames(master(c)), stopTimeout), settles)) : ''].join('\n'),
    });
    try {
      if (last(await placedOperations.remote(c, script)) !== 'committed') throw new CliError('E_FAILED', `${a.name}: the traffic switch did not run`);
    } catch (error) {
      if (!await committed(c, a, color)) throw error;
    }
  } catch (error) {
    if (!(error instanceof CliError && error.code === 'E_PARTIAL')) await abandon();
    throw error;
  }

  if (prior.kind === 'service') {
    const draining = members(c, Object.keys(serving.nodes)).map(node => on(c, node));
    warn(await bestEffort(draining, a, target => drainInBackground(a.name, prior.drainSeconds, stopContainers(oldNames(target), stopTimeout))),
      'the replaced version still runs');
  }
  console.log(`${a.name}: traffic on the previous version (${color}) on ${['master', ...holders.map(n => n.name)].filter(n => countOn(parked, n)).join(', ') || 'no node'}`);
  return asSource(prior);
}

export function placedApps(c: Config, node: string): App[] {
  return c.apps.filter(a => placementOf(a)[node]);
}

// `nodes`: workers that hold a serving or a parked replica.
export interface AppRecord { app: string; current: string; nodes: string[]; left: { node: string; containers: string[] }[] }
export async function appRecords(c: Config): Promise<AppRecord[]> {
  return JSON.parse(await placedOperations.remote(c, recordsScript)) as AppRecord[];
}

// `get pod` rows of the workers, each naming its node.
export async function placedPods(c: Config, query: string): Promise<string[]> {
  const rows = await Promise.all((c.cluster?.nodes ?? []).filter(node => placedApps(c, node.name).length).map(async node => {
    const target = on(c, node);
    try {
      return (await run(target, `set -euo pipefail\n${target.guard}\n${query}`)).split('\n').filter(Boolean)
        .map(row => JSON.stringify({ ...JSON.parse(row), node: node.name }));
    } catch {
      placedOperations.progress(`Warning: ${node.name} does not answer; its containers are not listed`);
      return [];
    }
  }));
  return rows.flat();
}

// Puts `color`'s replicas of `from` on `to`, started or only created. Safe to
// repeat: a node that already holds exactly these is left alone.
async function copyReplicas(c: Config, app: App, color: Color, count: number, recorded: number[], to: ClusterNode, create: boolean): Promise<number[]> {
  const target = on(c, to), list = names(c, app, color, count);
  const published = (ports: number[]) => app.kind === 'service' ? addresses(to, ports) : [];
  if (recorded.length === count && last(await step(target, app, presentScript(list, published(recorded), !create))) === 'present') return recorded;
  const ports = (await allocate(c, app, color, { [to.name]: count }))[to.name]!;
  await step(target, app, prepareScript(c, app, color, list, true));
  try {
    const answer = await step(target, app, startScript(c, app, {
      color, release: crypto.randomUUID(), names: list, create,
      worker: { env: await placedOperations.resolveEnv(app, c, to.name) + Object.entries(instanceEnv(app, color)).map(([k, v]) => `${k}=${v}\n`).join(''),
        app: JSON.stringify({ ...app, placement: undefined, replicas: count }), publish: published(ports).map(address => `${address}:${app.port}`) },
    }));
    assertReady(to.name, answer);
    if (!create) await reachable(c, app, to, ports);
  } catch (error) {
    await bestEffort([target], app, () => removeContainers(c, app, color, list));
    throw error;
  }
  return ports;
}

// Moves the replicas of one App off `from`: onto `to`, or nowhere without it.
// The caller holds the server lock. `from` may be dead; `lost` never contacts it.
export async function relocateReplicas(c: Config, a: App, from: ClusterNode, to?: ClusterNode, { lost = false } = {}): Promise<void> {
  if (a.compose) return;
  const state = await readState(c, a);
  const color = state.current;
  if (!color) return;
  const serving = state[color], spare: Color = color === 'blue' ? 'green' : 'blue', parked = state[spare];
  const count = countOn(serving, from.name), parkedCount = countOn(parked, from.name);
  const app = serving.app ? savedApp(serving) : a;
  // Same name means a replacement host: its records are reused if it already holds them.
  const without = (nodes: Record<string, number[]>) => Object.fromEntries(Object.entries(nodes).filter(([name]) => name !== from.name));
  const source = lost ? [] : [on(c, from)];
  const list = names(c, app, color, count);
  const next = without(serving.nodes);
  if (to && to.name !== from.name && (serving.nodes[to.name] || parked.nodes[to.name])) throw new Error(`${a.name} already has replicas on ${to.name}`);

  if (count) {
    if (to) {
      await assertReachable(c, [to]);
      await placedOperations.assertBindingsReady(c, app.bindings, to.name);
      // A worker App never runs in two places.
      if (app.kind === 'worker') warn(await bestEffort(source, app, () => stopContainers(list, app.stopTimeoutSeconds)), `${a.name} may still run`);
      try { next[to.name] = await copyReplicas(c, app, color, count, serving.nodes[to.name] ?? [], to, false); }
      catch (error) {
        if (app.kind === 'worker') await bestEffort(source, app, () => startContainers(list));
        throw rolloutError(app, [{ node: to.name, error }], `${from.name} keeps serving`);
      }
    }
    const script = switchScript(c, app, { current: color, snippet: snippetFor(c, app, color, countOn(serving, 'master'), next, to), record: writeNodes(color, next) });
    try {
      if (last(await placedOperations.remote(c, script)) !== 'committed') throw new CliError('E_FAILED', `${a.name}: the traffic switch did not run`);
    } catch (error) {
      // The answer may be lost although the switch committed: the records tell.
      const now = await readState(c, a).catch(() => {
        throw new CliError('E_PARTIAL', `${a.name}: the master did not answer during the traffic switch`, { exit: 5, retryable: true, hint: 'Run the same command again' });
      });
      if (JSON.stringify(sorted(now[color].nodes)) !== JSON.stringify(sorted(next))) {
        if (to && next[to.name] !== serving.nodes[to.name]) {
          await bestEffort([on(c, to)], app, () => removeContainers(c, app, color, list));
          if (app.kind === 'worker') await bestEffort(source, app, () => startContainers(list));
        }
        throw error;
      }
    }
  }

  if (parkedCount) {
    const kept = without(parked.nodes);
    if (to) {
      try { kept[to.name] = await copyReplicas(c, savedApp(parked), spare, parkedCount, parked.nodes[to.name] ?? [], to, true); }
      catch { warn([to.name], `${a.name}: the previous version could not be prepared for rollback`); }
    }
    await step(master(c), app, writeNodes(spare, kept));
  }

  // Old containers go last, once open requests had their time. A dead node is
  // reported, not waited for.
  if (to?.name !== from.name || to.address !== from.address)
    warn(await bestEffort(source, app, () => app.kind === 'service' && count
      ? drainInBackground(a.name, app.drainSeconds, `{ ${removeAppScript(c, app, false)}\n}`) : removeAppScript(c, app, false)), `${a.name}: old containers stay`);
}

// Retirement removes an App from every node that may hold it.
export async function retirePlaced(c: Config, a: App): Promise<{ remove: () => Promise<void> } | undefined> {
  if (!await usesNodes(c, a)) return undefined;
  const state = await readState(c, a);
  const holders = members(c, [...workerNodes(a), ...[state.blue, state.green].flatMap(g => [...Object.keys(g.nodes), ...Object.keys(g.left ?? {})])]);
  await assertReachable(c, holders);
  return {
    remove: async () => {
      const failed = await bestEffort(holders.map(node => on(c, node)), a, () => removeAppScript(c, a, true));
      if (failed.length) throw new CliError('E_PARTIAL', `${a.name}: its route is removed but containers stay on ${failed.join(', ')}`, { exit: 5, hint: 'Run the delete again' });
      await step(master(c), a, 'rm -f "$root"/{blue,green}.{nodes,left}.json');
      await placedOperations.remote(c, forgetPortsScript(a));
    },
  };
}

// Logs of the serving generation, one block per container.
export async function placedLogs(c: Config, a: App, tail: number, node?: string, since = ''): Promise<string> {
  if (node && node !== 'master') nodeConfig(c, node);
  const state = await readState(c, a);
  const color = state.current;
  if (!color) throw new Error(`${a.name} is not deployed`);
  const serving = state[color];
  const wanted = node ? [node] : ['master', ...Object.keys(serving.nodes)];
  const holders = wanted.filter(name => countOn(serving, name) && (name === 'master' || members(c, [name]).length));
  if (node && !holders.length) throw new CliError('E_USAGE', `${a.name} has no replica on ${node}`, { exit: 2 });
  const blocks = await Promise.all(holders.map(async name => {
    const target = name === 'master' ? master(c) : on(c, members(c, [name])[0]!);
    const script = `set -euo pipefail\n${target.guard}\n${names(c, a, color, countOn(serving, name))
      .map(container => `echo '== ${name} ${container} =='\ndocker logs --tail ${tail}${since} ${container} 2>&1`).join('\n')}`;
    try { return await run(target, script); }
    catch (error) {
      if (node) throw new CliError('E_NODE_UNREACHABLE', `${name} does not answer`, { exit: 4, retryable: true });
      return `== ${name} ==\nno logs: ${reason(error)}\n`;
    }
  }));
  return blocks.join('');
}
