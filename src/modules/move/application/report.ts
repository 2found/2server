import { relative } from 'node:path';
import type { CommandResult } from '../../../shared/cli/result';
import { quote } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import type { MoveJournal } from '../domain/journal';
import { addressOf,formatDuration,sshFlag } from '../domain/steps';
import { sameMachine } from '../../server/domain/schema';
import { savedConnection } from './open';
import { readKeyLines } from './read-keys';

type Ssh = Config['ssh'];
// For a command to run on this machine, where the key path is known.
export const sshFlagHere = (ssh: Ssh) => sshFlag(ssh) + (ssh.kind === 'ssh' && ssh.identityFile ? ` --identity ${quote(ssh.identityFile)}` : '');
// The addresses as the DNS records had them; the SSH targets when none changed.
export function addresses(journal: MoveJournal, oldSsh: Ssh): {from: string; to: string} {
  const change = journal.dns?.changes[0];
  return {from: change?.from ?? addressOf({ssh: oldSsh}), to: change?.to ?? addressOf(journal.to)};
}
// Records on the old address that no Domain uses: the move leaves them, so say so again.
export function staleLines(journal: MoveJournal): string[] {
  const stale = journal.dns?.stale ?? [];
  return stale.length ? [`Still pointing at the old VM, change them yourself: ${stale.join(', ')}`] : [];
}
export const noMove = (command: string): CommandResult => ({command, data: {state: 'none'}, lines: ['No move in progress.']});

export async function doneResult(journal: MoveJournal, oldSsh: Ssh, newSsh: Ssh, oldOrigin?: string): Promise<CommandResult> {
  const {to} = addresses(journal, oldSsh);
  // Without a DNS change only the old config knows the address the preview showed.
  const from = journal.dns?.changes[0]?.from ?? oldOrigin ?? addresses(journal, oldSsh).from;
  const connect = `2srv connect ${sshFlag(newSsh)}`, finish = `2srv server move finish ${sshFlagHere(oldSsh)}`;
  const saved = await savedConnection();
  const updated = saved && sameMachine(saved.ssh, newSsh) ? relative(process.cwd(), saved.file) : undefined;
  const {downtimeSeconds, expectedSeconds} = journal.measured;
  return {command: 'server move', server: journal.server, data: {
    state: 'done', openedAt: journal.openedAt, downtimeSeconds: downtimeSeconds ?? null, expectedDowntimeSeconds: expectedSeconds ?? null,
    dns: journal.dns?.changes.map(c => ({host: c.host, from: c.from, to: c.to})) ?? [], next: [connect, finish],
    ...(journal.readKeys ? {readKeys: {moved: journal.readKeys.installed, failed: journal.readKeys.failed.map(k => k.name)}} : {}),
  }, lines: [
    `Moved ${journal.server} to ${to}.`,
    ...(downtimeSeconds === undefined ? [] : [`Downtime: ${formatDuration(downtimeSeconds)}${expectedSeconds === undefined ? '' : ` (expected at most ${formatDuration(expectedSeconds)})`}.`]),
    ...staleLines(journal),
    updated ? `This connection file was updated: ${updated}. Update CI and other machines:` : 'Update this and other machines:',
    `  ${connect}`,
    ...readKeyLines(journal, sshFlagHere(newSsh)),
    `The old VM at ${from} is locked but still holds data and secrets. When you no longer need a way back:`,
    `  ${finish}`,
  ]};
}
