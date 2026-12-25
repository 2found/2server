// Stands in for apps/application/placed (worker-rollout) until the two are
// joined: point the import in operations.ts there and delete this file.
import { CliError } from '../../../shared/domain/errors';
import type { App } from '../../apps/domain/schema';
import type { Config } from '../../config/application/config';
import { replicasByNode } from '../domain/placement';
import type { ClusterNode } from '../domain/schema';

export function placedApps(c: Config, node: string): App[] {
  return c.apps.filter(a => replicasByNode(a)[node]);
}
// Refuses rather than skips: a node is never dropped with replicas left behind.
export async function relocateReplicas(_c: Config, a: App, from: ClusterNode, _to?: ClusterNode): Promise<void> {
  throw new CliError('E_FAILED', `${a.name}: this build cannot move replicas off ${from.name}`);
}
