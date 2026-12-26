// The history of a move's runs, rollback and finish, on whichever VM serves the
// server afterwards. Nothing here throws or changes what the move does.
import { connectionLost } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import { appendRecords,historyRecord } from '../../control/application/history';
import { leavesNoRecord,recordAside } from '../../control/application/history-aside';
import type { HistoryEntryFile } from '../../control/domain/history';
import type { MoveJournal } from '../domain/journal';
import { moveOperations as ops } from './operations';

export const entryOf = (action: string, code?: string, id: string = crypto.randomUUID()): HistoryEntryFile =>
  [id, historyRecord({action, resource: 'server', ok: !code, ...(code ? {code} : {})})];

export const savedEntries = (oldHost: Config, journal: MoveJournal): Promise<HistoryEntryFile[]> =>
  ops.moveHistory(oldHost, journal.id).catch(() => []);
export async function keepEntry(oldHost: Config, journal: MoveJournal, entry: HistoryEntryFile): Promise<void> {
  await recordAside(() => ops.moveHistory(oldHost, journal.id, entry));
}

// Into the state `host` serves, under the move's own token: a lock left by a
// killed run is then released by the run that follows. `held`: the move holds
// that lock and releases it itself.
export async function serveEntries(host: Config, oldHost: Config, journal: MoveJournal, entries: HistoryEntryFile[], held: boolean): Promise<void> {
  await recordAside(async () => {
    if (!journal.lockToken) { journal.lockToken = crypto.randomUUID(); await ops.writeJournal(oldHost, journal); }
    const token = journal.lockToken;
    const free = () => ops.release(host, token);
    try {
      await ops.acquire(host, 'server move', ['server'], 0, token);
      await appendRecords(host, token, entries, false, ops);
    } finally {
      // Releasing a lock it never got fails, which changes nothing.
      if (!held) await free().catch(() => free().catch(() => {}));
    }
  });
}

// A run that failed or was interrupted. The old VM takes it until the freeze and
// the new one once it is open; between the two only the move's own file can.
export async function recordRun(m: {journal: MoveJournal; persisted: boolean; oldHost: Config; newHost: Config}, code: string, freezing = false): Promise<void> {
  const j = m.journal;
  if (!m.persisted) return;
  const entry = entryOf('server move', code);
  await keepEntry(m.oldHost, j, entry);
  if (j.openedAt) await serveEntries(m.newHost, m.oldHost, j, [entry], !j.done.open);
  // The freeze holds the lock and may or may not have saved its mark.
  else if (!j.frozenAt && !freezing) await serveEntries(m.oldHost, m.oldHost, j, [entry], false);
}

// A rollback or finish that failed past its refusals.
export async function recordFailure(error: unknown, code: string, write: (entry: HistoryEntryFile) => Promise<void>, action: string): Promise<void> {
  // One lost connection says nothing about the VM that takes the record.
  if (connectionLost(error) || !leavesNoRecord(error)) await write(entryOf(action, code));
}
