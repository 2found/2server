import { connectionOptions,options } from '../../../shared/cli/control-options';
import type { CommandResult } from '../../../shared/cli/result';
import { coded } from '../../../shared/domain/codes';
import { markChanging,tracked } from '../../../shared/infrastructure/interrupt';
import { cleanServer } from '../application/cleanup';
import { connection } from '../infrastructure/connection';
import { findConnection } from '../infrastructure/files';

const size = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${Math.round(bytes / 1e6)} MB` : `${Math.ceil(bytes / 1e3)} kB`;

export async function cleanupCommand(args: string[]): Promise<CommandResult> {
  tracked();
  const {opts, rest} = connectionOptions(args);
  const apply = !!options(rest, ['--apply'])['--apply'];
  if (!Object.keys(opts).length) {
    const saved = await findConnection();
    if (!saved) throw coded('E_NOT_CONNECTED', 'No VM connection; use --ssh or --connection FILE');
    opts['--connection'] = saved;
  }
  const ssh = await connection(opts);
  if (apply) await markChanging();
  const {server, directories} = await cleanServer(ssh, apply);
  const entries = directories.reduce((sum, d) => sum + d.entries, 0), bytes = directories.reduce((sum, d) => sum + d.bytes, 0);
  const warnings = directories.flatMap(d => d.problems.map(problem => `${d.dir}: ${problem}`));
  const rows = directories.filter(d => d.entries).map(d => [String(d.entries), size(d.bytes), d.dir]);
  const width = (i: number) => Math.max(...rows.map(row => row[i]!.length));
  const total = `${entries} old revision${entries === 1 ? '' : 's'} and releases (${size(bytes)})`;
  return {command: 'server cleanup', server, data: {applied: apply, entries, bytes, directories}, warnings, lines: [
    ...rows.map(row => `${row[0]!.padStart(width(0))}  ${row[1]!.padStart(width(1))}  ${row[2]}`),
    ...warnings.map(w => `warning: ${w}`),
    ...(!entries ? [warnings.length ? 'Nothing to remove elsewhere.' : `${server} has no old revisions or releases to remove.`]
      : apply ? [`Removed ${total} from ${server}.`]
      : [`These are ${total} that nothing on ${server} uses. What runs now, what a rollback needs and the newest copies stay.`,
        'Deleted files cannot be restored. Pass --apply to remove them.']),
  ]};
}
