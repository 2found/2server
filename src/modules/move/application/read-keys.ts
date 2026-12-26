// Read-only keys follow the server: checked before anything stops, installed on
// the new VM once its state is in place, and removed when a move is given up.
import { connectionLost,CommandError,quote } from '../../../shared/infrastructure/process';
import type { MovedKey } from '../../access/application/manage';
import type { MoveBlocker } from '../../extensions/domain/move';
import type { MoveJournal } from '../domain/journal';
import { messageOf,save,warn,type MoveRun } from './context';
import { moveOperations as ops } from './operations';

const blocker = (name: string, reason: string, fix: string): MoveBlocker => ({code: 'read-key', subject: `access:${name}`, reason, fix});

export async function keyInstallBlockers(m: MoveRun): Promise<MoveBlocker[]> {
  const keys = await ops.exportReadKeys(m.from);
  if (!keys.length) return [];
  const fix = (name: string) => `Change the new VM, or remove the key: 2srv server access remove ${name} --apply`;
  try {
    return (await ops.checkReadKeys(m.to, keys)).map(k => blocker(k.name, `${k.reason} on the new VM`, fix(k.name)));
  } catch (error) {
    if (error instanceof CommandError) throw error;
    return [blocker('keys', messageOf(error), 'Change the SSH configuration of the new VM, or remove the read keys: 2srv server access remove NAME --apply')];
  }
}

// Under the move's lock on the new VM, and again after a kill until `open` is
// recorded. A VM that refuses does not stop a server that already serves: the
// journal keeps what is needed to add the key by hand.
export async function moveReadKeys(m: MoveRun): Promise<void> {
  let keys: MovedKey[] = [];
  let refused: {name: string; reason: string}[];
  try {
    keys = await ops.exportReadKeys(m.from);
    if (!keys.length) return;
    refused = await ops.installReadKeys(m.to, m.journal.server, keys);
  } catch (error) {
    if (connectionLost(error)) throw error;
    if (!keys.length) { warn(m, `the read-only keys could not be read from the old VM, so none moved: ${messageOf(error)}`); return; }
    refused = keys.map(k => ({name: k.name, reason: messageOf(error)}));
  }
  const failed = refused.map(f => ({...f, key: keys.find(k => k.name === f.name)!.key}));
  for (const k of failed) warn(m, `read key ${k.name} was not installed on the new VM: ${k.reason}`);
  m.journal.readKeys = {installed: keys.map(k => k.name).filter(name => !failed.some(f => f.name === name)), failed};
  await save(m);
}

// A rollback brings the old VM back with the keys it had. One revoked on the new VM
// since must not work again, so it is noted before the new VM's keys go.
export async function noteRevoked(m: MoveRun): Promise<void> {
  const moved = m.journal.readKeys;
  if (!moved?.installed.length || moved.revoked) return;
  let before: MovedKey[], now: MovedKey[];
  try { [before, now] = await Promise.all([ops.exportReadKeys(m.from), ops.exportReadKeys(m.to)]); }
  catch (error) { if (connectionLost(error)) throw error; return; }
  moved.revoked = moved.installed.filter(name => !now.some(k => k.name === name && k.key === before.find(b => b.name === name)?.key));
  await save(m);
  const added = now.filter(k => !before.some(b => b.name === k.name && b.key === k.key)).map(k => k.name);
  if (added.length) warn(m, `read keys added on the new VM are gone (${added.join(', ')}); add them again with 2srv server access add`);
}
export async function dropRevoked(m: MoveRun): Promise<void> {
  const moved = m.journal.readKeys;
  if (!moved?.installed.length) return;
  // The old VM must come back even when its keys cannot be changed.
  if (!moved.revoked) {
    warn(m, `the new VM could not say which read keys were revoked there, so these work again: ${moved.installed.join(', ')}; remove what you revoked with 2srv server access remove NAME --apply`);
    return;
  }
  if (!moved.revoked.length) return;
  try {
    await ops.forgetReadKeys(m.from, moved.revoked);
    warn(m, `read keys revoked on the new VM stay revoked: ${moved.revoked.join(', ')}`);
  } catch (error) {
    if (connectionLost(error)) throw error;
    warn(m, `read keys revoked on the new VM work again (${moved.revoked.join(', ')}): ${messageOf(error)}; remove each with 2srv server access remove NAME --apply`);
  }
}

// The end of a finished move: who must get what. `flags` reaches the new VM.
export function readKeyLines(journal: MoveJournal, flags: string): string[] {
  const {installed = [], failed = []} = journal.readKeys ?? {};
  return [
    ...(installed.length ? [`Read keys ${installed.join(', ')} work on the new VM. Its host key differs, so each holder needs a new connection file and known_hosts line:`,
      ...installed.map(name => `  2srv server access show ${name} ${flags}`)] : []),
    ...failed.flatMap(k => [`Read key ${k.name} did not move. Fix the cause above, then:`,
      `  echo ${quote(k.key)} > ${k.name}.pub && 2srv server access add ${k.name} --public-key ${k.name}.pub ${flags} --apply`]),
  ];
}
