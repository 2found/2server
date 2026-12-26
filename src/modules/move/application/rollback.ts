import { progress,ReportedError,setServer } from '../../../shared/cli/output';
import type { CommandResult } from '../../../shared/cli/result';
import { CliError } from '../../../shared/domain/errors';
import { guard } from '../../../shared/infrastructure/interrupt';
import { connectionLost } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import type { Snapshot } from '../../control/application/snapshot';
import type { HistoryEntryFile } from '../../control/domain/history';
import { withExtensionDomains } from '../../extensions/application/registry';
import { isOpenJournal,type MoveJournal } from '../domain/journal';
import { beforeOpen,formatDuration,plural,retryAfterSeconds,secondsBetween,startOrder,unitTimers,withIdentity } from '../domain/steps';
import { bare,causeCode,door,domainsOf,locate,messageOf,movingSnapshot,newRun,openTime,unlock,warn,withSecrets,type Door,type MoveRun } from './context';
import { entryOf,keepEntry,recordFailure,savedEntries,serveEntries } from './history';
import { moveOperations as ops } from './operations';
import { dropRevoked,noteRevoked } from './read-keys';
import { linkWorkers,reopenWorkers,startWorkers,workerPeers } from './workers';
import { pointConnection } from './open';
import { addresses,noMove } from './report';
import { lossLines,lossSince } from './status';

type Ssh = Config['ssh'];
const command = 'server move rollback';

interface Assessment {
  journal: MoveJournal; oldSsh: Ssh; newSsh: Ssh; answer: Door;
  openedAt?: string;       // set when going back drops writes and must be confirmed
}
async function assess(journal: MoveJournal, oldSsh: Ssh): Promise<Assessment> {
  const newSsh = withIdentity(journal.to.ssh, oldSsh);
  const answer = await door(journal, bare(newSsh));
  const drops = answer.door === 'open' || answer.door === 'unknown';
  return {journal, oldSsh, newSsh, answer, ...(drops ? {openedAt: openTime(journal, answer.state)} : {})};
}

// Refuses unless the operator named the exact time from which writes are dropped.
async function confirm(a: Assessment, discardSince?: string): Promise<void> {
  if (a.answer.door === 'moved')
    throw new CliError('E_MOVE_OPENED', 'The server has moved on from the new VM; there is no way back from here', {exit: 3, hint: 'Go back from where the server is now'});
  const since = a.openedAt;
  if (!since || (discardSince !== undefined && Date.parse(discardSince) === Date.parse(since))) return;
  const loss = a.answer.reachable ? await lossSince(bare(a.oldSsh), bare(a.newSsh), since) : null;
  const to = addresses(a.journal, a.oldSsh).to;
  const run = `2srv server move rollback --discard-since ${since} --apply`;
  const details = {openedAt: since, lossOnRollback: loss};
  if (discardSince !== undefined)
    throw new CliError('E_CONFIRM', `--discard-since must be exactly ${since}`, {exit: 3, hint: run, details});
  const message = a.answer.door === 'open' ? `${to} accepts writes since ${since}`
    : `${to} ${a.answer.reachable ? 'does not show its state' : 'does not answer'}; it may accept writes since ${since}`;
  throw new ReportedError('E_MOVE_OPENED', message, {exit: 3, hint: run, details}, {err: [
    `E_MOVE_OPENED: ${message} (${formatDuration(secondsBetween(since, ops.now()))} ago)`,
    'Going back drops everything written since then:', ...lossLines(loss),
    ...(a.answer.reachable
      ? ['To keep the new data, move back instead: finish this move, then server move --to old.server.json']
      : ['Its Apps start again if it comes back.']),
    `To drop it: ${run}`,
  ]});
}

