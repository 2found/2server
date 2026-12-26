// Records written beside a command: of one that failed or was interrupted, and of
// a change that holds no lock of its own. None throws, and each gives up after a
// bound, so the command keeps its own result, error and time.
import { CliError } from '../../../shared/domain/errors';
import { settle,within } from '../../../shared/infrastructure/interrupt';
import { connectionLost } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import type { HistoryRecord } from '../domain/history';
import { appendRecords,notRecorded } from './history';
import { acquire,fetchSnapshot,giveBack,lockResources } from './snapshot';

export const asideLimits = {ms: 15_000};
// A refused command changed nothing and has no record.
const refusals = new Set(['E_USAGE', 'E_INVALID_FILE', 'E_PLAN_CHANGED', 'E_LOCKED', 'E_SERVER_CHANGED', 'E_SERVER_MOVED', 'E_CLI_TOO_OLD',
  'E_STATE_SAVE', 'E_MOVE_INCOMPLETE', 'E_MOVE_OPENED', 'E_CONFIRM', 'E_NOT_CONNECTED', 'E_INTERRUPTED']);
// A lost connection cannot take a record, and trying would only add to the wait.
export const leavesNoRecord = (error: unknown): boolean =>
  connectionLost(error) || (error instanceof CliError && refusals.has(error.code));

// A signal waits for a record under way, at most its bound.
export async function recordAside(work: () => Promise<unknown>): Promise<void> {
  await settle(async () => {
    try { await within(asideLimits.ms, work); }
    catch (error) {
      // A locked VM of a move serves no state to write into.
      if (!(error instanceof CliError && error.code === 'E_SERVER_MOVED')) console.warn(notRecorded);
    }
  });
}
// An empty VM, or one that does not answer, has nothing to write into.
const served = (c: Config) => fetchSnapshot(c, {verifyOwner: !c.name}).catch(() => undefined);

// Under the lock `token` holds. A token that got no lock writes nothing.
export async function recordLocked(c: Config, token: string, record: HistoryRecord): Promise<void> {
  const resources = lockResources(token);
  if (!resources) return;
  await recordAside(async () => {
    const current = await served(c);
    if (current) await appendRecords(c, token, record, !resources.includes('server'), undefined, current);
  });
}
// For work that held no lock. The reservation of its own conflicts only with
// server-wide work, so it gets in beside a deploy.
export async function recordUnlocked(c: Config, record: HistoryRecord): Promise<void> {
  const token = crypto.randomUUID();
  let host: Config | undefined;
  // Shielded as a whole: a signal does not leave the lock behind.
  await settle(async () => {
    await recordAside(async () => {
      const snapshot = await served(c);
      if (!snapshot) return;
      host = {...c, name: snapshot.config.name};
      await acquire(host, record.action, ['history'], 0, token);
      // Read again under the reservation by the commit, which merges what arrived.
      await appendRecords(host, token, record, true, undefined, snapshot);
    });
    if (host) await within(asideLimits.ms, () => giveBack(host!, token))
      .catch(() => console.warn('warning: the lock of the history record may be held; inspect it with server lock'));
  });
}
