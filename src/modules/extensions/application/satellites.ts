import { coded,exitCodes } from '../../../shared/domain/codes';
import { CliError,reasonOf } from '../../../shared/domain/errors';
import { progress } from '../../../shared/cli/output';
import { quote,remote } from '../../../shared/infrastructure/process';
import { findNode,nodeConfig,nodeGuard } from '../../cluster/application/access';
import type { Config } from '../../config/application/config';
import { upload } from '../../domains/infrastructure/edge';
import type { Extension,Satellite } from '../domain/types';
import { extensionRoot } from './stateful';

// Containers of a stateful App on workers (Postgres readers). The engine knows
// where they run and in which order; what they are is the template's. The one on
// the master never waits for them: a worker that is gone delays only its own.

export const satelliteOperations = { remote, upload };

export interface FailedSatellite { app: string; node: string; reason: string }
// Everything on the master is done and only satellites failed, so what is
// deployed has to be saved, and other Apps still get their turn.
export class SatelliteFailure extends CliError {
  constructor(readonly failed: FailedSatellite[]) {
    const apps = [...new Set(failed.map(f => f.app))];
    super('E_PARTIAL', apps.map(app => `${app} runs on the master, but not everywhere: ${failed.filter(f => f.app === app).map(f => `${f.node}: ${f.reason}`).join('; ')}`).join('. '),
      {exit: exitCodes.E_PARTIAL, details: {failed: failed.map(f => f.node)}, hint: 'The master is not affected. Fix the cause and deploy the same file again.'});
  }
}

// The nodes that have a satellite, and whether its data was ever complete, kept
// beside the releases: a deploy that stops half way must still know what an
// earlier one left. Only when there are any.
type Nodes = Record<string, boolean>;
const recordFile = (name: string) => quote(`${extensionRoot(name)}/satellites.json`);
async function recorded(c: Config, name: string): Promise<Nodes> {
  const nodes = JSON.parse(await satelliteOperations.remote(c, `cat ${recordFile(name)} 2>/dev/null || echo '{}'`) || '{}') as Nodes;
  // A node that left the cluster was cleaned by its removal.
  return Object.fromEntries(Object.entries(nodes).filter(([name]) => c.cluster?.nodes.some(n => n.name === name)));
}
// Every node that can hold data of this App: by its file, or by an earlier deploy.
export async function satelliteNodes(c: Config, name: string, configured: string[]): Promise<string[]> {
  return c.cluster ? [...new Set([...configured, ...Object.keys(await recorded(c, name))])] : [];
}
async function record(c: Config, name: string, nodes: Nodes): Promise<void> {
  const file = recordFile(name);
  await satelliteOperations.remote(c, Object.keys(nodes).length ? `set -e\nprintf '%s' ${quote(JSON.stringify(nodes))} > ${file}.next\nmv -f ${file}.next ${file}` : `rm -f ${file}`);
}
// Their data stays as it is: a deploy starts them with it and never copies over it.
export async function keepSatellites(c: Config, name: string, nodes: string[]): Promise<void> {
  await record(c, name, {...await recorded(c, name), ...Object.fromEntries(nodes.map(node => [node, true]))});
}

// Grouped so bash has read the whole script before a command can eat stdin.
// Without the App's lock, so for reading only: a copy holds that for as long as it takes.
export function askSatellite(c: Config, s: Satellite, body: string): Promise<string> {
  return satelliteOperations.remote(nodeConfig(c, s.node), `set -Eeuo pipefail
{
${nodeGuard(c, findNode(c, s.node))}
${body}
} </dev/null
`);
}
export const runOnSatellite = (c: Config, app: string, s: Satellite, body: string): Promise<string> =>
  askSatellite(c, s, `exec 7>/var/lock/2server-extension-${app}.lock
flock -w 120 7
${body}`);
async function assertAnswers(c: Config, app: string, s: Satellite): Promise<void> {
  try {
    await satelliteOperations.remote(nodeConfig(c, s.node), `set -euo pipefail\n${nodeGuard(c, findNode(c, s.node))}\ndocker version >/dev/null\n`);
  } catch (error) {
    throw coded('E_NODE_UNREACHABLE', `${s.node} does not answer as this node; ${app} was not changed (${reasonOf(error)})`,
      {retryable: true, hint: `Wait for ${s.node}, or take it out of the file of ${app} and deploy that`});
  }
}