// Records the preview would still have to return, as Cloudflare has them now.
async function recordsToReturn(a: Assessment): Promise<string> {
  const changes = a.journal.dns?.changes ?? [];
  if (!changes.length || !a.journal.done.start) return '0 records';
  try {
    const snapshot = await movingSnapshot(bare(a.oldSsh), a.journal);
    const m = await newRun(a.journal, true, a.oldSsh, a.newSsh, snapshot, true);
    const back = await withSecrets(m, () => ops.planOriginSwitch(withExtensionDomains(m.from), changes[0]!.to, changes[0]!.from));
    return `${plural(back.changes.length, 'record')}${back.changes.length ? '' : ' (already back)'}`;
  } catch { return `up to ${plural(changes.length, 'record')}`; }
}

async function preview(a: Assessment): Promise<CommandResult> {
  const j = a.journal, {from, to} = addresses(j, a.oldSsh);
  const units = j.frozenAt ? (await ops.readUnits(bare(a.oldSsh))).length : 0;
  const loss = a.openedAt ? await lossSince(bare(a.oldSsh), bare(a.newSsh), a.openedAt) : [];
  return {command, server: j.server, data: {state: 'preview', openedAt: a.openedAt ?? null, lossOnRollback: loss}, lines: [
    a.openedAt ? `Go back to ${from}. Everything written on ${to} since ${a.openedAt} is dropped:`
      : `Go back to ${from}. No write was accepted on ${to}: nothing is lost.`,
    ...(a.openedAt ? lossLines(loss) : []),
    j.frozenAt
      ? `Starts ${plural(units, 'unit')} on the old VM, returns ${await recordsToReturn(a)}, stops the copies on the new VM.`
      : 'The old VM was never stopped; removes the link and closes the move.',
    'Nothing changed. Pass --apply to run it.',
  ]};
}

// Stops the new VM for good. Returns false when it opened after it was assessed.
async function retireNew(m: MoveRun, a: Assessment): Promise<boolean> {
  const j = m.journal, token = j.lockToken!;
  const quietly = async (what: string, effect: () => Promise<unknown>) => {
    try { await effect(); } catch (error) { warn(m, `${what}: ${messageOf(error)}`); }
  };
  const stop = async (units: typeof m.units) => {
    for (const unit of units) await quietly(`could not stop ${unit.name} on the new VM`, () => ops.runUnitScript(m.to, `stop ${unit.name}`, unit.scripts.stop));
  };
  if (await ops.closeDoor(m.newHost, token) === 'open') {
    if (!a.openedAt) return false;
    if (domainsOf(m.to).length) await quietly('could not show the maintenance page on the new VM',
      () => withSecrets(m, () => ops.setMaintenance(m.to, {domains: 'all', retryAfterSeconds})));
    // Its timers write to shared backup destinations: they must be off.
    await ops.setTimers(m.to, unitTimers(m.units), false);
    await stop(startOrder(m.units).reverse());
    await ops.withdrawControl(m.to);
    await unlock(m.newHost, token);
  } else if (j.done.sync) await stop(beforeOpen(m.units).reverse());
  // What really guarantees nothing there runs any more.
  await ops.removeContainers(m.to);
  await noteRevoked(m);
  await ops.removeReadKeys(m.to);
  return true;
}

// The new VM is left alone when it does not answer or holds something else now.
function newParts(a: Assessment, warnings: string[]): boolean {
  const to = addresses(a.journal, a.oldSsh).to;
  if (!a.answer.reachable) warn({warnings}, `${to} does not answer; the copies are still there${a.openedAt ? ' and its Apps start again if it comes back' : ''}`);
  else if (a.answer.door === 'foreign') warn({warnings}, `${to} holds another server now; it is left as it is`);
  return a.answer.reachable && a.answer.door !== 'foreign';
}

