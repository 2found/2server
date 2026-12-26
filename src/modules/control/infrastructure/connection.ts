import { dirname,resolve } from 'node:path';
import { readData } from "../../../shared/infrastructure/serialization";
import { connectionSchema,sshSchema } from '../../server/domain/schema';
import { usageError } from '../../../shared/domain/codes';
export async function connection(opts: Record<string, string>) {
  if (!!opts['--ssh'] === !!opts['--connection']) throw usageError('Use --ssh user@host OR --connection connection.json');
  if (opts['--connection'] && (opts['--port'] || opts['--identity'])) throw usageError('Put port/identityFile in the connection object');
  const [user, host, extra] = (opts['--ssh'] ?? '').split('@');
  if (opts['--ssh'] && (!user || !host || extra)) throw usageError('Expected --ssh user@host');
  const typed = opts['--connection'] ? undefined : sshSchema.safeParse({
    kind: 'ssh', user, host, port: Number(opts['--port'] ?? 22), identityFile: opts['--identity'],
  });
  if (typed && !typed.success) throw usageError(`--${typed.error.issues[0]?.path[0] === 'port' ? 'port' : typed.error.issues[0]?.path[0] === 'identityFile' ? 'identity' : 'ssh'} is not valid`,
    'Use --ssh user@host [--port 22] [--identity KEY]');
  const value = typed?.data ?? connectionSchema.parse(await readData(opts['--connection']!));
  if(value.kind==='ssh'&&value.identityFile&&opts['--connection'])value.identityFile=resolve(dirname(resolve(opts['--connection'])),value.identityFile);
  return value;
}
