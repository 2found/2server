// What `plan --json` reports: which fields differ, never their values.
import { isDeepStrictEqual } from 'node:util';
export interface Change { path: string; action: 'add' | 'change' | 'remove' }

const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export function changes(before: unknown, after: unknown, path: string): Change[] {
  if (isDeepStrictEqual(before, after)) return [];
  if (plain(after) && (plain(before) || before === undefined))
    return [...new Set([...Object.keys(before ?? {}), ...Object.keys(after)])]
      .flatMap(key => before === undefined
        // A new resource lists its fields, not everything under them.
        ? after[key] === undefined ? [] : [{path: path ? `${path}.${key}` : key, action: 'add' as const}]
        : changes((before as Record<string, unknown>)[key], after[key], path ? `${path}.${key}` : key));
  return [{path, action: before === undefined ? 'add' : after === undefined ? 'remove' : 'change'}];
}

type Domainish = {name: string; hosts: string[]};
export function domainActions(configured: Domainish[], wanted: Domainish[]): {host: string; action: 'add' | 'keep' | 'change'}[] {
  return wanted.flatMap(domain => {
    const old = configured.find(d => d.name === domain.name);
    const action = !old ? 'add' as const : changes(old, domain, '').length ? 'change' as const : 'keep' as const;
    return domain.hosts.map(host => ({host, action}));
  });
}
