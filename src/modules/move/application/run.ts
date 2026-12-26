import { progress,ReportedError,setServer } from '../../../shared/cli/output';
import type { CommandResult } from '../../../shared/cli/result';
import { CliError } from '../../../shared/domain/errors';
import { guard as onSignal } from '../../../shared/infrastructure/interrupt';
import type { Config } from '../../config/application/config';
import { isOpenJournal,moveSteps,type MoveJournal,type MoveStep } from '../domain/journal';
import { addressOf,estimateDowntime,formatDuration,nextStep,sameSsh,stripIdentity,warmSteps } from '../domain/steps';
import { sameMachine } from '../../server/domain/schema';
import { causeCode,door,locate,messageOf,movingSnapshot,newRun,openTime,save,type Located,type MoveRun } from './context';
import { recordRun } from './history';
import { moveOperations as ops } from './operations';
import { previewMove } from './preview';
import { addresses,doneResult } from './report';
import { noPage,statusResult,visitorsSee } from './status';
import { stepRunners } from './steps';

export interface MoveOptions {
  ssh: Config['ssh'];             // the connected server
  target: MoveJournal['to'];      // from the --to file, key path included
  file: string;                   // the --to argument, for the commands to run next
  copyOnly: boolean; apply: boolean;
  leaveBehind?: string[]; endpoint?: string;
}

const usage = () => new CliError('E_USAGE', '--to is the server you are connected to', {exit: 2});
const incomplete = (message: string, hint: string) => new CliError('E_MOVE_INCOMPLETE', message, {exit: 3, hint});

// What an unfinished move allows `move --to` to do.
function guard(journal: MoveJournal, o: MoveOptions): void {
  if (!sameSsh(o.target.ssh, journal.to.ssh)) throw incomplete('A move to another VM is in progress', '2srv server move status');
  if (journal.rollingBackAt) throw incomplete('A rollback of this move is not finished', '2srv server move rollback --apply');
  if (o.copyOnly && journal.frozenAt) throw incomplete('The move is past the copy: the old VM is frozen', '2srv server move status');
}
const finished = (journal: MoveJournal) => moveSteps.every(step => journal.done[step]);

async function runFor(at: Located, journal: MoveJournal | undefined, o: MoveOptions): Promise<MoveRun> {
  const snapshot = await movingSnapshot(at.host, journal);
  const name = snapshot.config.name;
  setServer(name);
  if (journal && journal.server !== name) throw new CliError('E_FAILED', 'The move journal belongs to another server');
  const previous = at.state.journal;
  const next: MoveJournal = journal ? structuredClone(journal) : {
    // The token is chosen now, so a record written before the freeze can use it.
    version: 1, id: crypto.randomUUID(), lockToken: crypto.randomUUID(), server: name, startedAt: ops.now(), to: o.target, done: {}, leaveBehind: [], measured: {bytes: 0},
    // The copies an earlier try left there get the files changed since compared.
    ...(previous?.lastPassStartedAt && sameSsh(previous.to.ssh, o.target.ssh) ? {lastPassStartedAt: previous.lastPassStartedAt} : {}),
  };
  if (!next.frozenAt) {
    next.to = {...o.target, ssh: stripIdentity(o.target.ssh)};
    if (o.leaveBehind) next.leaveBehind = o.leaveBehind;
    if (o.endpoint) next.endpoint = o.endpoint;
  }
  const m = await newRun(next, !!journal, at.ssh, o.target.ssh, snapshot);
  // Containers are stopped now: only what was saved at the freeze is complete.
  if (next.frozenAt) m.units = await ops.readUnits(m.oldHost);
  return m;
}

const passThrough = ['E_MOVE_BLOCKED', 'E_LOCKED', 'E_USAGE', 'E_INVALID_FILE'];
// `ran`: the step itself succeeded and only recording it failed, so it is not marked failed.
async function failure(m: MoveRun, step: MoveStep, ran: boolean, error: unknown, o: MoveOptions): Promise<unknown> {
  const j = m.journal, cause = causeCode(error), message = messageOf(error);
  if (!m.persisted || (!j.frozenAt && passThrough.includes(cause))) return error;
  if (!ran) j.failed = {step, at: ops.now(), code: cause, message};
  await save(m).catch(() => {});
  await recordRun(m, cause);
  let opened: boolean | null = !!j.openedAt;
  let openedAt = j.openedAt;
  if (!opened && j.done.dns) {
    const answer = await door(j, m.newHost);
    opened = answer.door === 'open' || answer.door === 'moved' ? true : answer.door === 'unknown' ? null : false;
    if (opened) openedAt = openTime(j, answer.state);
  }
  const back = opened === false;
  const reached = j.frozenAt && !j.done.open ? await ops.readHost(j.done.dns ? m.newHost : m.oldHost).catch(() => undefined) : undefined;
  const visitors = visitorsSee(j, reached, reached);
  return new ReportedError('E_MOVE_INCOMPLETE', message, {exit: 5, retryable: true, step,
    hint: back ? 'Run the same command to continue, or server move rollback --apply' : 'Run the same command to continue; server move rollback lists what going back would lose',
    details: {cause, opened, lossOnRollback: back ? [] : null, visitors},
  }, {err: [
    `${cause}: ${message}`,
    ...(error instanceof CliError && error.options.hint ? [error.options.hint] : []),
    !j.frozenAt ? 'Apps keep running on the old VM; users see no change.'
      : back ? `Visitors see ${visitors === 'unreachable' ? noPage(j) : 'the maintenance page.'} No write was accepted on the new VM, so nothing can be lost.`
      : opened ? `The new VM is open: it accepts writes since ${openedAt}.`
      : 'The new VM does not answer, so it may already accept writes.',
    `Continue: 2srv server move --to ${o.file} --apply`,
    `Go back:  2srv server move rollback${back ? ' --apply' : '   (lists what would be lost)'}`,
  ]});
}