// Before the freeze nothing on the old VM changed but the link and maybe the lock.
async function closeWarm(a: Assessment, warnings: string[]): Promise<void> {
  const j = a.journal, oldHost = bare(a.oldSsh), newHost = bare(a.newSsh);
  await ops.stopSource(oldHost);
  if (newParts(a, warnings)) {
    if (j.done.prepare) {
      await ops.removeContainers(newHost);
      await ops.removeReadKeys(newHost);
    }
    await ops.removeLink(newHost);
  }
  // A master with workers keeps its link: only the new VM leaves the peer list.
  const {config} = await ops.fetchSnapshot(oldHost);
  if (config.cluster) await ops.setLinkPeers(oldHost, workerPeers(config));
  else await ops.removeLink(oldHost);
}

async function restoreOld(a: Assessment, snapshot: Snapshot, warnings: string[]): Promise<boolean> {
  const j = a.journal, oldHost = bare(a.oldSsh);
  const m = await newRun(j, true, a.oldSsh, a.newSsh, snapshot, true);
  m.warnings = warnings;
  m.units = await ops.readUnits(oldHost);
  await ops.acquire(oldHost, 'server move', ['server'], 0, j.lockToken!);
  const touchNew = newParts(a, warnings);
  if (touchNew && !await retireNew(m, a)) return false;
  // While the old VM is still locked and answers no reads.
  await dropRevoked(m);
  const {from} = addresses(j, a.oldSsh);
  // Cloudflare may be unreachable, or a record recreated by hand. The old VM comes
  // back all the same: nothing on the new one runs, and the move stays open until
  // the records are returned.
  let dnsError: unknown;
  if (j.done.start && j.dns?.changes.length) {
    try {
      await withSecrets(m, () => ops.revertOriginSwitch(withExtensionDomains(m.from), j.dns!));
      progress(`dns      records point to ${from}`);
    } catch (error) {
      dnsError = error;
      progress(`dns      ${messageOf(error)}; the old VM starts first`);
    }
  }
  const state = await ops.readHost(oldHost);
  // Still `current` when the fence never completed; keep whatever it points at.
  await ops.unfence(m.from, j.server, state.control === 'live' ? state.revision! : j.originalRevision!);
  const units = startOrder(m.units);
  for (const unit of units) await ops.runUnitScript(m.from, `resume ${unit.name}`, unit.scripts.resume);
  await ops.setTimers(m.from, unitTimers(m.units), true);
  const cluster = m.snapshot.config.cluster;
  if (cluster) {
    // What runs on workers may be newer than what the old master holds: stop it first.
    await reopenWorkers(m);
    await ops.setLinkPeers(m.from, workerPeers(m.from));
    await startWorkers(m, await linkWorkers(m, {...m.from, originIp: cluster.endpoint}, cluster.publicKey));
  }
  for (const unit of units) await ops.runUnitScript(m.from, `verify ${unit.name}`, unit.scripts.verify);
  if (domainsOf(m.from).length) await withSecrets(m, () => ops.clearMaintenance(m.from));
  progress(`old      unlocked${units.length ? `, ${units.map(u => u.name).join(', ')} healthy` : ''}`);
  await ops.stopSource(m.from);
  if (touchNew) {
    await ops.removeLink(m.to);
    progress('new      copies stopped, no control state');
  }
  if (!cluster) await ops.removeLink(m.from);
  if (dnsError) throw dnsError;
  return true;
}

