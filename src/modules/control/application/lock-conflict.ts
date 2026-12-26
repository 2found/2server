// What the VM and this machine can say about a held reservation. Nothing here
// breaks a lock or ages it out: only the operator does that.
import { hostname,userInfo } from 'node:os';
import { z } from 'zod';
import { connectionArgs } from '../../../shared/cli/control-options';
import { CliError } from '../../../shared/domain/errors';

const blockerSchema = z.object({
  lockId: z.string().regex(/^[a-f0-9]{64}$/),
  resources: z.array(z.string().max(512).regex(/^[^\x00-\x1f\x7f]+$/)).max(128),
  createdAt: z.string().datetime({offset: true}),
});
const ownerText = z.string().max(256).regex(/^[^\x00-\x1f\x7f]*$/).optional().catch(undefined);
const ownerSchema = z.object({operation: ownerText, operator: ownerText, host: ownerText, pid: z.number().int().optional().catch(undefined)});
type Owner = z.infer<typeof ownerSchema>;
export type Holder = 'alive' | 'ended' | 'unknown';

// Ended only when this very user on this very machine ran it and its process is
// gone. A pid in use again reads as alive: that only makes the answer cautious.
export function holderOf(owner: Owner | null | undefined): Holder {
  const {pid, host, operator} = owner ?? {};
  if (!pid || pid < 1 || host !== hostname() || operator !== userInfo().username) return 'unknown';
  try { process.kill(pid, 0); return 'alive'; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'ended' : 'unknown'; }
}
// Older CLIs recorded their file commands under an internal name.
const publicOperation = (operation?: string) => operation === 'file-action' ? 'deploy -f' : operation;

const unlock = (lockId: string, at: string) => `2srv server unlock --lock-id ${lockId} --apply${at}`;
export function keptLockHint(at = connectionArgs()): string {
  return `Check what the server runs (2srv get app${at}), then 2srv server lock${at}, and after that ${unlock('ID', at)} with the ID it shows`;
}

// The row of `server lock`, with what this machine knows about its holder.
export function lockFacts<T extends {locked?: boolean; owner?: unknown}>(row: T) {
  if (!row.locked) return row;
  const owner = ownerSchema.safeParse(row.owner).data;
  return {...row, holder: holderOf(owner),
    ...(owner?.operation === 'file-action' ? {owner: {...row.owner as object, operation: publicOperation(owner.operation)}} : {})};
}

export function lockConflict(lock: unknown, resources: string[], waitedMs: number) {
  // Strip every unrecognized field; never log reservation tokens or snapshot values.
  const blocker = blockerSchema.safeParse(lock).data;
  const found = ownerSchema.safeParse((lock as {owner?: unknown} | undefined)?.owner).data;
  const owner = found && {...found, operation: publicOperation(found.operation)};
  const holder = holderOf(found), running = (lock as {running?: unknown} | undefined)?.running === true;
  const at = connectionArgs(), id = blocker?.lockId;
  const state = running ? 'a rollout is still running on the server'
    : {alive: 'that command is still running', ended: 'that command ended without releasing it', unknown: 'this machine cannot tell whether it still runs'}[holder];
  const hint = running ? `Wait for the rollout to finish, then run the command again. 2srv server lock${at} shows the holder`
    : !id ? `Run 2srv server lock${at}`
    : holder === 'ended' ? `Check what the server runs (2srv get app${at}), then ${unlock(id, at)}`
    : holder === 'alive' ? `Wait for it to finish, then run the command again`
    : `Wait for it to finish. Only when you know it stopped: check what the server runs, then ${unlock(id, at)}`;
  const held = [owner?.operation && `\`${owner.operation}\``, owner?.operator && owner.host && `by ${owner.operator}@${owner.host}`,
    blocker && `since ${blocker.createdAt}`].filter(Boolean).join(' ');
  return {
    blocker,
    error: new CliError('E_LOCKED', `VM control lock conflict for ${resources.join(', ')} after ${waitedMs}ms${held ? `; held ${held}` : ''}: ${state}${id ? `; blocking lockId=${id}` : ''}`,
      {exit: 3, retryable: holder !== 'ended' || running, hint, details: {...blocker, ...owner, holder, running}}),
  };
}
