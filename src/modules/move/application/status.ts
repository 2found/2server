import { setServer } from '../../../shared/cli/output';
import type { CommandResult } from '../../../shared/cli/result';
import type { Config } from '../../config/application/config';
import type { HostState,UnitLoss } from '../domain/host';
import { isOpenJournal,moveSteps,type MoveJournal } from '../domain/journal';
import { formatBytes,nextStep,plural,withIdentity } from '../domain/steps';
import { bare,door,locate,openTime } from './context';
import { moveOperations as ops } from './operations';
import { addresses,noMove,staleLines } from './report';

// What the new VM holds that the old one does not. Null when it cannot be read.
export async function lossSince(oldHost: Config, newHost: Config, since: string): Promise<UnitLoss[] | null> {
  try { return await ops.changedSince(newHost, await ops.readUnits(oldHost), since); }
  catch { return null; }
}
export function lossLines(loss: UnitLoss[] | null): string[] {
  if (!loss) return ['  what was written there is unknown'];
  const changed = loss.filter(u => u.files);
  if (!changed.length) return ['  no changed files yet'];
  return [...changed.map(u => `  ${u.unit.padEnd(12)}${plural(u.files, 'new or changed file')}, ${formatBytes(u.bytes)} since the switch`),
    '  Engines also write files of their own, so a count alone does not mean someone wrote data.'];
}

// Who visitors reach while the move holds the page: the old VM until the records
// have switched, then the new one. A locked VM does not start its edge after a
// reboot, so then nobody gets a page.
export type Visitors = 'normal' | 'maintenance' | 'unreachable';
export function visitorsSee(journal: MoveJournal, oldState?: HostState, newState?: HostState): Visitors {
  if (!journal.frozenAt || journal.done.open) return 'normal';
  return (journal.done.dns ? newState : oldState)?.edge === 'stopped' ? 'unreachable' : 'maintenance';
}
export const noPage = (journal: MoveJournal) =>
  `no page: the web server (Caddy) of the ${journal.done.dns ? 'new' : 'old'} VM is stopped, as after a reboot. Continue the move or roll it back.`;

const clock = (time: string) => `${new Date(time).toISOString().slice(11, 19)}Z`;
export async function statusResult(journal: MoveJournal, oldSsh: Config['ssh'], oldState: HostState): Promise<CommandResult> {
  const newHost = bare(withIdentity(journal.to.ssh, oldSsh));
  const answer = await door(journal, newHost);
  const opened = journal.openedAt || answer.door === 'open' || answer.door === 'moved' ? true : answer.door === 'unknown' ? null : false;
  const since = opened === false ? undefined : openTime(journal, answer.state);
  const loss = opened === false ? [] : answer.reachable ? await lossSince(bare(oldSsh), newHost, since!) : null;
  const state = journal.rollingBackAt ? 'rolling-back' : moveSteps.every(s => journal.done[s]) ? 'done' : 'incomplete';
  const step = journal.failed?.step ?? nextStep(journal);
  const visitors = visitorsSee(journal, oldState, answer.state);
  const done = moveSteps.filter(s => journal.done[s] && s !== journal.failed?.step);
  const rest = moveSteps.filter(s => !journal.done[s] && s !== journal.failed?.step);
  const row = (names: string, text: string) => `  ${names.padEnd(40)} ${text}`;
  return {command: 'server move status', server: journal.server,
    data: {state, step: step ?? null, opened, visitors, lossOnRollback: loss, ...(since ? {openedAt: since} : {})},
    lines: [
      `Move ${journal.server} → ${addresses(journal, oldSsh).to}, started ${journal.startedAt}`,
      ...(done.length ? [row(done.join(' '), 'done')] : []),
      ...(journal.failed ? [row(journal.failed.step, `failed ${clock(journal.failed.at)}: ${journal.failed.message}`)] : []),
      ...(rest.length ? [row(rest.join(' '), 'not started')] : []),
      ...(journal.rollingBackAt ? ['A rollback is not finished. Run: 2srv server move rollback --apply'] : []),
      opened === false
        ? `Visitors: ${visitors === 'maintenance' ? `maintenance page since ${clock(journal.frozenAt!)}.` : visitors === 'unreachable' ? noPage(journal) : 'no change.'} Rollback now loses nothing.`
        : opened ? `The new VM accepts writes since ${since}. Rollback drops them:` : `The new VM does not answer; it may accept writes since ${since}. Rollback drops them:`,
      ...(opened === false ? [] : lossLines(loss)),
      ...(journal.done.dns ? staleLines(journal) : []),
    ]};
}

export async function moveStatus(ssh: Config['ssh']): Promise<CommandResult> {
  const at = await locate(ssh, true);
  const journal = at.state.journal;
  if (!isOpenJournal(journal)) return noMove('server move status');
  setServer(journal.server);
  return statusResult(journal, at.ssh, at.state);
}
