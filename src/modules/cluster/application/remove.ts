// `node remove` and `node replace`: replicas leave first, then the host.
import type { CommandResult } from '../../../shared/cli/result';
import { progress } from '../../../shared/cli/output';
import { CliError } from '../../../shared/domain/errors';
import type { App } from '../../apps/domain/schema';
import type { Config } from '../../config/application/config';
import { sameMachine } from '../../server/domain/schema';
import { placementOf } from '../../apps/domain/placement';
import { nextAddress } from '../domain/placement';
import type { ClusterNode } from '../domain/schema';
import { cleanScript,forgetNodeScript,script } from '../infrastructure/host';
import { onHost,unsavedKey } from './access';
import { baselineService,joinHost,network,peer,planJoin,type NodeHost } from './join';
import { changeCluster,commitCluster,openMaster,started,type Master } from './master';
import { findNode,nodeGuard } from './access';
import { nodeStatuses } from './nodes';
import { clusterOperations as ops } from './operations';
import { enabledExtensions } from '../../extensions/application/registry';

// Placement may still name a node that was already removed; it runs nothing.
const placed = (c: Config, a: App) => Object.entries(placementOf(a))
  .filter(([name, count]) => count && (name === 'master' || c.cluster?.nodes.some(n => n.name === name)));
const total = (c: Config, a: App) => placed(c, a).reduce((sum, [, count]) => sum + count, 0);
const replicas = (count: number) => `${count} replica${count === 1 ? '' : 's'}`;
const names = (apps: App[]) => apps.map(a => a.name);

export interface RemoveOptions { ssh: Config['ssh']; name: string; allowOutage?: string[]; lost: boolean; apply: boolean }

// Which other nodes run a serving replica of each App now. Placement alone does
// not tell: a node can be dead, or hold no replica yet.
async function serving(c: Config, node: string, apps: App[]): Promise<Record<string, string[]>> {
  const others = apps.length ? (await nodeStatuses(c, node)).filter(n => !n.problem) : [];
  return Object.fromEntries(apps.map(a => [a.name, others.filter(n => n.apps.some(x => x.name === a.name && x.running)).map(n => n.name)]));
}
// An App with no running replica elsewhere stops serving, so its name has to be typed.
function assertOutage(c: Config, node: string, apps: App[], elsewhere: Record<string, string[]>, allowed: string[] | undefined, lost: boolean): void {
  const alone = apps.filter(a => !elsewhere[a.name]!.length), last = names(alone).sort();
  const given = [...new Set(allowed ?? [])].sort();
  if (last.join() === given.join()) return;
  const flags = `${lost ? ' --lost' : ''}`;
  if (!last.length) throw new CliError('E_USAGE', `--allow-outage is not needed: every App on ${node} has a running replica elsewhere`, {exit: 2});
  const idle = [...new Set(alone.flatMap(a => placed(c, a).map(([n]) => n)))].filter(n => n !== node);
  throw new CliError('E_LAST_REPLICA', `${last.join(', ')} ${last.length === 1 ? 'has' : 'have'} no running replica outside ${node}${idle.length ? `; ${idle.join(', ')} should run one but ${idle.length === 1 ? 'does' : 'do'} not` : ''}`, {exit: 3, details: {apps: last},
    hint: `Give ${last.length === 1 ? 'it' : 'them'} a replica elsewhere, or accept the outage: 2srv node remove ${node}${flags} --allow-outage ${last.join(',')} --apply`});
}

async function reach(c: Config, node: ClusterNode): Promise<void> {
  try { await ops.remote(onHost(c, node.ssh), script('', nodeGuard(c, node))); }
  catch {
    throw new CliError('E_NODE_UNREACHABLE', `${node.name} does not answer as this node; nothing was changed`,
      {exit: 4, retryable: true, hint: `If the VM is gone: 2srv node remove ${node.name} --lost --apply`});
  }
}

// A template App's container there (a Postgres reader) follows its App file, not
// placement: the file has to let go of the node first, also of a lost one.
function assertNoSatellite(c: Config, node: string): void {
  const users = enabledExtensions(c).filter(e => e.stateful?.satellites?.(c).some(s => s.node === node)).map(e => e.name);
  if (users.length) throw new CliError('E_NODE_IN_USE', `${users.join(', ')} ${users.length === 1 ? 'keeps' : 'keep'} a copy of ${users.length === 1 ? 'its' : 'their'} data on ${node}; nothing was changed`,
    {exit: 3, details: {apps: users}, hint: `Take ${node} out of the file of ${users.join(', ')} and deploy it, then run this again`});
}

