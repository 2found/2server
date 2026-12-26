import { connectionLost } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import type { AppRecord } from '../../apps/application/placed';
import { placementOf } from '../../apps/domain/placement';
import { masterAddress } from '../domain/placement';
import { containersScript } from '../infrastructure/host';
import { nodeConfig,nodeGuard } from './access';
import { clusterOperations as ops } from './operations';
import { enabledExtensions } from '../../extensions/application/registry';
import { extensionProject } from '../../extensions/application/stateful';

export { findNode,nodeConfig,nodeGuard } from './access';

export interface NodeStatus { name: string; address: string; reachable: boolean; handshakeSecondsAgo?: number;
  apps: {name: string; running: number; wanted: number; leftovers?: Leftover[]}[]; problem?: string;
  templates?: {name: string; container: string; state: string}[] }
// A container of an App that gets no traffic. `recorded`: a failed rollout could
// not remove it; without `state` the node did not answer, so it may be there.
export interface Leftover { container: string; recorded: boolean; state?: string }

// WireGuard drops a session at 180 s without a handshake.
export const linkDownAfterSeconds = 180;
export const linkDown = (handshakeSecondsAgo: number | undefined) => handshakeSecondsAgo === undefined || handshakeSecondsAgo > linkDownAfterSeconds;

interface Container { owner: string; app: string; generation: string; name: string; state: string }
// Templates and services have no replicas to count, and their own container is on the master,
// so each of their containers is listed with its state instead.
function templateContainers(c: Config, found: Container[]): NonNullable<NodeStatus['templates']> {
  return enabledExtensions(c).flatMap(e => {
    // A single-container service names no containers itself; its one is named for it.
    const listed = e.containers?.(c) ?? (c.extensions.services?.[e.name] ? [extensionProject(c, e.name)] : []);
    const unused = e.unusedContainers?.(c) ?? [];
    return listed.flatMap(container => {
      const state = found.find(x => x.name === container)?.state;
      return state || !unused.includes(container) ? [{name: e.name, container, state: state ?? 'missing'}] : [];
    });
  });
}
// What a template App runs beside its master container: one per node.
// Without an answer from the node their state is unknown, not what they are.
function satelliteContainers(c: Config, node: string, found?: Container[]): NonNullable<NodeStatus['templates']> {
  return enabledExtensions(c).flatMap(e => (e.stateful?.satellites?.(c) ?? []).filter(s => s.node === node)
    .map(s => ({name: e.name, container: s.project, state: found ? found.find(x => x.name === s.project)?.state ?? 'missing' : 'unknown'})));
}
async function apps(c: Config, node: string, config: Config, guard: string, records: AppRecord[]): Promise<{apps: NodeStatus['apps']; reachable: boolean; problem?: string; templates?: NodeStatus['templates']}> {
  let problem: string | undefined, reachable = true, found: Container[] | undefined;
  try {
    found = (await ops.remote(config, containersScript(guard))).split('\n').filter(Boolean).map(line => {
      const [owner, app, generation, name, state] = line.split('|');
      return {owner, app, generation, name, state} as Container;
    });
  } catch (error) {
    reachable = !connectionLost(error);
    problem = reachable ? 'does not answer as this node' : 'unreachable';
  }
  // Templates and services carry no generation: they are not Apps with replicas.
  const names = new Set([...c.apps.map(a => a.name), ...records.map(r => r.app), ...(found ?? []).filter(x => x.owner === c.name && x.app && x.generation).map(x => x.app)]);
  const templates = node !== 'master' ? satelliteContainers(c, node, found) : found ? templateContainers(c, found) : [];
  return {reachable, ...(problem ? {problem} : {}), ...(templates.length ? {templates} : {}), apps: [...names].flatMap(name => {
    const app = c.apps.find(a => a.name === name), record = records.find(r => r.app === name);
    // An adopted container has no label until its first rollout, only its name.
    const adopted = Object.entries(app?.compose?.containers ?? {});
    const own = (found ?? []).flatMap(x => {
      const color = adopted.find(([, container]) => container === x.name)?.[0];
      return color || (x.owner === c.name && x.app === name) ? [{...x, generation: color ?? x.generation}] : [];
    });
    // Without a record or a label, a container counts as serving.
    const serves = (x: Container) => !record?.current || !x.generation || x.generation === record.current;
    const up = own.filter(x => x.state === 'running');
    const recorded = record?.left.filter(l => l.node === node).flatMap(l => l.containers) ?? [];
    const leftovers: Leftover[] = [
      ...recorded.flatMap(container => {
        const there = own.find(x => x.name === container);
        // Gone, or replaced by a later release that serves now.
        return found && (!there || serves(there)) ? [] : [{container, recorded: true, ...(there ? {state: there.state} : {})}];
      }),
      ...up.filter(x => !serves(x) && !recorded.includes(x.name)).map(x => ({container: x.name, recorded: false, state: x.state})),
    ];
    const wanted = app ? placementOf(app)[node] ?? 0 : 0, running = up.filter(serves).length;
    return wanted || running || leftovers.length ? [{name, running, wanted, ...(leftovers.length ? {leftovers} : {})}] : [];
  })};
}

// The master first, then each worker; `skip` is never contacted. `c` is bound to the master.
export async function nodeStatuses(c: Config, skip?: string): Promise<NodeStatus[]> {
  const nodes = (c.cluster?.nodes ?? []).filter(n => n.name !== skip);
  const [links, records] = await Promise.all([nodes.length ? ops.linkStatus(c) : [], ops.appRecords(c)]);
  const masterApps = apps(c, 'master', c, '', records);
  const workers = await Promise.all(nodes.map(async node => {
    const found = await apps(c, node.name, nodeConfig(c, node.name), nodeGuard(c, node), records);
    const age = links.find(l => l.address === node.address)?.secondsAgo;
    const problem = found.problem ?? (linkDown(age) ? 'link down' : undefined);
    return {name: node.name, address: node.address, reachable: found.reachable,
      ...(age === undefined ? {} : {handshakeSecondsAgo: age}), apps: found.apps, ...(problem ? {problem} : {}), ...(found.templates ? {templates: found.templates} : {})};
  }));
  return [{name: 'master', address: c.cluster ? masterAddress(c.cluster.cidr) : c.originIp ?? '-', ...await masterApps}, ...workers];
}
