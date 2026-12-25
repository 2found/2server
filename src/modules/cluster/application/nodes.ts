import { connectionLost } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import { placementOf } from '../../apps/domain/placement';
import { masterAddress } from '../domain/placement';
import { runningScript } from '../infrastructure/host';
import { nodeConfig,nodeGuard } from './access';
import { clusterOperations as ops } from './operations';

export { findNode,nodeConfig,nodeGuard } from './access';

export interface NodeStatus { name: string; address: string; reachable: boolean; handshakeSecondsAgo?: number;
  apps: {name: string; running: number; wanted: number}[]; problem?: string }

// WireGuard drops a session at 180 s without a handshake.
export const linkDownAfterSeconds = 180;
export const linkDown = (handshakeSecondsAgo: number | undefined) => handshakeSecondsAgo === undefined || handshakeSecondsAgo > linkDownAfterSeconds;

async function apps(c: Config, node: string, config: Config, guard: string): Promise<{apps: NodeStatus['apps']; reachable: boolean; problem?: string}> {
  const wanted = new Map(c.apps.map(a => [a.name, placementOf(a)[node] ?? 0]));
  const running = new Map<string, number>();
  let problem: string | undefined, reachable = true;
  try {
    for (const name of (await ops.remote(config, runningScript(c.name, guard))).split('\n').filter(Boolean))
      running.set(name, (running.get(name) ?? 0) + 1);
  } catch (error) {
    reachable = !connectionLost(error);
    problem = reachable ? 'does not answer as this node' : 'unreachable';
  }
  return {reachable, ...(problem ? {problem} : {}), apps: [...wanted].filter(([name, count]) => count || running.get(name))
    .map(([name, count]) => ({name, running: running.get(name) ?? 0, wanted: count}))};
}

// The master first, then each worker. `c` is bound to the master.
export async function nodeStatuses(c: Config): Promise<NodeStatus[]> {
  const nodes = c.cluster?.nodes ?? [];
  const links = nodes.length ? await ops.linkStatus(c) : [];
  const master = await apps(c, 'master', c, '');
  const workers = await Promise.all(nodes.map(async node => {
    const found = await apps(c, node.name, nodeConfig(c, node.name), nodeGuard(c, node));
    const age = links.find(l => l.address === node.address)?.secondsAgo;
    const problem = found.problem ?? (linkDown(age) ? 'link down' : undefined);
    return {name: node.name, address: node.address, reachable: found.reachable,
      ...(age === undefined ? {} : {handshakeSecondsAgo: age}), apps: found.apps, ...(problem ? {problem} : {})};
  }));
  return [{name: 'master', address: c.cluster ? masterAddress(c.cluster.cidr) : c.originIp ?? '-', ...master}, ...workers];
}
