import { setServer } from '../../../shared/cli/output';
import { CliError } from '../../../shared/domain/errors';
import { directHost } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import { withSnapshotValues } from '../../control/application/session';
import type { Snapshot } from '../../control/application/snapshot';
import type { Cluster } from '../domain/schema';
import { script } from '../infrastructure/host';
import { clusterOperations as ops } from './operations';

// The master VM: its committed configuration, bound to the operator's connection.
export interface Master { host: Config; snapshot: Snapshot; token: string }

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
export async function changeCluster<T>(ssh: Config['ssh'], operation: string, fn: (m: Master) => Promise<T>): Promise<T> {
  const first = await openMaster(ssh), token = crypto.randomUUID();
  await ops.acquire(first.host, operation, ['server'], 0, token);
  try {
    const m = {...await openMaster(ssh), token};
    if ((await ops.remote(m.host, movingScript)).trim()) throw new CliError('E_MOVE_INCOMPLETE', 'A server move is in progress; nodes cannot change now',
      {exit: 3, hint: 'See 2srv server move status'});
    await ops.resolveOrigin(m.host);
    return await withSnapshotValues(m.snapshot, () => fn(m), m.snapshot.config);
  } finally { await ops.release(first.host, token); }
}

export async function commitCluster(m: Master, cluster: Cluster): Promise<void> {
  // A key path belongs to one operator's machine, as for the master's own connection.
  const nodes = cluster.nodes.map(n => {
    if (n.ssh.kind !== 'ssh') return n;
    const {identityFile: _, ...ssh} = n.ssh;
    return {...n, ssh};
  });
  await ops.commitSnapshot(m.host, m.snapshot, {...m.snapshot, config: {...m.snapshot.config, cluster: {...cluster, nodes}}}, m.token, false);
}
