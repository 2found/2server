import { CliError } from '../../../shared/domain/errors';
import type { Config } from '../../config/application/config';
import { agentName,withRecord,withRecords,type HistoryEntryFile,type HistoryFields,type HistoryRecord } from '../domain/history';
import { lockOperator } from '../infrastructure/lock';
import { commitSnapshot,fetchSnapshot,type Snapshot } from './snapshot';

export function historyRecord(fields: HistoryFields): HistoryRecord {
  const {operator: user, host} = lockOperator(fields.action);
  const agent = agentName(process.env);
  return {...fields, appliedAt: new Date().toISOString(), by: {user, host, ...(agent ? {agent} : {})}};
}
export const failureCode = (error: unknown) => error instanceof CliError ? error.code : 'E_FAILED';

// The image of the App a record names, as the server now has it.
export function imageOf(c: Config, resource: string): string | undefined {
  const name = /^(?:App|Service)\/(.+)$/.exec(resource)?.[1];
  if (!name) return undefined;
  const spec = (c.extensionApps[name]?.spec ?? c.extensions.services[name]) as {image?: unknown} | undefined;
  const image = c.apps.find(a => a.name === name)?.image ?? spec?.image;
  return typeof image === 'string' ? image : undefined;
}

type Store = {fetchSnapshot: typeof fetchSnapshot; commitSnapshot: typeof commitSnapshot};
// Records alone, saved under a lock the caller holds. Throws when it cannot.
export async function appendRecords(c: Config, token: string, records: HistoryEntryFile[] | HistoryRecord, scoped = false,
  store: Store = {fetchSnapshot, commitSnapshot}, fetched?: Snapshot): Promise<void> {
  const current = fetched ?? await store.fetchSnapshot(c);
  const state = Array.isArray(records) ? withRecords(current.state, records) : withRecord(current.state, records);
  await store.commitSnapshot(c, current, {...current, state}, token, scoped);
}
export const notRecorded = 'warning: this command is not in the server history';

// A record alone, for a change that ends without a save of its own. What the
// command reports stands, so a record that cannot be written is only a warning.
export async function appendHistory(c: Config, token: string, record: HistoryRecord, scoped = false,
  store: Store = {fetchSnapshot, commitSnapshot}): Promise<void> {
  try { await appendRecords(c, token, record, scoped, store); }
  catch { console.warn(notRecorded); }
}
