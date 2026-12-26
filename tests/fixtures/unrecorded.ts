import { expect } from 'bun:test';

// A snapshot without its revision and history; `added` names the one record expected besides.
export function unrecorded(value: any, added?: string) {
  const {revision: _, appSecrets = {}, state, ...rest} = value;
  const entries = Object.entries(state as Record<string, string>);
  if (added) expect(entries.filter(([path, text]) => path.startsWith('deployments/') && JSON.parse(text).action === added)).toHaveLength(1);
  return {...rest, appSecrets, state: Object.fromEntries(entries.filter(([path]) => !path.startsWith('deployments/')))};
}
