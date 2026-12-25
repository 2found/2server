import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { progress } from '../../../shared/cli/output';
import { coded } from '../../../shared/domain/codes';
import { CliError } from '../../../shared/domain/errors';
import { connectionLost,directHost } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import { withSnapshotValues } from '../../control/application/session';
import type { Snapshot,Tombstone } from '../../control/application/snapshot';
import { privateWrite } from '../../control/infrastructure/files';
import type { MoveUnit } from '../../extensions/domain/move';
import { withExtensionDomains } from '../../extensions/application/registry';
import type { HostState,Lease } from '../domain/host';
import { isOpenJournal,type MoveJournal } from '../domain/journal';
import { movedConfig,stripIdentity,withIdentity } from '../domain/steps';
import { moveOperations as ops } from './operations';

type Ssh = Config['ssh'];
// A VM by its SSH target alone. Without a name, lock and snapshot calls skip
// the owner check, which a fenced VM (owner NAME:moved) would fail.
export const bare = (ssh: Ssh) => directHost({} as Config, ssh);

// Without root the VM cannot show its journal, which does not mean there is none.
async function readAsRoot(ssh: Ssh): Promise<HostState> {
  const state = await ops.readHost(bare(ssh));
  if (!state.root) throw coded('E_SUDO', `the SSH user has no passwordless sudo on ${ssh.kind === 'ssh' ? ssh.host : ssh.instance}, so the state of a move cannot be read`,
    {hint: 'Grant passwordless sudo to the SSH user.'});
  return state;
}

export interface Located { ssh: Ssh; host: Config; state: HostState; followed: boolean }
// The journal is on the old VM. A connection that already points at the new one
// finds it through the pointer the move left there.
export async function locate(ssh: Ssh, follow: boolean): Promise<Located> {
  const here: Located = {ssh, host: bare(ssh), state: await readAsRoot(ssh), followed: false};
  const origin = here.state.origin;
  if (!follow || !origin || isOpenJournal(here.state.journal)) return here;
  const from = withIdentity(origin.from, ssh);
  let state: HostState;
  try { state = await readAsRoot(from); }
  catch (error) {
    if (!connectionLost(error)) throw error;
    throw new CliError('E_SSH_UNREACHABLE', 'This VM was the target of a move and its old VM does not answer', {exit: 4,
      hint: 'If you deleted the old VM after server move finish, no move is in progress'});
  }
  return state.journal?.id === origin.id ? {ssh: from, host: bare(from), state, followed: true} : here;
}

export interface MoveRun {
  journal: MoveJournal;
  persisted: boolean;       // the journal is on the old VM
  oldHost: Config; newHost: Config;
  newSsh: Ssh;
  snapshot: Snapshot;       // the configuration that is moving
  from: Config; to: Config; // bound to their VM, addresses resolved
  target: Config;           // what `open` publishes on the new VM
  units: MoveUnit[];
  warnings: string[];
  lease?: Lease;
}
export function warn(m: {warnings: string[]}, text: string): void {
  m.warnings.push(text);
  progress(`warning: ${text}`);
}

export async function save(m: MoveRun): Promise<void> {
  await ops.writeJournal(m.oldHost, m.journal, !m.persisted);
  m.persisted = true;
}

// The frozen VM no longer serves `current`; its snapshot is read by revision.
export const movingSnapshot = (host: Config, journal?: MoveJournal) =>
  journal?.originalRevision ? ops.fetchRevision(host, journal.originalRevision) : ops.fetchSnapshot(host);

// Loads the snapshot's values for calls that need secrets. Never nested.
export const withSecrets = <T>(m: MoveRun, fn: () => Promise<T>) => withSnapshotValues(m.snapshot, fn, m.snapshot.config);

async function address(c: Config, lenient: boolean): Promise<Config> {
  try { await ops.resolveOrigin(c); }
  catch (error) { if (!lenient) throw error; }
  return c;
}
// `lenient` is for the way back, which must work when an address no longer resolves.
export async function bind(m: MoveRun, snapshot: Snapshot, lenient = false): Promise<void> {
  m.snapshot = snapshot;
  m.target = movedConfig(snapshot.config, m.journal.to);
  m.from = directHost(await address({...snapshot.config, ssh: m.oldHost.ssh}, lenient), m.oldHost.ssh);
  m.to = directHost(await address({...m.target, ssh: m.newSsh}, lenient), m.newSsh);
}
export async function newRun(journal: MoveJournal, persisted: boolean, oldSsh: Ssh, newSsh: Ssh, snapshot: Snapshot, lenient = false): Promise<MoveRun> {
  const m = {journal, persisted, oldHost: bare(oldSsh), newHost: bare(newSsh), newSsh, units: [], warnings: []} as unknown as MoveRun;
  await bind(m, snapshot, lenient);
  return m;
}

