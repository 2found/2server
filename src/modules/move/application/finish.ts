import { ReportedError,setServer } from '../../../shared/cli/output';
import type { CommandResult } from '../../../shared/cli/result';
import { CliError } from '../../../shared/domain/errors';
import { guard } from '../../../shared/infrastructure/interrupt';
import { quote } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import type { HistoryEntryFile } from '../../control/domain/history';
import type { Uncopied } from '../domain/host';
import { isOpenJournal,type MoveJournal } from '../domain/journal';
import { formatBytes,plural,withIdentity } from '../domain/steps';
import { moveTrees,unitTrees } from '../domain/trees';
import { bare,causeCode,locate } from './context';
import { entryOf,recordFailure,serveEntries } from './history';
import { moveOperations as ops } from './operations';
import { forgetWorkers } from './workers';
import { addresses,noMove,sshFlagHere,staleLines } from './report';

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

const kept = (j: MoveJournal) => j.leaveBehind.filter(i => i.startsWith('container:')).map(i => i.slice('container:'.length));
const visible = (text: string) => text.replace(/[\x00-\x1f\x7f]/g, '?');

// Data the move did not copy dies with this VM, so each item must be named.
function uncopiedLines(left: Uncopied[]): string[] {
  const width = Math.max(...left.map(i => i.item.length)) + 2;
  return left.map(i => `  ${visible(i.item).padEnd(width)}${formatBytes(i.bytes).padStart(9)}${i.what ? `   ${visible(i.what)}` : ''}`);
}
function mustName(ssh: Config['ssh'], left: Uncopied[], discard: string[]): ReportedError {
  const unknown = discard.filter(name => !left.some(i => i.item === name));
  const message = `${unknown.length ? `not in the list: ${visible(unknown.join(', '))}; ` : ''}${plural(left.length, 'item')} on the old VM ${left.length === 1 ? 'was' : 'were'} not copied and must be named; nothing was deleted`;
  const run = discardCommand(ssh, left);
  return new ReportedError('E_CONFIRM', message, {exit: 3, hint: `Copy what you still need. To delete all of it: ${run}`, details: {uncopied: left}}, {
    err: [`E_CONFIRM: ${message}`, ...uncopiedLines(left), 'Copy what you still need. To delete all of it, name it:', `  ${run}`]});
}
const discardCommand = (ssh: Config['ssh'], left: Uncopied[]) =>
  `2srv server move finish ${sshFlagHere(ssh)} --discard ${quote(left.map(i => visible(i.item)).join(','))} --apply`;

export async function finishMove(ssh: Config['ssh'], o: {apply: boolean; discard?: string[]}): Promise<CommandResult> {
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
    const units = await ops.readUnits(at.host), trees = unitTrees(units);
    const {left, stays} = await ops.uncopied(at.host, j.server, moveTrees(units), kept(j));
    const uses = (trees.length ? await ops.measureTrees(at.host, trees) : []).filter(u => u.exists);
    const volumes = uses.filter(u => u.key.startsWith('volume:')).length;
    const bytes = uses.reduce((sum, u) => sum + u.bytes, 0);
    const from = addresses(j, at.ssh).from;
    return {command, server: j.server, data: {state: 'preview', directories: uses.length - volumes, volumes, bytes, uncopied: left, leftBehind: stays}, lines: [
      `Wipe ${from}: secrets, certificates, App env files, ${uses.length - volumes} data directories, ${plural(volumes, 'volume')} (${formatBytes(bytes)}).`,
      ...(left.length ? ['', 'Not copied by the move, and deleted too:', ...uncopiedLines(left),
        'Copy what you still need. To delete all of it, name it:', `  ${discardCommand(at.ssh, left)}`, ''] : []),
      ...(stays.length ? ['', 'Left behind and not wiped, but gone when you delete the VM:', ...uncopiedLines(stays), ''] : []),
      ...staleLines(j),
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
    const keep = kept(j), copied = moveTrees(units), discard = o.discard ?? [];
    const {left, stays} = await ops.uncopied(at.host, j.server, copied, keep);
    if (left.some(i => !discard.includes(i.item))) throw mustName(at.ssh, left, discard);
    const written = (entry: HistoryEntryFile) => serveEntries(newHost, at.host, j, [entry], false);
    const drop = guard({record: async code => { if (!j.closedAt) await written(entryOf(command, code)); }});
    let provider: string | undefined;
    try {
      provider = await providerCommand(at.host, j);
      // The VM lists again before its first deletion, and refuses a name it does not know.
      await ops.wipe(at.host, j.server, {trees: unitTrees(units), copied, keep, discard});
      // A move onward from the new VM uses its link; leave that one up. With
      // workers, the new VM's link is the cluster itself.
      const {config} = await ops.fetchSnapshot(newHost);
      if (config.cluster) await forgetWorkers(config, newHost.ssh);
      else if (!isOpenJournal(state.journal)) await ops.removeLink(newHost);
      await ops.removeLink(at.host);
      // While the move is open, so a rerun after a kill writes it again.
      await written(entryOf(command, undefined, j.id));
      j.closedAt = ops.now();
      await ops.writeJournal(at.host, j);
      // Last: until the move is closed, a connection to the new VM finds it through this.
      // A leftover only costs a hint in `status` once the old VM is deleted.
      await ops.removeOrigin(newHost).catch(() => {});
    } catch (error) {
      await recordFailure(error, causeCode(error), written, command);
      throw error;
    } finally { drop(); }
    const from = addresses(j, at.ssh).from;
    return {command, server: j.server, data: {state: 'finished', leftBehind: stays, next: provider ? [provider] : []}, lines: [
      `Wiped ${from}. It still refuses 2server commands.`,
      ...(stays.length ? ['Left behind there, and gone when you delete the VM:', ...uncopiedLines(stays)] : []),
      ...staleLines(j),
      ...(provider ? ['Deleted files can remain in disk blocks and provider snapshots. Delete the VM, its disk and snapshots:', `  ${provider}`]
        : ['Deleted files can remain in disk blocks and provider snapshots. Delete the VM, its disk and snapshots at your provider.']),
    ]};
  } finally { await lease.end().catch(() => {}); }
}
