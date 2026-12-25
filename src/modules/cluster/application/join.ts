// Turns a host into a linked worker. `node add` and `node replace` share it.
import { isIPv4 } from 'node:net';
import { CliError } from '../../../shared/domain/errors';
import { connectionLost } from '../../../shared/infrastructure/process';
import { configSchema,type Config } from '../../config/application/config';
import { sameMachine,supportedSystems } from '../../server/domain/schema';
import { defaultNetwork,masterAddress,nextAddress } from '../domain/placement';
import { nodeSchema,type Cluster,type ClusterNode } from '../domain/schema';
import { copyLoginsScript,factsScript,readLoginsScript,startAppsScript,writeNodeScript } from '../infrastructure/host';
import type { LinkPeer } from '../infrastructure/link';
import type { Master } from './master';
import { nodeGuard,onHost } from './access';
import { clusterOperations as ops } from './operations';
import { isTransportError } from '../../../shared/infrastructure/causes';

export interface NodeHost { ssh: Config['ssh']; originIp?: string }
export type NewNode = Omit<ClusterNode, 'publicKey'>;
export interface JoinPlan { node: NewNode; osName: string; registries: string[]; network: {cidr: string; port: number} }

export const network = (c: Config) => c.cluster ? {cidr: c.cluster.cidr, port: c.cluster.port} : defaultNetwork;
export const peer = (node: {publicKey: string; address: string; endpoint: string}, port: number): LinkPeer =>
  ({publicKey: node.publicKey, address: node.address, endpoint: node.endpoint, port});

const inUse = (message: string, hint?: string) => new CliError('E_NODE_IN_USE', message, {exit: 3, ...(hint ? {hint} : {})});

async function facts(host: Config, name: string): Promise<Record<string, string>> {
  let out: string;
  try { out = await ops.remote(host, factsScript); }
  catch (error) {
    // ssh's own cause (key, host key, address) says more than this sentence.
    const lost = connectionLost(error), real = isTransportError(error) ? (error as CliError).message : undefined;
    throw new CliError('E_NODE_UNREACHABLE', lost ? `${name}: no SSH connection${real ? `; ${real}` : ''}` : `${name}: cannot run commands; the SSH user needs passwordless sudo`,
      {exit: 4, retryable: true, ...(lost ? {hint: 'On a new VM, first connect once with ssh and check its host key. Also check the address, port, user and key in the file.'} : {})});
  }
  return Object.fromEntries(out.trim().split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}

// What setup leaves running on a host, said before it does.
export const baselineService = '  One of its services keeps running: 2server-metadata-events, which keeps containers off the cloud metadata API';

// Everything is checked before any change. `address` is kept when the node already has one.
export async function planJoin(m: Master, name: string, target: NodeHost, endpoint: string | undefined, address?: string): Promise<JoinPlan> {
  const c = m.host;
  if (!nodeSchema.shape.name.safeParse(name).success) throw new CliError('E_USAGE', `${name} is not a node name (lowercase letters, digits and dashes; not master)`, {exit: 2});
  if (sameMachine(target.ssh, c.ssh)) throw inUse(`That SSH target is the master of ${c.name}`);
  const taken = c.cluster?.nodes.find(n => n.name !== name && sameMachine(n.ssh, target.ssh));
  if (taken) throw inUse(`That SSH target is already node ${taken.name}`);
  await ops.resolveOrigin(c);
  const host = onHost(c, target.ssh);
  const found = await facts(host, name);
  if (!supportedSystems.includes(found.os!)) throw new CliError('E_FAILED', `${name} runs ${found.osName}; supported are ${supportedSystems.join(', ')}`);
  if (found.owner || found.control) throw inUse(`That host already is a 2server server${found.owner ? ` (${found.owner})` : ''}`);
  if (found.node) {
    let identity: {cluster?: string; node?: string} = {};
    try { identity = JSON.parse(found.node); } catch { /* reported below */ }
    if (identity.cluster !== c.name || identity.node !== name) throw inUse(`That host is already a node (${identity.node ?? 'unknown'} of ${identity.cluster ?? 'unknown'})`);
  }
  const probe = {...c, ssh: target.ssh, originIp: endpoint ?? target.originIp} as Config;
  await ops.resolveOrigin(probe);
  if (!probe.originIp || !isIPv4(probe.originIp)) throw new CliError('E_USAGE', `No IPv4 address for ${name}; pass --endpoint`, {exit: 2});
  const net = network(c);
  const next = address ?? nextAddress(net.cidr, c.cluster);
  if (!next) throw new CliError('E_FAILED', 'The cluster network has no free address');
  // The commit comes after the host is set up, so what would refuse it is asked now.
  const node = {name, ssh: target.ssh, address: next, endpoint: probe.originIp};
  const key = `${'A'.repeat(43)}=`;
  const others = (c.cluster?.nodes ?? []).filter(n => n.name !== name);
  const problems = (config: unknown) => configSchema.safeParse(config).error?.issues.map(i => i.message) ?? [];
  const now = new Set(problems(c));
  const refused = problems({...c, cluster: {...net, endpoint: c.originIp, publicKey: c.cluster?.publicKey ?? key,
    nodes: [...others, {...node, publicKey: key}]}}).find(message => !now.has(message));
  if (refused) throw new CliError('E_FAILED', `The server configuration would be refused: ${refused}`,
    {hint: 'Fix the App file that causes it, deploy it, then run the same command again'});
  const logins = JSON.parse(await ops.remote(c, readLoginsScript)) as {auths: Record<string, unknown>};
  return {node, osName: found.osName!,
    registries: Object.keys(logins.auths).sort(), network: net};
}

// Failure here leaves an unused host: the snapshot is committed by the caller, later.
export async function joinHost(m: Master, plan: JoinPlan, others: ClusterNode[]): Promise<{node: ClusterNode; cluster: Omit<Cluster, 'nodes'>; seconds: number}> {
  const c = m.host, {node} = plan, {cidr, port} = plan.network;
  const host = onHost(c, node.ssh), guard = nodeGuard(c, {...node, publicKey: ''});
  await ops.setupHost(host, {guard: `if [ -e /opt/2server/edge/owner ] || [ -e /opt/2server/control/current ]; then echo 'This host is a 2server server' >&2; exit 1; fi`});
  await ops.remote(host, writeNodeScript({cluster: c.name, node: node.name, address: node.address}));
  const logins = (await ops.remote(c, readLoginsScript)).trim();
  await ops.remote(host, copyLoginsScript(logins, guard));
  const worker = await ops.ensureLinkHost(host, {address: node.address, port, cidr});
  const master = await ops.ensureLinkHost(c, {address: masterAddress(cidr), port, cidr});
  const linked = {...node, publicKey: worker.publicKey};
  await ops.setLinkPeers(c, [...others, linked].map(n => peer(n, port)));
  await ops.setLinkPeers(host, [peer({publicKey: master.publicKey, address: masterAddress(cidr), endpoint: c.originIp!}, port)]);
  const began = performance.now();
  try { await ops.waitForHandshake(c, node.address); }
  catch (error) {
    if (!(error instanceof CliError && error.code === 'E_LINK_DOWN')) throw error;
    throw new CliError(error.code, error.message, {...error.options,
      hint: `${error.options.hint}\n${node.name} is not part of ${c.name} yet. Run the same command again after the change.`});
  }
  // Containers a move stopped here while this node was away.
  await ops.remote(host, startAppsScript(guard));
  return {node: linked, cluster: {cidr, port, endpoint: c.originIp!, publicKey: master.publicKey}, seconds: Math.round((performance.now() - began) / 1000)};
}