// Best effort: the node leaves the cluster either way, so the operator is told what stays.
const left = (node: ClusterNode) => `${node.name} at ${node.endpoint} keeps App env files, copied registry logins and its WireGuard key, and may keep containers. Wipe or delete that VM.`;
async function retireHost(c: Config, node: ClusterNode, again = ''): Promise<string | undefined> {
  const host = onHost(c, node.ssh);
  try {
    await ops.remote(host, cleanScript(c.name, nodeGuard(c, node)));
    await ops.removeLink(host);
    return undefined;
  } catch { return `could not be cleaned: ${left(node)}${again}`; }
}

// Only after the commit: until then a rerun has to recognise the host.
async function forgetHost(c: Config, node: ClusterNode): Promise<string | undefined> {
  try { await ops.remote(onHost(c, node.ssh), forgetNodeScript(nodeGuard(c, node))); return undefined; }
  catch { return `${node.name} at ${node.endpoint} still has /opt/2server/node.json; delete it before reusing that VM.`; }
}

// App by App, so an interrupted run says what is left and continues where it stopped.
async function moveApps(apps: App[], move: (a: App) => Promise<void>): Promise<void> {
  const moved: string[] = [];
  for (const a of apps) {
    try { await move(a); }
    catch (error) {
      if (!moved.length) throw error;
      const rest = names(apps.slice(moved.length));
      throw new CliError('E_PARTIAL', `${a.name}: ${error instanceof Error ? error.message : 'the step failed'}`,
        {exit: 5, details: {moved, left: rest}, hint: `Moved: ${moved.join(', ')}; left: ${rest.join(', ')}. Run the same command again.`});
    }
    moved.push(a.name);
  }
}

// Apps placed on the node, and those that only keep their previous release there.
async function appsOn(c: Config, node: string): Promise<{apps: App[]; parked: App[]}> {
  const apps = ops.placedApps(c, node), records = await ops.appRecords(c);
  return {apps, parked: c.apps.filter(a => !apps.includes(a) && records.some(r => r.app === a.name && r.nodes.includes(node)))};
}
// Each App's old replicas stop by themselves after its drain; the host is cleaned after the longest one.
async function drained(apps: App[], node: string): Promise<void> {
  const seconds = Math.max(0, ...apps.filter(a => a.kind === 'service').map(a => a.drainSeconds));
  if (!seconds) return;
  progress(`drain    ${seconds}s for open requests on ${node}`);
  await ops.sleep(seconds * 1000);
}

async function planRemove(m: Master, o: RemoveOptions) {
  const node = findNode(m.host, o.name);
  assertNoSatellite(m.host, o.name);
  const found = await appsOn(m.host, o.name);
  const elsewhere = await serving(m.host, o.name, found.apps);
  assertOutage(m.host, o.name, found.apps, elsewhere, o.allowOutage, o.lost);
  return {node, elsewhere, ...found};
}

export async function removeNode(o: RemoveOptions): Promise<CommandResult> {
  const base = {command: 'node remove'};
  if (!o.apply) {
    const m = await openMaster(o.ssh), {node, apps, parked, elsewhere} = await planRemove(m, o);
    if (!o.lost) await reach(m.host, node);
    return {...base, server: m.host.name, data: {node: o.name, apps: names(apps), lost: o.lost, applied: false}, lines: [
      `Remove ${o.name} from ${m.host.name}`,
      ...apps.map(a => {
        const here = placementOf(a)[o.name]!, others = elsewhere[a.name]!;
        return `  ${a.name.padEnd(9)}${here} of ${replicas(total(m.host, a))} runs there; ${others.length ? `${others.join(', ')} ${others.length === 1 ? 'keeps' : 'keep'} serving` : 'it stops serving'}`;
      }),
      ...(apps.length ? [] : ['  No App runs there.']),
      ...parked.map(a => `  ${a.name.padEnd(9)}only its previous release is there; app rollback loses those replicas`),
      ...(o.lost ? [`  The host is not cleaned: ${left(node)}`, baselineService]
        : ['  Removes this server\'s containers, App env files and link there. Volumes, images and the host baseline (2server-metadata-events keeps running) stay.']),
      'Nothing changed. Pass --apply to run it.',
    ]};
  }
  return changeCluster(o.ssh, 'node remove', o.name, async m => {
    const {node, apps, parked} = await planRemove(m, o), c = m.host;
    if (!o.lost) await reach(c, node);
    started(m);
    await moveApps(apps, async a => {
      await ops.relocateReplicas(c, a, node, undefined, {lost: o.lost});
      progress(`${a.name.padEnd(9)}traffic no longer goes to ${o.name}`);
    });
    for (const a of parked) await ops.relocateReplicas(c, a, node, undefined, {lost: o.lost});
    if (!o.lost) await drained(apps, o.name);
    const nodes = c.cluster!.nodes.filter(n => n.name !== o.name);
    await ops.setLinkPeers(c, nodes.map(n => peer(n, c.cluster!.port)));
    let warning = o.lost ? left(node) : await retireHost(c, node, ` If it answers, clean it by adding it again and removing it: 2srv node add ${node.name} --to FILE --apply, then node remove.`);
    progress('link     closed');
    await commitCluster(m, {...c.cluster!, nodes});
    if (!warning) warning = await forgetHost(c, node);
    const listed = names(apps).join(', ');
    return {...base, server: c.name, data: {node: o.name, apps: names(apps), lost: o.lost, applied: true}, warnings: warning ? [warning] : [],
      lines: [`Removed ${o.name}.${apps.length ? ` Take it out of placement in: ${listed}. A deploy that still names it is refused.` : ''}`,
        ...(warning ? [`Warning: ${warning}`] : [])]};
  });
}

