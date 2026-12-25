import type { Config } from '../../config/application/config';
import type { MoveUnit } from '../../extensions/domain/move';
import type { Tree } from './host';
import { moveSteps,type MoveJournal,type MoveStep } from './journal';

export const link = {cidr: '10.213.0.0/24', old: '10.213.0.1', new: '10.213.0.254', port: 51820};
export const retryAfterSeconds = 300;
export const supportedSystems = ['debian-12', 'debian-13', 'ubuntu-22.04', 'ubuntu-24.04'];
export const warmSteps: readonly MoveStep[] = ['prepare', 'copy', 'images'];
export const warmLimitBytes = 256e6;

export const nextStep = (journal: MoveJournal) => moveSteps.find(step => !journal.done[step]);

type Ssh = Config['ssh'];
export function stripIdentity(ssh: Ssh): Ssh {
  if (ssh.kind !== 'ssh') return ssh;
  const {identityFile: _, ...rest} = ssh;
  return rest;
}
// A journal holds no key path: reach that VM with the key that reached the other.
export function withIdentity(ssh: Ssh, other: Ssh): Ssh {
  return ssh.kind === 'ssh' && !ssh.identityFile && other.kind === 'ssh' && other.identityFile
    ? {...ssh, identityFile: other.identityFile} : ssh;
}
const canonical = (ssh: Ssh) => JSON.stringify(Object.entries(stripIdentity(ssh)).sort());
export const sameSsh = (a: Ssh, b: Ssh) => canonical(a) === canonical(b);
// Two targets that are one machine, whoever logs in.
export function sameMachine(a: Ssh, b: Ssh): boolean {
  if (a.kind === 'ssh') return b.kind === 'ssh' && a.host === b.host && a.port === b.port;
  return b.kind === 'gcp' && a.instance === b.instance && a.project === b.project && a.zone === b.zone;
}
export const addressOf = (c: {originIp?: string; ssh: Ssh}) => c.originIp ?? (c.ssh.kind === 'ssh' ? c.ssh.host : c.ssh.instance);
export function sshFlag(ssh: Ssh): string {
  if (ssh.kind !== 'ssh') return '--connection FILE';
  return `--ssh ${ssh.user}@${ssh.host}${ssh.port === 22 ? '' : ` --port ${ssh.port}`}`;
}

// The old configuration on the new VM: only where it runs changes.
export function movedConfig(old: Config, to: MoveJournal['to']): Config {
  const {originIp: _, vm: __, ...rest} = old;
  return {...rest, ssh: to.ssh, disks: to.disks, ...(to.originIp ? {originIp: to.originIp} : {}), ...(to.vm ? {vm: to.vm} : {})};
}

// What belongs to the units alone; `moveTrees` adds what every move copies.
export function unitTrees(units: MoveUnit[]): Tree[] {
  const paths = [...new Set(units.flatMap(u => u.paths).map(p => p.replace(/(?<=.)\/+$/, '')))];
  return [
    ...paths.filter(p => !paths.some(q => q !== p && p.startsWith(`${q}/`))).map(name => ({kind: 'path' as const, name})),
    ...[...new Set(units.flatMap(u => u.volumes))].map(name => ({kind: 'volume' as const, name})),
  ];
}
export const unitTimers = (units: MoveUnit[]) => [...new Set(units.flatMap(u => u.timers))];
export const beforeOpen = (units: MoveUnit[]) => units.filter(u => u.start === 'before-open');
export const afterOpen = (units: MoveUnit[]) => units.filter(u => u.start !== 'before-open');
// Inventory order is dependency order. Stopping is the exact reverse of starting.
export const startOrder = (units: MoveUnit[]) => [...beforeOpen(units), ...afterOpen(units)];
export function unitImages(units: MoveUnit[]): {ref: string; local: boolean}[] {
  const images = new Map<string, boolean>();
  for (const image of units.flatMap(u => u.images)) images.set(image.ref, image.local || !!images.get(image.ref));
  return [...images].map(([ref, local]) => ({ref, local}));
}

export interface Estimate { total: number; stop: number; copy: number }
// Unknown until a copy pass has run.
export function estimateDowntime(config: Config, units: MoveUnit[], measured: MoveJournal['measured']): Estimate | null {
  if (measured.lastPassBytes === undefined) return null;
  const stop = Math.max(0, ...units.map(u => u.kind === 'app'
    ? config.apps.find(a => a.name === u.name)?.stopTimeoutSeconds ?? 60 : 60));
  const copy = measured.bytesPerSecond ? Math.ceil(2 * measured.lastPassBytes / measured.bytesPerSecond) : 0;
  return {stop, copy, total: stop + copy + 60};
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes, unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return `${unit < 3 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, '0')}m`;
}
export const secondsBetween = (from: string, to: string) => Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