// Marked first: from then on the move cannot continue, so a crash here is finished, not undone.
async function execute(a: Assessment): Promise<CommandResult> {
  const j = a.journal, oldHost = bare(a.oldSsh), warnings: string[] = [];
  const record = () => ops.writeJournal(oldHost, j);
  // Read before the mark: an interrupted finish has removed it, and a marked
  // journal would then block finish as well.
  const snapshot = j.frozenAt ? await movingSnapshot(oldHost, j).catch(error => {
    if (connectionLost(error)) throw error;
    throw new CliError('E_MOVE_INCOMPLETE', 'The old VM no longer has the moved configuration; nothing was changed',
      {exit: 3, hint: 'If server move finish was started, run: 2srv server move finish --apply'});
  }) : undefined;
  if (!j.rollingBackAt) { j.rollingBackAt = ops.now(); await record(); }
  if (a.openedAt && !j.openedAt && a.answer.door === 'open') { j.openedAt = a.openedAt; await record(); }
  if (!snapshot) await closeWarm(a, warnings);
  else if (!await restoreOld(a, snapshot, warnings)) {
    // Published after it was assessed: nothing was changed, so ask for the confirmation.
    delete j.rollingBackAt;
    await record();
    await confirm(await assess(j, a.oldSsh));
    throw new CliError('E_FAILED', 'The new VM changed during the rollback; run it again');
  }
  await pointConnection(a.oldSsh, a.newSsh);
  // A leftover only points at a closed move.
  if (a.answer.reachable && a.answer.door !== 'foreign') await ops.removeOrigin(bare(a.newSsh)).catch(() => {});
  // While the move is open and locked, so a rerun after a kill writes it again.
  await serveEntries(oldHost, oldHost, j, [...await savedEntries(oldHost, j), entryOf(command, undefined, j.id)], true);
  j.closedAt = ops.now();
  delete j.failed;
  await record();
  // Last: once others may deploy here, nothing may start the saved units again.
  if (j.lockToken) await unlock(oldHost, j.lockToken);
  const downtime = j.frozenAt ? secondsBetween(j.frozenAt, j.closedAt) : 0;
  return {command, server: j.server, warnings, data: {state: 'rolled-back', downtimeSeconds: downtime}, lines: [
    `Back on ${addresses(j, a.oldSsh).from}. ${j.frozenAt ? `Downtime was ${formatDuration(downtime)}.` : 'Apps never stopped.'} The copied files stay on the new VM for a next try.`,
  ]};
}

export async function rollbackMove(ssh: Ssh, o: {apply: boolean; discardSince?: string}): Promise<CommandResult> {
  const at = await locate(ssh, true);
  const closed: MoveJournal | undefined = at.state.journal;
  if (!isOpenJournal(at.state.journal)) {
    // An earlier run stopped between closing the move and releasing its lock.
    if (o.apply && closed?.rollingBackAt && closed.lockToken) await unlock(at.host, closed.lockToken);
    return noMove(command);
  }
  setServer(at.state.journal.server);
  if (!o.apply) {
    const a = await assess(at.state.journal, at.ssh);
    await confirm(a, o.discardSince);
    return preview(a);
  }
  const lease = await ops.takeLease(at.host);
  try {
    const journal = (await ops.readHost(at.host)).journal;
    if (!isOpenJournal(journal)) return noMove(command);
    const a = await assess(journal, at.ssh);
    await confirm(a, o.discardSince);
    // The move's file always; the old VM's state too while it serves one. A closed
    // move has its record, and its lock may be free already.
    const failed = async (entry: HistoryEntryFile) => {
      if (journal.closedAt) return;
      await keepEntry(at.host, journal, entry);
      await serveEntries(at.host, at.host, journal, [entry], !!journal.frozenAt);
    };
    const drop = guard({record: async code => { if (journal.rollingBackAt) await failed(entryOf(command, code)); }});
    try { return await execute(a); }
    catch (error) {
      const cause = causeCode(error);
      // Until the mark is written the move is as it was.
      if (cause === 'E_MOVE_OPENED' || !journal.rollingBackAt) throw error;
      const hint = '2srv server move rollback --apply';
      // A lost connection could not take it.
      await recordFailure(error, cause, failed, command);
      throw new ReportedError('E_MOVE_INCOMPLETE', messageOf(error), {exit: 5, retryable: true, step: 'rollback', hint, details: {cause}},
        {err: [`${cause}: ${messageOf(error)}`, ...(error instanceof CliError && error.options.hint ? [error.options.hint] : []), 'The rollback is not finished; the move cannot continue.', `Run: ${hint}`]});
    } finally { drop(); }
  } finally { await lease.end().catch(() => {}); }
}
