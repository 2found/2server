import type { CommandResult } from '../../../shared/cli/result';
import type { Config } from '../../config/application/config';
import { nodeRows } from '../domain/placement';
import { openMaster } from './master';
import { findNode } from './access';
import { linkDown,nodeStatuses,type NodeStatus } from './nodes';

const table = (rows: string[][], widths: number[]) => rows.map(row => row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join('').trimEnd());

// Reads the master only: no worker is contacted.
export async function listNodes(ssh: Config['ssh']): Promise<CommandResult> {
  const {host: c} = await openMaster(ssh);
  const nodes = c.cluster ? nodeRows(c.cluster) : [];
  return {command: 'node list', server: c.name, data: {nodes}, lines: nodes.length > 1
    ? table([['NODE', 'ADDRESS', 'ENDPOINT'], ...nodes.map(n => [n.name, n.address, n.endpoint])], [11, 13])
    : [`${c.name} has no worker nodes. Add one: 2srv node add NAME --to FILE`]};
}

const ago = (s: number) => s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`;
function linkText(n: NodeStatus): string {
  if (n.name === 'master') return '-';
  if (n.handshakeSecondsAgo === undefined) return 'DOWN, never';
  // The last handshake outlives a dead host by minutes: no proof of a link.
  if (n.problem && !linkDown(n.handshakeSecondsAgo)) return `?, ${ago(n.handshakeSecondsAgo)}`;
  return `${linkDown(n.handshakeSecondsAgo) ? 'DOWN' : 'ok'}, ${ago(n.handshakeSecondsAgo)}`;
}

// What a sick node means for the Apps on it.
function explain(node: NodeStatus, all: NodeStatus[]): string[] {
  const down = linkDown(node.handshakeSecondsAgo);
  const what = node.problem === 'unreachable' ? `${node.name} does not answer over SSH${down ? ' either' : ''}.`
    : node.problem === 'link down' ? `${node.name} has no handshake with the master; check the UDP rule.`
      : `The host at ${node.name}'s SSH target does not answer as this node.`;
  const effects = node.apps.filter(a => a.wanted).map(a => {
    const elsewhere = all.filter(n => n !== node && !n.problem && n.apps.some(o => o.name === a.name && o.running)).map(n => n.name);
    return elsewhere.length ? `${a.name} keeps serving from ${elsewhere.join(', ')}.` : `${a.name} has no other replica that is known to run.`;
  });
  // Its removal is refused as long as the file of such an App names it.
  const kept = [...new Set((node.templates ?? []).map(t => t.name))];
  return ['', [what, ...effects].join(' '), ...(node.problem === 'unreachable' ? [`${kept.length ? `Take it out of the file of ${kept.join(', ')} and deploy that, then remove it:` : 'Remove it:'} 2srv node remove ${node.name} --lost --apply`] : [])];
}

const doubled = (c: Config, app: string) => c.apps.find(a => a.name === app)?.kind === 'worker' ? ' It does the same work as the serving one.' : '';
function leftoverLines(c: Config, node: NodeStatus): string[] {
  return node.apps.flatMap(a => (a.leftovers ?? []).map(l => {
    const there = l.state === undefined ? 'may still be' : l.state === 'running' ? 'still runs' : `is still (${l.state})`;
    // A previous release that still drains is what `app rollback` starts again: never advise to delete it.
    if (!l.recorded) return `${l.container} of ${a.name} still runs on ${node.name} without traffic: normally the previous release, which stops after its drain time.${doubled(c, a.name)}`;
    const what = 'a release that did not finish left it';
    return `${l.container} of ${a.name} ${there} on ${node.name} without traffic: ${what}.${l.state === 'running' || l.state === undefined ? doubled(c, a.name) : ''}\n  Remove it on ${node.name}: docker rm -f ${l.container}`;
  }));
}

export async function nodeStatus(ssh: Config['ssh'], name?: string): Promise<CommandResult> {
  const {host: c} = await openMaster(ssh);
  if (name && name !== 'master') findNode(c, name);
  const all = await nodeStatuses(c);
  const nodes = name ? all.filter(n => n.name === name) : all;
  const down = nodes.flatMap(n => (n.templates ?? []).filter(t => t.state !== 'running').map(t => `${t.name} is not fully running on ${n.name}: ${t.container} is ${t.state}.`));
  const sick = nodes.filter(n => n.problem), leftovers = nodes.flatMap(n => leftoverLines(c, n));
  return {command: 'node status', server: c.name, data: {nodes},
    warnings: sick.map(n => `${n.name} ${n.problem === 'unreachable' ? 'is unreachable' : n.problem === 'link down' ? 'has no link to the master' : 'does not answer as this node'}`)
      .concat(down, nodes.flatMap(n => n.apps.flatMap(a => (a.leftovers ?? []).filter(l => l.recorded).map(l => `${n.name}: ${l.container} was left by a release of ${a.name} that did not finish`)))),
    lines: [...table([['NODE', 'ADDRESS', 'LINK', 'APPS'], ...nodes.map(n =>
      [n.name, n.address, linkText(n), [...n.apps.map(a => `${a.name} ${a.running}/${a.wanted}`),
        ...(n.name === 'master' ? [] : n.templates ?? []).map(t => `${t.container} ${t.state}`)].join(', ') || '-'])], [11, 13, 14]),
    ...sick.flatMap(n => explain(n, all)),
    ...(down.length ? ['', ...down] : []),
    ...(leftovers.length ? ['', ...leftovers.flatMap(l => l.split('\n'))] : [])]};
}
