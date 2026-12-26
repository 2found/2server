import { coded } from '../../../shared/domain/codes';
import { progress } from '../../../shared/cli/output';
import { networksProgram } from '../../../shared/infrastructure/app-networks';
import { remote } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import { bindingTargets } from '../../extensions/application/bindings';
import type { App } from '../domain/schema';
import { appNetwork } from '../infrastructure/isolation';

// What one generation of an isolated App connects to. A worker App has no route,
// so the edge does not join its network.
export function linkRecord(c: Config, a: App): string | undefined {
  if (!a.isolated) return undefined;
  const { containers, remote } = bindingTargets(c, a.bindings);
  return JSON.stringify({ app: a.name, server: c.name, network: appNetwork(c, a), edge: a.kind === 'service' ? c.edge.container : null,
    services: containers, allow: remote });
}
// Before any change: a server set up by an earlier release has no network program,
// and its start hook would not attach anything again.
export async function assertNetworkProgram(c: Config): Promise<void> {
  const found = (await remote(c, `if [ -f ${networksProgram} ] && grep -q app-networks /opt/2server/security/metadata-events.sh 2>/dev/null; then echo ready; fi
for f in /opt/2server/monitoring/runtime-metrics.sh /opt/2server/extensions/*/runtime-metrics.sh; do
  if [ -f "$f" ] && ! grep -q own_network "$f"; then echo old-monitoring; break; fi
done`)).split('\n');
  if (!found.includes('ready'))
    throw coded('E_FAILED', 'This server cannot isolate Apps yet; nothing was changed', { hint: 'Run 2srv server bootstrap --apply once, then deploy again' });
  if (found.includes('old-monitoring'))
    progress('Warning: deploy the monitoring App again, or it reports the isolated App as not ready');
}
