import { dirname } from 'node:path';
import { CliError } from '../../../shared/domain/errors';
import type { Config } from '../../config/application/config';
import { connection } from '../../control/infrastructure/connection';
import { findConnection } from '../../control/infrastructure/files';
import { afterOpen,linkOf,plural,secondsBetween,startOrder,stripIdentity,unitTimers } from '../domain/steps';
import { sameMachine } from '../../server/domain/schema';
import { domainAuth,domainsOf,openTime,save,tombstone,unlock,withSecrets,type MoveRun } from './context';
import { moveOperations as ops } from './operations';
import { moveReadKeys } from './read-keys';
import { linkWorkers,startWorkers,workerPeers } from './workers';
import { withExtensionDomains } from '../../extensions/application/registry';
import { trimHistory,withRecords } from '../../control/domain/history';
import { entryOf,savedEntries } from './history';

type Ssh = Config['ssh'];
export async function savedConnection(): Promise<{file: string; ssh: Ssh} | undefined> {
  const file = await findConnection();
  if (!file) return;
  try { return {file, ssh: await connection({'--connection': file})}; }
  catch { return; }
}
// Moves the operator's saved connection from `from` to `to`; one that names
// some other server, or already points at `to`, is left alone.
export async function pointConnection(to: Ssh, from: Ssh): Promise<void> {
  const saved = await savedConnection();
  // A read-only connection is the agent's file, not the operator's to rewrite.
  if (saved && !('access' in saved.ssh) && sameMachine(saved.ssh, from)) await ops.saveConnection(to, dirname(saved.file));
}

// The commit point. `storeSnapshot` puts control/current on the new VM; from
// then on the move is open and only goes forward.
export async function open(m: MoveRun): Promise<string> {
  const token = m.journal.lockToken!;
  await ops.acquire(m.newHost, 'server move', ['server'], 0, token);
  await takeMasterAddress(m);
  const openAt = await publish(m, token);
  m.journal.openedAt = openAt;
  await save(m);
  for (const unit of m.units) if (unit.scripts.open) await ops.runUnitScript(m.to, `open ${unit.name}`, unit.scripts.open);
  for (const unit of afterOpen(m.units)) await ops.runUnitScript(m.to, `start ${unit.name}`, unit.scripts.start);
  await ops.setTimers(m.to, unitTimers(m.units), true);
  // Published and writable: now the workers may turn to it.
  if (m.target.cluster) await startWorkers(m, await linkWorkers(m, m.to, m.target.cluster.publicKey));
  if (domainsOf(m.to).length) await withSecrets(m, () => ops.clearMaintenance(m.to));
  m.journal.measured.downtimeSeconds = secondsBetween(m.journal.frozenAt!, ops.now());
  await save(m);
  const old = await ops.readHost(m.oldHost);
  // Only now: the new VM's own state is in place and it serves.
  if (old.readKeys?.length) await moveReadKeys(m);
  await ops.updateTombstone(m.from, tombstone(m, old.revision!, openAt, true));
  // Recorded before the lock goes: a rerun after someone else deployed there
  // must not start the moved generation over theirs.
  m.journal.done.open = ops.now();
  await save(m);
  await unlock(m.newHost, token);
  return `new VM accepts writes since ${openAt}`;
}

// Workers keep dialling `.1`; only the endpoint and key behind it change.
async function takeMasterAddress(m: MoveRun): Promise<void> {
  const cluster = m.snapshot.config.cluster;
  if (!cluster) return;
  const link = linkOf(m.snapshot.config);
  const {publicKey} = await ops.ensureLinkHost(m.to, {address: link.old, port: link.port, cidr: link.cidr});
  await ops.setLinkPeers(m.to, workerPeers(m.from));
  m.target = {...m.target, cluster: {...cluster, endpoint: m.to.originIp!, publicKey}};
}

async function publish(m: MoveRun, token: string): Promise<string> {
  const state = await ops.readHost(m.newHost);
  if (state.control !== 'live') {
    if (state.control === 'tombstone' || m.journal.openedAt)
      throw new CliError('E_FAILED', 'The new VM was opened and no longer has control state; inspect it, or go back with server move rollback');
    await ops.writeOrigin(m.newHost, {version: 1, id: m.journal.id, from: stripIdentity(m.oldHost.ssh)});
    // A VM that served before may still hold keys revoked since: none may answer
    // once it has control state again.
    if (state.readKeys?.length) await ops.removeReadKeys(m.to);
    if (!m.lease!.alive()) throw new CliError('E_SSH_UNREACHABLE', 'The move lost its hold on the old VM', {exit: 4, retryable: true});
    // Runs that failed before now travel with the state.
    const recorded = withRecords(m.snapshot.state, [...await savedEntries(m.oldHost, m.journal), entryOf('server move')]);
    trimHistory(recorded);
    try { await ops.storeSnapshot(m.newHost, {...m.snapshot, revision: m.journal.id, config: m.target, state: recorded}, token); }
    catch (error) {
      // A lost answer is settled by reading the VM.
      if ((await ops.readHost(m.newHost).catch(() => undefined))?.control !== 'live') throw error;
    }
  }
  const published = await ops.readHost(m.newHost);
  if (published.control !== 'live' || published.origin?.id !== m.journal.id)
    throw new CliError('E_FAILED', 'The new VM has control state from another source; nothing was published by this move');
  return openTime(m.journal, published);
}

export async function verify(m: MoveRun): Promise<string> {
  // Left held when a run stopped between recording `open` and releasing.
  await unlock(m.newHost, m.journal.lockToken!);
  const state = await ops.readHost(m.newHost);
  if (state.control !== 'live' || state.origin?.id !== m.journal.id) throw new CliError('E_FAILED', 'The new VM no longer serves this move; inspect it');
  const domains = domainsOf(m.to);
  if (domains.length) {
    const config = withExtensionDomains(m.to);
    await withSecrets(m, async () => ops.verifyPublic(config, undefined, undefined, undefined, await domainAuth(m, config), false));
  }
  for (const unit of startOrder(m.units)) await ops.runUnitScript(m.to, `verify ${unit.name}`, unit.scripts.verify);
  await pointConnection(m.newSsh, m.oldHost.ssh);
  return `${plural(domains.flatMap(d => d.hosts).length, 'domain')} answer, ${plural(m.units.length, 'unit')} ready`;
}
