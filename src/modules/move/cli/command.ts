import { isIPv4 } from 'node:net';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { CommandResult } from '../../../shared/cli/result';
import { connectionOptions } from '../../../shared/cli/control-options';
import { CliError } from '../../../shared/domain/errors';
import { connectionLost } from '../../../shared/infrastructure/process';
import { parseData } from '../../../shared/infrastructure/serialization';
import { configSchema,type Config } from '../../config/application/config';
import { connection } from '../../control/infrastructure/connection';
import { findConnection } from '../../control/infrastructure/files';
import { sshSchema } from '../../server/domain/schema';
import { finishMove } from '../application/finish';
import { rollbackMove } from '../application/rollback';
import { moveServer } from '../application/run';
import { moveStatus } from '../application/status';
import type { MoveJournal } from '../domain/journal';

const synopsis = '2srv server move --to FILE [--copy-only] [--leave-behind ITEM,…] [--endpoint IP] [--apply] | move status | move rollback [--discard-since TIME] [--apply] | move finish [--discard ITEM,…] [--apply]';
const usage = (message: string) => new CliError('E_USAGE', message, {exit: 2, hint: synopsis});

const connectionFlags = ['--ssh', '--port', '--identity', '--connection'];
const allowed: Record<string, {values: string[]; switches: string[]}> = {
  move: {values: ['--to', '--leave-behind', '--endpoint'], switches: ['--apply', '--copy-only']},
  status: {values: [], switches: []},
  rollback: {values: ['--discard-since'], switches: ['--apply']},
  finish: {values: ['--discard'], switches: ['--apply']},
};

function parse(args: string[]) {
  const sub = args[0] && args[0] !== 'move' && Object.hasOwn(allowed, args[0]) ? args[0] : 'move';
  const {values, switches} = allowed[sub]!;
  const found: Record<string, string> = {};
  for (let i = sub === 'move' ? 0 : 1; i < args.length; i++) {
    const flag = args[i]!;
    if (Object.hasOwn(found, flag)) throw usage(`${flag} is given twice`);
    if (switches.includes(flag)) found[flag] = 'true';
    else if (values.includes(flag) || connectionFlags.includes(flag)) {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw usage(`${flag} needs a value`);
      found[flag] = value;
    } else throw usage(flag.startsWith('--') ? `unknown option ${flag}` : 'unexpected argument');
  }
  return {sub, found};
}

// A key path is stored with the connection, so it must not depend on the folder.
function absoluteKey(ssh: Config['ssh']): Config['ssh'] {
  return ssh.kind === 'ssh' && ssh.identityFile && !ssh.identityFile.startsWith('~') ? {...ssh, identityFile: resolve(ssh.identityFile)} : ssh;
}

async function connected(found: Record<string, string>): Promise<Config['ssh']> {
  const given = Object.fromEntries(connectionFlags.filter(f => found[f]).map(f => [f, found[f]!]));
  if (!given['--ssh'] && !given['--connection']) {
    const saved = await findConnection();
    if (!saved) throw new CliError('E_NOT_CONNECTED', 'No VM connection', {exit: 4, hint: 'Run 2srv connect, or pass --ssh user@host or --connection FILE'});
    given['--connection'] = saved;
  }
  try { return absoluteKey(await connection(connectionOptions(Object.entries(given).flat()).opts)); }
  catch { throw usage('the SSH connection is not valid; use --ssh user@host or --connection FILE'); }
}

// Only where the server will run is read; the server keeps its name and settings.
const targetSchema = z.object({
  ssh: sshSchema, originIp: configSchema.shape.originIp, vm: configSchema.shape.vm, disks: configSchema.shape.disks,
});
async function target(file: string): Promise<MoveJournal['to']> {
  let parsed: ReturnType<typeof targetSchema.safeParse>;
  try { parsed = targetSchema.safeParse(parseData(await Bun.file(file).text())); }
  catch { throw new CliError('E_INVALID_FILE', `cannot read ${file}`, {exit: 2}); }
  // Field names only: a manifest value is never echoed.
  if (!parsed.success) throw new CliError('E_INVALID_FILE', `${file} is not a server manifest: check ${[...new Set(parsed.error.issues.map(i => i.path.join('.') || 'the document'))].join(', ')}`, {exit: 2});
  const {ssh, originIp, vm, disks} = parsed.data;
  return {ssh: absoluteKey(ssh), disks, ...(originIp ? {originIp} : {}), ...(vm ? {vm} : {})};
}

export async function moveCommand(args: string[]): Promise<CommandResult> {
  const {sub, found} = parse(args);
  const apply = !!found['--apply'];
  if (sub === 'move' && !found['--to']) throw usage('server move needs --to FILE');
  const endpoint = found['--endpoint'];
  if (endpoint && !isIPv4(endpoint)) throw usage('--endpoint is an IPv4 address');
  const since = found['--discard-since'];
  if (since && Number.isNaN(Date.parse(since))) throw usage('--discard-since is the time server move printed');
  const items = (flag: string) => found[flag]?.split(',').map(i => i.trim()).filter(Boolean);
  // Exact names: a file name may hold a comma, so only a known prefix starts the next item.
  const discard = found['--discard']?.split(/,(?=(?:volume|path|container):)/);
  if (discard?.some(i => !/^(volume|path|container):./.test(i))) throw usage('--discard takes the items move finish lists, such as volume:NAME or path:/DIR');
  try {
    if (sub === 'status') return await moveStatus(await connected(found));
    if (sub === 'rollback') return await rollbackMove(await connected(found), {apply, discardSince: since});
    if (sub === 'finish') return await finishMove(await connected(found), {apply, discard});
    const to = await target(found['--to']!);
    return await moveServer({ssh: await connected(found), target: to, file: found['--to']!, apply,
      copyOnly: !!found['--copy-only'], leaveBehind: items('--leave-behind'), endpoint});
  } catch (error) {
    if (!(error instanceof CliError) && connectionLost(error))
      throw new CliError('E_SSH_UNREACHABLE', (error as Error).message, {exit: 4, retryable: true});
    throw error;
  }
}
