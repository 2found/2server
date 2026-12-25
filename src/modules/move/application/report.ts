import { relative } from 'node:path';
import type { CommandResult } from '../../../shared/cli/result';
import { quote } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import type { MoveJournal } from '../domain/journal';
import { addressOf,formatDuration,sshFlag } from '../domain/steps';
import { sameMachine } from '../../server/domain/schema';
import { savedConnection } from './open';

type Ssh = Config['ssh'];
// For a command to run on this machine, where the key path is known.
export const sshFlagHere = (ssh: Ssh) => sshFlag(ssh) + (ssh.kind === 'ssh' && ssh.identityFile ? ` --identity ${quote(ssh.identityFile)}` : '');
// The addresses as the DNS records had them; the SSH targets when none changed.
export function addresses(journal: MoveJournal, oldSsh: Ssh): {from: string; to: string} {
  const change = journal.dns?.changes[0];
  return {from: change?.from ?? addressOf({ssh: oldSsh}), to: change?.to ?? addressOf(journal.to)};
}
export const noMove = (command: string): CommandResult => ({command, data: {state: 'none'}, lines: ['No move in progress.']});

export async function doneResult(journal: MoveJournal, oldSsh: Ssh, newSsh: Ssh): Promise<CommandResult> {
  const {from, to} = addresses(journal, oldSsh);
  const connect = `2srv connect ${sshFlag(newSsh)}`, finish = `2srv server move finish ${sshFlagHere(oldSsh)} --apply`;
  const saved = await savedConnection();
  const updated = saved && sameMachine(saved.ssh, newSsh) ? relative(process.cwd(), saved.file) : undefined;
  const {downtimeSeconds, expectedSeconds} = journal.measured;
  return {command: 'server move', server: journal.server, data: {
    state: 'done', openedAt: journal.openedAt, downtimeSeconds: downtimeSeconds ?? null, expectedDowntimeSeconds: expectedSeconds ?? null,
    dns: journal.dns?.changes.map(c => ({host: c.host, from: c.from, to: c.to})) ?? [], next: [connect, finish],
  }, lines: [
    `Moved ${journal.server} to ${to}.`,
    ...(downtimeSeconds === undefined ? [] : [`Downtime: ${formatDuration(downtimeSeconds)}${expectedSeconds === undefined ? '' : ` (expected about ${formatDuration(expectedSeconds)})`}.`]),
    updated ? `This connection file was updated: ${updated}. Update CI and other machines:` : 'Update this and other machines:',
    `  ${connect}`,
    `The old VM at ${from} is locked but still holds data and secrets. When you no longer need a way back:`,
    `  ${finish}`,
  ]};
}
