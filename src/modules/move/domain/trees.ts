import type { MoveUnit } from '../../extensions/domain/move';
import type { Tree } from './host';

// What every move copies, whatever the units say.
export const sharedPaths = ['apps', 'edge', 'backups', 'metrics', 'webhooks', 'security/allowed.d']
  .map(d => `/opt/2server/${d}`);

const within = (path: string, parent: string) => path === parent || path.startsWith(`${parent}/`);

function collapse(paths: string[], volumes: string[]): Tree[] {
  const clean = [...new Set(paths.map(p => p.replace(/(?<=.)\/+$/, '')))];
  return [
    ...clean.filter(p => !clean.some(q => q !== p && within(p, q))).map(name => ({kind: 'path' as const, name})),
    ...[...new Set(volumes)].map(name => ({kind: 'volume' as const, name})),
  ];
}
// What belongs to the units alone, without nested paths.
export const unitTrees = (units: MoveUnit[]) => collapse(units.flatMap(u => u.paths), units.flatMap(u => u.volumes));
// The same plus the shared directories.
export const moveTrees = (units: MoveUnit[]) => collapse([...sharedPaths, ...units.flatMap(u => u.paths)], units.flatMap(u => u.volumes));

// Never copied, never deleted from: the system, Docker's own storage, and what
// each VM keeps for itself (control state, the runtime setup wrote, its keys).
const forbiddenTrees = ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr',
  '/var/lib/containerd', '/var/lib/docker', '/var/lock', '/var/run', '/opt/2server/control', '/opt/2server/runtime',
  '/opt/2server/node.json', '/opt/2server/edge/owner'];
const forbiddenExactly = ['/opt', '/opt/2server', '/var', '/var/lib', '/home'];

// Why a directory may not be copied over or emptied; undefined when it may.
export function unsafePath(path: string): string | undefined {
  // %, backslash and control characters would change meaning in the copy server's config.
  if (!path.startsWith('/') || /[\x00-\x1f\x7f%\\]/.test(path) || path !== path.trim()) return 'not a plain absolute path';
  const parts = path.slice(1).split('/');
  if (parts.some(p => p === '' || p === '.' || p === '..')) return 'not normalised';
  if (parts.length < 2) return 'less than two levels deep';
  if (forbiddenExactly.includes(path) || forbiddenTrees.some(f => within(path, f))
    || (within(path, '/opt/2server/security') && !within(path, '/opt/2server/security/allowed.d'))) return 'a protected directory';
  return undefined;
}

export const volumeName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/;
export const unsafeTree = (t: Tree): string | undefined =>
  t.kind === 'volume' ? (volumeName.test(t.name) ? undefined : 'not a volume name') : unsafePath(t.name);
