import type { App } from '../../apps/domain/schema';
import type { Cluster } from './schema';

export const defaultNetwork = {cidr: '10.213.0.0/24', port: 51820};
export const masterAddress = (cidr: string) => cidr.replace(/0\/24$/, '1');
export const nodeRows = (c: Cluster) => [{name: 'master', address: masterAddress(c.cidr), endpoint: c.endpoint},
  ...c.nodes.map(({name, address, endpoint}) => ({name, address, endpoint}))];
// `.2`–`.250` are workers, `.254` is a move target. The lowest free one, so a rerun picks it again.
export function nextAddress(cidr: string, cluster?: Cluster): string | undefined {
  const used = new Set(cluster?.nodes.map(n => n.address));
  for (let host = 2; host <= 250; host++) {
    const address = cidr.replace(/0\/24$/, String(host));
    if (!used.has(address)) return address;
  }
  return undefined;
}

// Replicas of an image App per node. `placement` replaces `replicas`.
export const replicasByNode = (a: App): Record<string, number> =>
  (a as App & {placement?: Record<string, number>}).placement ?? {master: a.replicas};
