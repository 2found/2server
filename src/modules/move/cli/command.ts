import { isIPv4 } from 'node:net';
import type { CommandResult } from '../../../shared/cli/result';
import { CliError } from '../../../shared/domain/errors';
import { guard } from '../../../shared/infrastructure/interrupt';
import { connectionLost } from '../../../shared/infrastructure/process';
import { connectedSsh,connectionFlags,hostFile } from '../../cluster/cli/connection';
import { finishMove } from '../application/finish';
import { rollbackMove } from '../application/rollback';
import { moveServer } from '../application/run';
import { moveStatus } from '../application/status';
import type { MoveJournal } from '../domain/journal';

const synopsis = '2srv server move --to FILE [--copy-only] [--leave-behind ITEM,…] [--endpoint IP] [--apply] | move status | move rollback [--discard-since TIME] [--apply] | move finish [--discard ITEM,…] [--apply]';
const usage = (message: string) => new CliError('E_USAGE', message, {exit: 2, hint: synopsis});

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

async function target(file: string): Promise<MoveJournal['to']> {
  const {ssh, originIp, vm, disks} = await hostFile(file);
  return {ssh, disks, ...(originIp ? {originIp} : {}), ...(vm ? {vm} : {})};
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
  // A move's lock is part of its journal: an interrupted run keeps it on purpose.
  const drop = apply ? guard({next: () => '2srv server move status, then run the same server move command again to continue; server unlock does not release a move'}) : () => {};
  try {
    if (sub === 'status') return await moveStatus(await connectedSsh(found, usage));
    if (sub === 'rollback') return await rollbackMove(await connectedSsh(found, usage), {apply, discardSince: since});
    if (sub === 'finish') return await finishMove(await connectedSsh(found, usage), {apply, discard});
    const to = await target(found['--to']!);
    return await moveServer({ssh: await connectedSsh(found, usage), target: to, file: found['--to']!, apply,
      copyOnly: !!found['--copy-only'], leaveBehind: items('--leave-behind'), endpoint});
  } catch (error) {
    if (!(error instanceof CliError) && connectionLost(error))
      throw new CliError('E_SSH_UNREACHABLE', (error as Error).message, {exit: 4, retryable: true});
    throw error;
  }
}
