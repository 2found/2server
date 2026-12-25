// A server's workers during its master's move: they keep their address, stop with
// the freeze, learn the new master at `open` and go back with a rollback. Past
// the blocker check a worker that does not answer is reported, never waited for.
import { nodeConfig,nodeGuard } from '../../cluster/application/access';
import { masterAddress } from '../../cluster/domain/placement';
import type { ClusterNode } from '../../cluster/domain/schema';
import { forgetAppsScript,reopenAppsScript,script,startAppsScript,stopAppsScript } from '../../cluster/infrastructure/host';
import type { LinkPeer } from '../../cluster/infrastructure/link';
import type { Config } from '../../config/application/config';
import type { MoveBlocker } from '../../extensions/domain/move';
import { sameMachine } from '../../server/domain/schema';
import { warn,type MoveRun } from './context';
import { moveOperations as ops } from './operations';

export const workersOf = (c: Config) => c.cluster?.nodes ?? [];
export const workerPeers = (c: Config): LinkPeer[] =>
  workersOf(c).map(n => ({publicKey: n.publicKey, address: n.address, endpoint: n.endpoint, port: c.cluster!.port}));

const run = (c: Config, node: ClusterNode, text: string) => ops.workerScript(nodeConfig(c, node.name), text);
const later = (node: ClusterNode) => `when it answers: 2srv node add ${node.name} --to FILE --apply`;

export async function workerBlockers(m: MoveRun): Promise<MoveBlocker[]> {
  const found = await Promise.all(workersOf(m.snapshot.config).map(async (node): Promise<MoveBlocker | undefined> => {
    const blocker = (reason: string, fix: string): MoveBlocker => ({code: 'node', subject: `node:${node.name}`, reason, fix});
    if (sameMachine(node.ssh, m.newSsh)) return blocker('the new VM is this worker', `Move to another VM, or first: 2srv node remove ${node.name} --apply`);
    try { await run(m.from, node, script('', nodeGuard(m.from, node))); }
    catch { return blocker('does not answer as this node', `Wait for it, or remove it: 2srv node remove ${node.name} --lost --apply`); }
    return undefined;
  }));
  return found.filter(b => b !== undefined);
}

// Runs on every worker at once; returns those that answered.
async function each(m: MoveRun, nodes: ClusterNode[], failed: string, step: (node: ClusterNode, guard: string) => Promise<unknown>): Promise<ClusterNode[]> {
  const done = await Promise.all(nodes.map(async node => {
    try { await step(node, nodeGuard(m.from, node)); return node; }
    catch { warn(m, `${node.name} ${failed}; ${later(node)}`); return undefined; }
  }));
  return done.filter(n => n !== undefined);
}

export async function stopWorkers(m: MoveRun): Promise<void> {
  const nodes = workersOf(m.from);
  if (!nodes.length) return;
  const serving = Object.fromEntries((await ops.appRecords(m.from)).filter(r => r.current).map(r => [r.app, r.current]));
  await each(m, nodes, 'did not stop its Apps', (node, guard) => run(m.from, node, stopAppsScript(m.journal.server, guard, m.journal.id, serving)));
}
export async function reopenWorkers(m: MoveRun): Promise<void> {
  await each(m, workersOf(m.from), 'did not stop the Apps it ran on the new VM', (node, guard) => run(m.from, node, reopenAppsScript(m.journal.server, guard)));
}
export async function startWorkers(m: MoveRun, nodes: ClusterNode[]): Promise<void> {
  await each(m, nodes, 'did not start its Apps', async (node, guard) => {
    const replaced = [...new Set((await run(m.from, node, startAppsScript(guard))).split('\n').filter(Boolean))];
    if (replaced.length) warn(m, `${node.name}: ${replaced.join(', ')} ${replaced.length === 1 ? 'was' : 'were'} deployed again since the move and did not start there; deploy ${replaced.length === 1 ? 'it' : 'them'} from here`);
  });
}

// Points each worker at `master`, and reports the ones whose handshake does not come.
export async function linkWorkers(m: MoveRun, master: Config, publicKey: string): Promise<ClusterNode[]> {
  const cluster = m.snapshot.config.cluster!;
  const linked = await each(m, workersOf(m.from), 'did not learn the master', async (node, guard) => {
    // Its address may have gone to another server's node since the move started.
    await run(m.from, node, script('', guard));
    await ops.setLinkPeers(nodeConfig(m.from, node.name),
      [{publicKey, address: masterAddress(cluster.cidr), endpoint: master.originIp!, port: cluster.port}]);
  });
  await each(m, linked, 'has no handshake with the master yet', node => ops.waitForHandshake(master, node.address));
  return linked;
}

// After `move finish` there is no way back, so the record a rollback needs goes.
export async function forgetWorkers(c: Config, ssh: Config['ssh']): Promise<void> {
  await Promise.all(workersOf(c).map(node => run({...c, ssh}, node, forgetAppsScript(nodeGuard(c, node))).catch(() => {})));
}
