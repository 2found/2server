// The master connection and a second host's file, for `node` and `server move`.
import { resolve } from 'node:path';
import { z } from 'zod';
import { connectionOptions } from '../../../shared/cli/control-options';
import { CliError } from '../../../shared/domain/errors';
import { parseData } from '../../../shared/infrastructure/serialization';
import { configSchema,type Config } from '../../config/application/config';
import { connection } from '../../control/infrastructure/connection';
import { findConnection } from '../../control/infrastructure/files';
import { sshSchema } from '../../server/domain/schema';

export const connectionFlags = ['--ssh', '--port', '--identity', '--connection'];

// A key path is stored with the connection, so it must not depend on the folder.
export function absoluteKey(ssh: Config['ssh']): Config['ssh'] {
  return ssh.kind === 'ssh' && ssh.identityFile && !ssh.identityFile.startsWith('~') ? {...ssh, identityFile: resolve(ssh.identityFile)} : ssh;
}

export async function connectedSsh(found: Record<string, string>, usage: (message: string) => CliError): Promise<Config['ssh']> {
  const given = Object.fromEntries(connectionFlags.filter(f => found[f]).map(f => [f, found[f]!]));
  if (!given['--ssh'] && !given['--connection']) {
    const saved = await findConnection();
    if (!saved) throw new CliError('E_NOT_CONNECTED', 'No VM connection', {exit: 4, hint: 'Run 2srv connect, or pass --ssh user@host or --connection FILE'});
    given['--connection'] = saved;
  }
  try { return absoluteKey(await connection(connectionOptions(Object.entries(given).flat()).opts)); }
  catch { throw usage('the SSH connection is not valid; use --ssh user@host or --connection FILE'); }
}

// Only where a server or node will run is read; the server keeps its name and settings.
const hostSchema = z.object({
  ssh: sshSchema, originIp: configSchema.shape.originIp, vm: configSchema.shape.vm, disks: configSchema.shape.disks,
});
export async function hostFile(file: string): Promise<z.infer<typeof hostSchema>> {
  let parsed: ReturnType<typeof hostSchema.safeParse>;
  try { parsed = hostSchema.safeParse(parseData(await Bun.file(file).text())); }
  catch { throw new CliError('E_INVALID_FILE', `cannot read ${file}`, {exit: 2}); }
  // Field names only: a manifest value is never echoed.
  if (!parsed.success) throw new CliError('E_INVALID_FILE', `${file} is not a server manifest: check ${[...new Set(parsed.error.issues.map(i => i.path.join('.') || 'the document'))].join(', ')}`, {exit: 2});
  return {...parsed.data, ssh: absoluteKey(parsed.data.ssh)};
}
