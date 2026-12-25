import { z } from 'zod';
import { name } from '../../../shared/domain/schema';
import type { App } from './schema';

// Replicas per node; replaces `replicas`.
export const placementSchema = z.record(name, z.number().int().min(1).max(32)).refine(v => Object.keys(v).length > 0, 'placement needs at least one node');
export function placementOf(a: Pick<App, 'replicas' | 'placement'>): Record<string, number> {
  return a.placement ?? {master: a.replicas};
}
export const workerNodes = (a: Pick<App, 'replicas' | 'placement'>): string[] => Object.keys(a.placement ?? {}).filter(node => node !== 'master');
export const replicaTotal = (a: Pick<App, 'replicas' | 'placement'>): number => Object.values(placementOf(a)).reduce((sum, count) => sum + count, 0);
// The master records a placed App with `replicas` set to its own count, so
// monitoring and a master move count its containers unchanged. `onMaster` makes
// that form, `asSource` turns it back into what an App file says.
export const onMaster = (a: App): App => a.placement ? {...a, replicas: a.placement.master ?? 0} : a;
export const asSource = (a: App): App => a.placement ? {...a, replicas: 1} : a;
