import { setServer } from '../../../shared/cli/output';
import { CliError } from '../../../shared/domain/errors';
import { markChanging,settle,tracked } from '../../../shared/infrastructure/interrupt';
import { directHost } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import { failureCode,historyRecord } from '../../control/application/history';
import { recordLocked } from '../../control/application/history-aside';
import { withSnapshotValues } from '../../control/application/session';
import { withRecord } from '../../control/domain/history';
import { lockGuard,type Snapshot } from '../../control/application/snapshot';
import type { Cluster } from '../domain/schema';
import { script } from '../infrastructure/host';
import { clusterOperations as ops } from './operations';

// The master VM: its committed configuration, bound to the operator's connection.
export interface Master {
  host: Config; snapshot: Snapshot; token: string;
  // Saved with the change itself, once. A failure is recorded only after `started`.
  history?: {action: string; resource: string; started?: boolean; saved: boolean};
}
// Call before the first effect of a node change: what was refused before it has no record.
export const started = (m: Master): void => { if (m.history) m.history.started = true; };

export async function openMaster(ssh: Config['ssh']): Promise<Master> {
  const snapshot = await ops.fetchSnapshot(directHost({} as Config, ssh));
  const host = directHost(structuredClone({...snapshot.config, ssh}), ssh);
  setServer(host.name);
  return {host, snapshot, token: ''};
}

// A node change between a move's steps would drop its link peer.
const movingScript = script(`journal=/opt/2server/control/move.json
[ ! -f $journal ] || jq -r 'if .closedAt then empty else "moving" end' $journal`);

// Node changes hold the server lock and end with one snapshot commit.
export async function changeCluster<T>(ssh: Config['ssh'], operation: string, node: string, fn: (m: Master) => Promise<T>): Promise<T> {
  tracked();
  const first = await openMaster(ssh), token = crypto.randomUUID();
  let history: Master['history'];
  const held = lockGuard(first.host, token, undefined, async code => {
    if (history && !history.saved) await recordLocked(first.host, token, historyRecord({action: history.action, resource: history.resource, ok: false, code}));
  });
  await ops.acquire(first.host, operation, ['server'], 0, token).catch(error => { held.drop(); throw error; });
  try {
    const m: Master = {...await openMaster(ssh), token};
    if ((await ops.remote(m.host, movingScript)).trim()) throw new CliError('E_MOVE_INCOMPLETE', 'A server move is in progress; nodes cannot change now',
      {exit: 3, hint: 'See 2srv server move status'});
    m.history = history = {action: operation, resource: `node/${node}`, saved: false};
    try {
      await ops.resolveOrigin(m.host);
      await markChanging();
      const result = await withSnapshotValues(m.snapshot, () => fn(m), m.snapshot.config);
      held.saved();
      return result;
    } catch (error) {
      const {action, resource, started, saved} = m.history;
      if (started && !saved) await settle(async () => {
        await ops.appendHistory(m.host, token, historyRecord({action, resource, ok: false, code: failureCode(error)}));
        m.history!.saved = true;
      });
      throw error;
    }
  } finally { await ops.release(first.host, token); held.drop(); }
}

export async function commitCluster(m: Master, cluster: Cluster): Promise<void> {
  // A key path belongs to one operator's machine, as for the master's own connection.
  const nodes = cluster.nodes.map(n => {
    if (n.ssh.kind !== 'ssh') return n;
    const {identityFile: _, ...ssh} = n.ssh;
    return {...n, ssh};
  });
  const record = m.history && !m.history.saved ? historyRecord({action: m.history.action, resource: m.history.resource, ok: true}) : undefined;
  // In one step with the mark, so a signal adds no second record.
  await settle(async () => {
    await ops.commitSnapshot(m.host, m.snapshot, {...m.snapshot, config: {...m.snapshot.config, cluster: {...cluster, nodes}},
      state: record ? withRecord(m.snapshot.state, record) : m.snapshot.state}, m.token, false);
    if (m.history) m.history.saved = true;
  });
}