export const domainsOf = (c: Config) => withExtensionDomains(c).domains;
export const hostsOf = (c: Config) => domainsOf(c).flatMap(d => d.hosts);
export const marker = (journal: MoveJournal) => journal.id.replaceAll('-', '').slice(0, 8);

// Credentials for protected domains live in the snapshot's operator state.
export async function domainAuth(m: MoveRun, c: Config) {
  const dir = await mkdtemp(join(tmpdir(), '2server-move-'));
  try {
    for (const [path, value] of Object.entries(m.snapshot.state)) await privateWrite(join(dir, path), value);
    return await ops.extensionAuth(c, dir, false);
  } finally { await rm(dir, {recursive: true, force: true}); }
}

export function tombstone(m: MoveRun, revision: string, at: string, open?: true): Tombstone {
  const {name, ssh, edge} = m.snapshot.config;
  return {version: 1, revision, config: {version: 1, name, ssh: stripIdentity(ssh), edge}, env: {}, state: {},
    moved: {id: m.journal.id, to: {ssh: stripIdentity(m.newSsh), ...(m.to.originIp ? {address: m.to.originIp} : {})}, at, ...(open ? {open} : {})}};
}

// The new VM's control state says whether the move opened. The journal cannot:
// a publish may have happened after its last write.
//   foreign: that VM holds something else now; leave it alone
//   moved:   the server has since left it; there is no way back from here
//   unknown: it cannot say, so dropping its writes needs the operator's word
export interface Door { door: 'closed' | 'open' | 'unknown' | 'moved' | 'foreign'; reachable: boolean; state?: HostState }
export async function door(journal: MoveJournal, newHost: Config): Promise<Door> {
  // Asked twice: one dropped connection must not abandon that VM.
  const state = await ops.readHost(newHost).catch(() => ops.readHost(newHost)).catch(() => undefined);
  // Without root it cannot show its control state, which is no proof there is none.
  // Nothing is published before the dns step is recorded done.
  if (!state?.root) return {door: journal.done.dns ? 'unknown' : 'closed', reachable: false};
  const answer = (value: Door['door']): Door => ({door: value, reachable: true, state});
  const ours = state.origin?.id === journal.id;
  if (ours && (state.control === 'tombstone' || isOpenJournal(state.journal))) return answer('moved');
  if (state.control === 'live') return answer(ours ? 'open' : journal.openedAt ? 'moved' : 'foreign');
  if (state.control === 'tombstone' || (state.owner && state.owner !== journal.server)) return answer('foreign');
  return answer(journal.openedAt && !journal.rollingBackAt ? 'unknown' : 'closed');
}

// When the switch happened. A later deploy moves `current`, so its time counts
// only while it still points at the publish; `frozenAt` overstates the loss.
export function openTime(journal: MoveJournal, state?: HostState): string {
  return journal.openedAt ?? (state?.revision === journal.id ? state.currentSince : undefined) ?? journal.frozenAt!;
}

// Releasing a lock that is already gone is an error on the VM, so take it first:
// that succeeds when we hold it or it is free, and both end released.
export async function unlock(host: Config, token: string): Promise<void> {
  try { await ops.acquire(host, 'server move', ['server'], 0, token); }
  catch (error) { if (error instanceof CliError && error.code === 'E_LOCKED') return; throw error; }
  await ops.release(host, token);
}

// A lost connection that no pattern explained is still a lost connection.
export const causeCode = (error: unknown) => {
  const code = error instanceof CliError ? error.code : 'E_FAILED';
  return code === 'E_FAILED' && connectionLost(error) ? 'E_SSH_UNREACHABLE' : code;
};
// Short enough for the journal. A failed tool's cause stands at the end of its output.
export function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : 'Operation failed';
  return text.length <= 500 ? text : `${text.split('\n')[0]!.slice(0, 120)}\n…${text.slice(-370)}`;
}
