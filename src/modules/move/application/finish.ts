import { setServer } from '../../../shared/cli/output';
import type { CommandResult } from '../../../shared/cli/result';
import { CliError } from '../../../shared/domain/errors';
import type { Config } from '../../config/application/config';
import type { Tree } from '../domain/host';
import { isOpenJournal,type MoveJournal } from '../domain/journal';
import { formatBytes,plural,unitTrees,withIdentity } from '../domain/steps';
import { bare,locate } from './context';
import { moveOperations as ops } from './operations';
import { addresses,noMove } from './report';

const command = 'server move finish';
const refuse = (message: string) => new CliError('E_MOVE_INCOMPLETE', message, {exit: 3, hint: '2srv server move status'});

// The old VM is wiped only once the new one demonstrably serves this move.
async function ready(journal: MoveJournal, oldSsh: Config['ssh']) {
  if (journal.rollingBackAt) throw refuse('A rollback of this move is not finished');
  if (!journal.done.verify) throw refuse('The move is not verified yet; finish would delete the only proven copy');
  const newHost = bare(withIdentity(journal.to.ssh, oldSsh));
  const state = await ops.readHost(newHost);
  if (state.control !== 'live' || state.origin?.id !== journal.id) throw refuse('The new VM is not live with this move; the old VM is kept');
  return {newHost, state};
}

async function providerCommand(oldHost: Config, journal: MoveJournal): Promise<string | undefined> {
  if (oldHost.ssh.kind === 'gcp') return '2srv delete vm gcp -f old.tfvars';
  // The revision is gone once the VM was wiped by an earlier, interrupted run.
  const snapshot = journal.originalRevision ? await ops.fetchRevision(oldHost, journal.originalRevision).catch(() => undefined) : undefined;
  return snapshot?.config.vm?.kind === 'aws' ? '2srv delete vm aws -f old.tfvars' : undefined;
}

export async function finishMove(ssh: Config['ssh'], o: {apply: boolean}): Promise<CommandResult> {
  const at = await locate(ssh, true);
  if (!isOpenJournal(at.state.journal)) {
    // An earlier run stopped between closing the move and this.
    if (o.apply && at.followed) await ops.removeOrigin(bare(ssh));
    return noMove(command);
  }
  setServer(at.state.journal.server);
  if (!o.apply) {
    const j = at.state.journal;
    await ready(j, at.ssh);
    const trees: Tree[] = unitTrees(await ops.readUnits(at.host));
    const uses = (trees.length ? await ops.measureTrees(at.host, trees) : []).filter(u => u.exists);
    const volumes = uses.filter(u => u.key.startsWith('volume:')).length;
    const bytes = uses.reduce((sum, u) => sum + u.bytes, 0);
    const from = addresses(j, at.ssh).from;
    return {command, server: j.server, data: {state: 'preview', directories: uses.length - volumes, volumes, bytes}, lines: [
      `Wipe ${from}: secrets, certificates, App env files, ${uses.length - volumes} data directories, ${plural(volumes, 'volume')} (${formatBytes(bytes)}).`,
      'After this there is no way back to this VM.',
      'Nothing changed. Pass --apply to run it.',
    ]};
  }
  const lease = await ops.takeLease(at.host);
  try {
    const j = (await ops.readHost(at.host)).journal;
    if (!isOpenJournal(j)) return noMove(command);
    const {newHost, state} = await ready(j, at.ssh);
    const units = await ops.readUnits(at.host);
    const provider = await providerCommand(at.host, j);
    const keep = j.leaveBehind.filter(i => i.startsWith('container:')).map(i => i.slice('container:'.length));
    await ops.wipe(at.host, j.server, unitTrees(units), keep);
    // A move onward from the new VM uses its link; leave that one up.
    if (!isOpenJournal(state.journal)) await ops.removeLink(newHost);
    await ops.removeLink(at.host);
    j.closedAt = ops.now();
    await ops.writeJournal(at.host, j);
    // Last: until the move is closed, a connection to the new VM finds it through this.
    // A leftover only costs a hint in `status` once the old VM is deleted.
    await ops.removeOrigin(newHost).catch(() => {});
    const from = addresses(j, at.ssh).from;
    return {command, server: j.server, data: {state: 'finished', next: provider ? [provider] : []}, lines: [
      `Wiped ${from}. It still refuses 2server commands.`,
      ...(provider ? ['Deleted files can remain in disk blocks and provider snapshots. Delete the VM, its disk and snapshots:', `  ${provider}`]
        : ['Deleted files can remain in disk blocks and provider snapshots. Delete the VM, its disk and snapshots at your provider.']),
    ]};
  } finally { await lease.end().catch(() => {}); }
}
