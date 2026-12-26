// `server access` with an operator connection: who may read this server.
import { z } from 'zod';
import { quote } from '../../../shared/infrastructure/process';
import { markChanging,settle,tracked } from '../../../shared/infrastructure/interrupt';
import { coded } from '../../../shared/domain/codes';
import type { Config } from '../../config/application/config';
import { appendHistory,failureCode,historyRecord } from '../../control/application/history';
import { recordLocked } from '../../control/application/history-aside';
import { keptLockHint } from '../../control/application/lock-conflict';
import { controlOperations } from '../../control/application/operations';
import { fetchSnapshot,withReservation } from '../../control/application/snapshot';
import { ownerGuard } from '../../server/application/harden';
import type { PublicKey } from '../domain/public-key';
import { installerSource,programFiles } from '../infrastructure/program';

export interface ReadKey { name: string; type: string; fingerprint: string; addedAt: string }
export type Change = {action: 'add'; name: string; key: PublicKey} | {action: 'remove'; name: string} | {action: 'refresh'};

async function install(c: Config, owner: string | undefined, arg: Record<string, unknown>): Promise<Record<string, any>> {
  const payload = Buffer.from(JSON.stringify(arg)).toString('base64');
  const output = await controlOperations.remote(c, `set -euo pipefail
${owner ? ownerGuard(owner) : ''}
python3 -I -B - <<'TWO_ACCESS'
import base64, json
ARG = json.loads(base64.b64decode(${quote(payload)}))
${await installerSource()}
TWO_ACCESS
`);
  let answer: Record<string, any>;
  try { answer = JSON.parse(output.trim().split('\n').at(-1) ?? ''); }
  catch { throw coded('E_FAILED', 'The VM returned no readable answer; check that python3 runs on it'); }
  if (!answer.ok) throw coded(answer.code === 'usage' || answer.code === 'not_found' ? 'E_USAGE' : 'E_FAILED', String(answer.message));
  return answer;
}

export async function listAccess(c: Config): Promise<{server: string; keys: ReadKey[]; installed: string | null; outdated: boolean; originIp?: string; hostKey?: string}> {
  const snapshot = await fetchSnapshot(c, {verifyOwner: true});
  const server = snapshot.config.name;
  const answer = await install(c, server, {action: 'list'});
  const keys = answer.keys as ReadKey[];
  return {server, keys, installed: answer.digest, originIp: snapshot.config.originIp,
    hostKey: typeof answer.hostKey === 'string' ? answer.hostKey : undefined,
    outdated: keys.length > 0 && answer.digest !== (await programFiles()).digest};
}

// Under the server lock, with one history record, like other changes.
export async function changeAccess(c: Config, server: string, change: Change): Promise<{hostKey?: string}> {
  tracked();
  const {program, doctor, digest} = await programFiles();
  const record = (error?: unknown) => historyRecord({action: `server access ${change.action}`,
    resource: 'name' in change ? `access/${change.name}` : 'server', ok: !error, ...(error ? {code: failureCode(error)} : {})});
  return withReservation(c, `server access ${change.action}`, () => keptLockHint(), async (token, held) => {
    await markChanging();
    return settle(async () => {
      let answer: Record<string, any>;
      try {
        answer = await install(c, server, {action: change.action, program, doctor, digest,
          ...('name' in change ? {name: change.name} : {}), ...(change.action === 'add' ? {key: change.key.line} : {})});
      } catch (error) {
        await appendHistory(c, token, record(error));
        held.saved();
        throw error;
      }
      await appendHistory(c, token, record());
      held.saved();
      return {hostKey: typeof answer.hostKey === 'string' ? answer.hostKey : undefined};
    });
  }, (token, code) => recordLocked(c, token, {...record(), ok: false, code}));
}

// A server move takes the keys to the new VM. These hold no lock of their own:
// the move holds the server's.
export interface MovedKey { name: string; key: string; addedAt: number }
export interface KeyRefusal { name: string; reason: string }
const movedKeys = z.array(z.object({name: z.string(), key: z.string(), addedAt: z.number()}));
const refusals = z.array(z.object({name: z.string(), reason: z.string()}));

// Without the owner check: the VM of a move is already locked.
export async function exportReadKeys(c: Config): Promise<MovedKey[]> {
  return movedKeys.parse((await install(c, undefined, {action: 'export'})).keys);
}
// Changes nothing. Throws when sshd would keep every read key out.
export async function checkReadKeys(c: Config, keys: MovedKey[]): Promise<KeyRefusal[]> {
  return refusals.parse((await install(c, undefined, {action: 'check', keys})).refused);
}
// Makes the VM's read keys exactly `keys`, with this release's program.
export async function installReadKeys(c: Config, owner: string, keys: MovedKey[]): Promise<KeyRefusal[]> {
  return refusals.parse((await install(c, owner, {action: 'sync', keys, ...await programFiles()})).refused);
}
// Revokes these keys and nothing else, also on a VM that a move has locked.
export async function forgetReadKeys(c: Config, names: string[]): Promise<void> {
  await install(c, undefined, {action: 'forget', names});
}
export async function removeReadKeys(c: Config): Promise<void> {
  await install(c, undefined, {action: 'clear'});
}
