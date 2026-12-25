import { dirname,resolve } from 'node:path';
import { readData } from "../../../shared/infrastructure/serialization";
import { sshSchema } from '../../server/domain/schema';
import { usageError } from '../../../shared/domain/codes';
export async function connection(opts: Record<string, string>) {
  if (!!opts['--ssh'] === !!opts['--connection']) throw usageError('Use --ssh user@host OR --connection connection.json');
  if (opts['--connection'] && (opts['--port'] || opts['--identity'])) throw usageError('Put port/identityFile in the connection object');
  const [user, host, extra] = (opts['--ssh'] ?? '').split('@');
  if (opts['--ssh'] && (!user || !host || extra)) throw usageError('Expected --ssh user@host');
  const value=sshSchema.parse(opts['--connection'] ? await readData(opts['--connection']!) : {
    kind: 'ssh', user, host, port: Number(opts['--port'] ?? 22), identityFile: opts['--identity'],
  });
  if(value.kind==='ssh'&&value.identityFile&&opts['--connection'])value.identityFile=resolve(dirname(resolve(opts['--connection'])),value.identityFile);
  return value;
}