export interface ReplaceOptions { ssh: Config['ssh']; name: string; target: NodeHost; endpoint?: string; apply: boolean }

// The new host gets the next free address while the old one still holds its own.
async function planReplace(m: Master, o: ReplaceOptions) {
  const old = findNode(m.host, o.name);
  if (sameMachine(old.ssh, o.target.ssh)) throw new CliError('E_NODE_IN_USE', `That SSH target is ${o.name} itself`,
    {exit: 3, hint: `To repair its link: 2srv node add ${o.name} --to FILE --apply`});
  assertNoSatellite(m.host, o.name);
  const address = nextAddress(network(m.host).cidr, m.host.cluster);
  const join = await planJoin(m, o.name, o.target, o.endpoint, address);
  return {old, join, ...await appsOn(m.host, o.name)};
}

export async function replaceNode(o: ReplaceOptions): Promise<CommandResult> {
  const base = {command: 'node replace'};
  if (!o.apply) {
    const m = await openMaster(o.ssh), {old, join, apps, parked} = await planReplace(m, o);
    return {...base, server: m.host.name, data: {node: join.node.name, address: join.node.address, endpoint: join.node.endpoint, apps: names(apps), applied: false}, lines: [
      `Replace ${o.name} (${old.endpoint}) with ${join.node.endpoint} (${join.osName}) in ${m.host.name}`,
      `  Sets up the new host as ${o.name} at ${join.node.address}`,
      baselineService,
      ...apps.map(a => `  ${a.name.padEnd(9)}${replicas(placementOf(a)[o.name]!)} move: started on the new host first, then traffic switches`),
      ...parked.map(a => `  ${a.name.padEnd(9)}its previous release is prepared there for app rollback`),
      '  Then removes this server\'s containers, App env files and link from the old host. Its host baseline stays (2server-metadata-events keeps running).',
      ...unsavedKey(m.host, o.name, o.target.ssh),
      'Nothing changed. Pass --apply to run it.',
    ]};
  }
  return changeCluster(o.ssh, 'node replace', o.name, async m => {
    const {old, join, apps, parked} = await planReplace(m, o), c = m.host;
    started(m);
    const joined = await joinHost(m, join, c.cluster!.nodes);
    progress(`host     ${join.node.endpoint} ready, linked as ${join.node.address}`);
    const nodes = c.cluster!.nodes.map(n => n.name === o.name ? joined.node : n);
    const next: Config = {...c, cluster: {...joined.cluster, nodes}};
    await moveApps(apps, async a => {
      await ops.relocateReplicas(next, a, old, joined.node);
      progress(`${a.name.padEnd(9)}${replicas(placementOf(a)[o.name]!)} started on the new host, traffic switched`);
    });
    for (const a of parked) await ops.relocateReplicas(next, a, old, joined.node);
    if (await reach(c, old).then(() => true, () => false)) await drained(apps, old.endpoint);
    await ops.setLinkPeers(c, nodes.map(n => peer(n, joined.cluster.port)));
    let warning = await retireHost(c, old);
    progress(warning ? `old      ${old.endpoint} not cleaned` : `old      ${old.endpoint} cleaned`);
    await commitCluster(m, {...joined.cluster, nodes});
    if (!warning) warning = await forgetHost(c, old);
    return {...base, server: c.name, data: {node: o.name, address: join.node.address, endpoint: join.node.endpoint, apps: names(apps), applied: true},
      warnings: warning ? [warning] : [], lines: [`Replaced ${o.name}. App files do not change.`, ...(warning ? [`Warning: ${warning}`] : [])]};
  });
}