// Its last line says how it went; one that starts with `warning: ` is for the operator.
export async function installSatellite(c: Config, app: string, s: Satellite, fresh = false): Promise<string> {
  const id = crypto.randomUUID(), release = `${s.root}/releases/${id}`;
  if (fresh && s.prepare) await satelliteOperations.remote(c, s.prepare());
  const files = await s.files();
  await satelliteOperations.upload(nodeConfig(c, s.node), files, release);
  const out = await runOnSatellite(c, app, s, `umask 077
fresh=${fresh ? 1 : ''}
cd ${quote(release)}
${s.install}
cd ${quote(s.root)}
rm -f current.next
ln -s ${quote(release)} current.next
mv -Tf current.next current
# Its files hold credentials: a worker keeps only the ones in use.
find releases -mindepth 1 -maxdepth 1 ! -name ${id} -exec rm -rf -- {} +`);
  return out.trim().split('\n').at(-1) ?? '';
}
// Best effort: the App goes on either way, so the operator is told what stays.
async function removeSatellite(c: Config, app: string, s: Satellite): Promise<void> {
  try {
    await runOnSatellite(c, app, s, `${s.remove}\nrm -rf -- ${quote(s.root)}`);
    progress(`${s.node}: removed ${s.project}`);
  } catch (error) {
    console.warn(`${s.node}: ${s.project} could not be removed (${reasonOf(error)}); that VM may keep the container and its data. If it is gone: 2srv node remove ${s.node} --lost --apply`);
  }
}

export interface SatelliteRollout { rollOut(): Promise<void> }
export async function openSatellites(c: Config, ext: Extension): Promise<SatelliteRollout | undefined> {
  const hook = ext.stateful?.satellites;
  if (!hook) return undefined;
  const wanted = hook(c);
  await Promise.all(wanted.map(s => assertAnswers(c, ext.name, s)));
  const before = c.cluster ? await recorded(c, ext.name) : {};
  const nodes = wanted.map(s => s.node), gone = Object.keys(before).filter(node => !nodes.includes(node));
  return {
    async rollOut() {
      if (gone.length) for (const s of hook(c, gone)) await removeSatellite(c, ext.name, s);
      const now: Nodes = Object.fromEntries(nodes.map(node => [node, before[node] ?? false]));
      if (gone.length || nodes.some(node => !(node in before))) await record(c, ext.name, now);
      const failed: FailedSatellite[] = [];
      // Until its first copy is complete it starts from nothing, whatever an old one left there.
      for (const s of wanted) {
        try {
          const kept = now[s.node] ? await s.keep?.() : undefined;
          if (kept) { console.warn(`${s.node}: ${kept}`); continue; }
          const line = await installSatellite(c, ext.name, s, !now[s.node]);
          if (line.startsWith('warning: ')) console.warn(`${s.node}: ${line.slice(9)}`);
          else progress(`${s.node}: ${line}`);
          if (!now[s.node]) { now[s.node] = true; await record(c, ext.name, now); }
        } catch (error) { failed.push({app: ext.name, node: s.node, reason: reasonOf(error)}); }
      }
      if (failed.length) throw new SatelliteFailure(failed);
    },
  };
}
export async function removeSatellites(c: Config, ext: Extension): Promise<void> {
  const hook = ext.stateful?.satellites;
  if (!hook || !c.cluster) return;
  const nodes = [...new Set([...hook(c).map(s => s.node), ...Object.keys(await recorded(c, ext.name))])];
  if (!nodes.length) return;
  for (const s of hook(c, nodes)) await removeSatellite(c, ext.name, s);
  await record(c, ext.name, {});
}