async function runSteps(m: MoveRun, o: MoveOptions): Promise<void> {
  const j = m.journal;
  if (j.frozenAt) progress(`resume   continuing at step ${nextStep(j)} (started ${j.startedAt})`);
  let running: MoveStep | undefined;
  const drop = onSignal({record: code => recordRun(m, code, running === 'freeze')});
  for (const step of moveSteps) {
    const warm = warmSteps.includes(step);
    if (o.copyOnly && !warm) break;
    // Until the freeze every run repeats the warm steps: the old VM kept writing.
    if (j.done[step] && (j.frozenAt || !warm)) continue;
    let ran = false;
    running = step;
    try {
      if (!m.lease!.alive()) throw new CliError('E_SSH_UNREACHABLE', 'The move lost its hold on the old VM', {exit: 4, retryable: true});
      const text = await stepRunners[step](m);
      ran = true;
      j.done[step] = ops.now();
      delete j.failed;
      await save(m);
      if (text) progress(`${step.padEnd(9)}${text}`);
    } catch (error) {
      try { throw await failure(m, step, ran, error, o); }
      finally { drop(); }
    }
  }
  drop();
}

function copiedResult(m: MoveRun, o: MoveOptions): CommandResult {
  const estimate = estimateDowntime(m.snapshot.config, m.units, m.journal.measured);
  const next = `2srv server move --to ${o.file} --apply`;
  return {command: 'server move', server: m.journal.server, warnings: m.warnings,
    data: {state: 'copied', expectedDowntimeSeconds: estimate?.total ?? null, next: [next]},
    lines: [
      `Copied. Apps on ${addressOf(m.from)} were not touched and keep running.`,
      ...(estimate ? [`Expected downtime: at most ${formatDuration(estimate.total)} (stop ${formatDuration(estimate.stop)} at most, last copy ${formatDuration(estimate.copy)}, start and DNS 60s).`] : []),
      `Next: ${next}`,
    ]};
}

export async function moveServer(o: MoveOptions): Promise<CommandResult> {
  // Only a connection that already points at the target looks for the old VM behind it.
  const same = sameMachine(o.target.ssh, o.ssh);
  const at = await locate(o.ssh, same);
  const openJournal = (state: Located['state']) => isOpenJournal(state.journal) ? state.journal : undefined;
  if (same && !(at.followed && openJournal(at.state))) throw usage();
  const settled = async (journal: MoveJournal | undefined) => {
    if (!journal) return;
    setServer(journal.server);
    guard(journal, o);
    return finished(journal) ? doneResult(journal, at.ssh, o.target.ssh) : undefined;
  };
  if (!o.apply) {
    const journal = openJournal(at.state);
    const done = await settled(journal);
    if (done) return done;
    if (journal?.frozenAt) {
      const status = await statusResult(journal, at.ssh, at.state);
      return {...status, command: 'server move', lines: [...status.lines, 'Nothing changed. Pass --apply to continue the move.']};
    }
    return previewMove(await runFor(at, journal, o));
  }
  const lease = await ops.takeLease(at.host);
  try {
    // Read again under the lease: another run may have moved on since.
    const state = await ops.readHost(at.host);
    const journal = openJournal(state);
    if (same && !journal) throw usage();
    const done = await settled(journal);
    if (done) return done;
    const m = await runFor({...at, state}, journal, o);
    m.lease = lease;
    await runSteps(m, o);
    if (o.copyOnly) return copiedResult(m, o);
    return {...await doneResult(m.journal, at.ssh, o.target.ssh, m.from.originIp), warnings: m.warnings};
  } finally { await lease.end().catch(() => {}); }
}
