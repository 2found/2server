// Read-only keys follow the server: checked before anything stops, installed on
// the new VM once its state is in place, and removed when a move is given up.
import { connectionLost,CommandError,quote } from '../../../shared/infrastructure/process';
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
  let keys: Awaited<ReturnType<typeof ops.exportReadKeys>> = [];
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
