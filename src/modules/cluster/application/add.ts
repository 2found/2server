import type { CommandResult } from '../../../shared/cli/result';
import { progress } from '../../../shared/cli/output';
import { CliError } from '../../../shared/domain/errors';
import type { Config } from '../../config/application/config';
import { sameMachine } from '../../server/domain/schema';
import { masterAddress } from '../domain/placement';
import { unsavedKey } from './access';
import { baselineService,joinHost,planJoin,type JoinPlan,type NodeHost } from './join';
import { changeCluster,commitCluster,openMaster,started,type Master } from './master';

export interface AddOptions { ssh: Config['ssh']; name: string; target: NodeHost; endpoint?: string; apply: boolean }

// A second `add` of the same node at the same target repairs its link.
async function plan(m: Master, o: AddOptions): Promise<{join: JoinPlan; existing: boolean}> {
  const found = m.host.cluster?.nodes.find(n => n.name === o.name);
  if (found && !sameMachine(found.ssh, o.target.ssh))
    throw new CliError('E_NODE_IN_USE', `${o.name} is already a node at another SSH target`, {exit: 3, hint: `To move it to new hardware: 2srv node replace ${o.name} --to FILE --apply`});
  return {join: await planJoin(m, o.name, o.target, o.endpoint ?? found?.endpoint, found?.address), existing: !!found};
}

const data = ({join}: {join: JoinPlan}) => ({
  node: {name: join.node.name, address: join.node.address, endpoint: join.node.endpoint}, registries: join.registries,
});

export async function addNode(o: AddOptions): Promise<CommandResult> {
  const base = {command: 'node add'};
  if (!o.apply) {
    const m = await openMaster(o.ssh), planned = await plan(m, o), {join} = planned;
    const first = !m.host.cluster;
    return {...base, server: m.host.name, data: {...data(planned), applied: false}, lines: [
      `${planned.existing ? 'Relink' : 'Add'} ${o.name} (${join.node.endpoint}, ${join.osName}) to ${m.host.name}`,
      `  Installs Docker, wireguard-tools and the 2server host baseline on ${o.name}`,
      baselineService,
      `  Opens an encrypted link: master ${masterAddress(join.network.cidr)}, ${o.name} ${join.node.address} (UDP ${join.network.port}, outbound only)`,
      join.registries.length ? `  Copies registry logins for: ${join.registries.join(', ')}` : '  Copies no registry logins: the master has none stored',
      first ? '  First worker: also installs wireguard-tools on the master. Running Apps are not restarted.' : '  Running Apps are not restarted.',
      ...(planned.existing && o.target.originIp && o.target.originIp !== join.node.endpoint
        ? [`  Keeps the endpoint ${join.node.endpoint}; pass --endpoint ${o.target.originIp} to use the file's address`] : []),
      ...unsavedKey(m.host, o.name, o.target.ssh),
      'Nothing changed. Pass --apply to run it.',
    ]};
  }
  return changeCluster(o.ssh, 'node add', o.name, async m => {
    const planned = await plan(m, o);
    const others = (m.host.cluster?.nodes ?? []).filter(n => n.name !== o.name);
    started(m);
    const joined = await joinHost(m, planned.join, others);
    progress(`host     ${o.name} ready`);
    progress(`link     handshake with the master after ${joined.seconds}s`);
    await commitCluster(m, {...joined.cluster, nodes: [...others, joined.node]});
    const next = [`spec:\n  placement: {master: 1, ${o.name}: 1}`];
    return {...base, server: m.host.name, data: {...data(planned), applied: true, next}, lines: planned.existing
      ? [`Linked ${o.name} again.`]
      : [`Added ${o.name}. No App runs there yet. In an App file:`, '  spec:', `    placement: {master: 1, ${o.name}: 1}`]};
  });
}
