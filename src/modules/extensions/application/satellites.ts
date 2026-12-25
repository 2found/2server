import { coded } from '../../../shared/domain/codes';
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
const message = (error: unknown) => error instanceof Error ? error.message : 'the step failed';

// The nodes that have a satellite, kept beside the releases: a deploy that stops
// half way must still know what an earlier one left. Only when there are any.
const recordFile = (ext: Extension) => quote(`${extensionRoot(ext.name)}/satellites.json`);
async function recorded(c: Config, ext: Extension): Promise<string[]> {
  const nodes = JSON.parse(await satelliteOperations.remote(c, `cat ${recordFile(ext)} 2>/dev/null || echo '[]'`) || '[]') as string[];
  // A node that left the cluster was cleaned by its removal.
  return nodes.filter(name => c.cluster?.nodes.some(n => n.name === name));
}
async function record(c: Config, ext: Extension, nodes: string[]): Promise<void> {
  const file = recordFile(ext);
  await satelliteOperations.remote(c, nodes.length ? `set -e\nprintf '%s' ${quote(JSON.stringify(nodes))} > ${file}.next\nmv -f ${file}.next ${file}` : `rm -f ${file}`);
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
    throw coded('E_NODE_UNREACHABLE', `${s.node} does not answer as this node; ${app} was not changed (${message(error)})`,
      {retryable: true, hint: `Wait for ${s.node}, or take it out of the file of ${app} and deploy that`});
  }
}

export async function installSatellite(c: Config, app: string, s: Satellite, fresh = false): Promise<string> {
  const id = crypto.randomUUID(), release = `${s.root}/releases/${id}`;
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
    console.warn(`${s.node}: ${s.project} could not be removed (${message(error)}); that VM may keep the container and its data. If it is gone: 2srv node remove ${s.node} --lost --apply`);
  }
}

export interface SatelliteRollout { rollOut(): Promise<void> }
export async function openSatellites(c: Config, ext: Extension): Promise<SatelliteRollout | undefined> {
  const hook = ext.stateful?.satellites;
  if (!hook) return undefined;
  const wanted = hook(c);
  await Promise.all(wanted.map(s => assertAnswers(c, ext.name, s)));
  const before = c.cluster ? await recorded(c, ext) : [];
  const nodes = wanted.map(s => s.node), gone = before.filter(node => !nodes.includes(node));
  return {
    async rollOut() {
      if (gone.length) for (const s of hook(c, gone)) await removeSatellite(c, ext.name, s);
      if (before.join() !== nodes.join()) await record(c, ext, nodes);
      const failed: {node: string; reason: string}[] = [];
      // One this App did not have starts from nothing, whatever an old one left there.
      for (const s of wanted) {
        try { progress(`${s.node}: ${await installSatellite(c, ext.name, s, !before.includes(s.node))}`); }
        catch (error) { failed.push({node: s.node, reason: message(error)}); }
      }
      if (failed.length) throw coded('E_PARTIAL', `${ext.name} runs on the master, but not everywhere: ${failed.map(f => `${f.node}: ${f.reason}`).join('; ')}`,
        {details: {failed: failed.map(f => f.node)}, hint: 'The master is not affected. Fix the cause and deploy the same file again.'});
    },
  };
}
export async function removeSatellites(c: Config, ext: Extension): Promise<void> {
  const hook = ext.stateful?.satellites;
  if (!hook || !c.cluster) return;
  const nodes = [...new Set([...hook(c).map(s => s.node), ...await recorded(c, ext)])];
  if (!nodes.length) return;
  for (const s of hook(c, nodes)) await removeSatellite(c, ext.name, s);
  await record(c, ext, []);
}
