import { z } from 'zod';
import { name } from '../../../shared/domain/schema';
import type { App } from './schema';

// Replicas per node; replaces `replicas`.
export const placementSchema = z.record(name, z.number().int().min(1).max(32)).refine(v => Object.keys(v).length > 0, 'placement needs at least one node');
export function placementOf(a: Pick<App, 'replicas' | 'placement'>): Record<string, number> {
  return a.placement ?? {master: a.replicas};
}
