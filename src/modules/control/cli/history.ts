// `2srv history`: who changed what on the server. Read-only.
import { connectionOptions,options } from '../../../shared/cli/control-options';
import type { CommandResult } from '../../../shared/cli/result';
import { coded,usageError } from '../../../shared/domain/codes';
import type { Config } from '../../config/application/config';
import { fetchSnapshot } from '../application/snapshot';
import { historyEntries,type HistoryEntry } from '../domain/history';
import { connection } from '../infrastructure/connection';
import { findConnection } from '../infrastructure/files';

const who = ({by}: HistoryEntry) => by ? `${by.user}@${by.host}${by.agent ? ` (${by.agent})` : ''}` : '-';

export function historyOptions(args: string[]) {
  const {opts, rest} = connectionOptions(args);
  const o = options(rest.slice(1), ['--app', '--limit']);
  const app = o['--app'];
  if (app !== undefined && !/^[a-z][a-z0-9-]{0,47}$/.test(app)) throw usageError('Invalid app name');
  const limit = o['--limit'] ?? '50';
  if (!/^\d{1,2}$/.test(limit) || +limit < 1 || +limit > 50) throw usageError('--limit must be 1..50');
  return {opts, app, limit: +limit};
}

export function historyResult(server: string, entries: HistoryEntry[], app: string | undefined, limit: number): CommandResult {
  // A template App, a Service and an Extension are all addressed as an App.
  const records = entries
    .filter(e => !app || ['App', 'Service', 'Extension'].some(kind => e.resource === `${kind}/${app}`))
    .slice(0, limit);
  const rows = [['TIME', 'ACTION', 'RESOURCE', 'RESULT', 'WHO', 'IMAGE'], ...records.map(e =>
    [e.time ?? '-', e.action ?? '-', e.resource ?? '-', e.ok ? 'ok' : e.code ?? 'failed', who(e), e.image ?? '-'])];
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map(row => row[i]!.length)));
  return {command: 'history', server, data: {records},
    lines: records.length ? rows.map(row => row.map((cell, i) => cell.padEnd(widths[i]!)).join('  ').trimEnd()) : [`No history${app ? ` of ${app}` : ''} yet.`]};
}

export async function historyCommand(args: string[]): Promise<CommandResult> {
  const {opts, app, limit} = historyOptions(args);
  if (!Object.keys(opts).length) {
    const saved = await findConnection();
    if (!saved) throw coded('E_NOT_CONNECTED', 'No VM connection; run 2srv connect --ssh user@host, or pass --connection FILE');
    opts['--connection'] = saved;
  }
  const snapshot = await fetchSnapshot({ssh: await connection(opts)} as Config, {verifyOwner: true});
  return historyResult(snapshot.config.name, historyEntries(snapshot.state), app, limit);
}
