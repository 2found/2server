import { progress } from '../../../shared/cli/output';
import { CliError } from '../../../shared/domain/errors';
import { withExtensionDomains } from '../../extensions/application/registry';
import type { MoveUnit } from '../../extensions/domain/move';
import { afterOpen,beforeOpen,estimateDowntime,formatDuration,plural,retryAfterSeconds,secondsBetween,unitTimers } from '../domain/steps';
import { bind,domainsOf,hostsOf,marker,save,tombstone,withSecrets,type MoveRun } from './context';
import { moveOperations as ops } from './operations';
import { blocked,checkMove } from './preview';
import { ensureImages,presentTrees } from './transfer-steps';
import { stopWorkers } from './workers';

// Everything that can still refuse, checked under the lock while Apps run.
// Nothing is frozen until the journal says so, and until then a failure frees the lock.
async function commitToFreeze(m: MoveRun, token: string): Promise<void> {
  let saving = false;
  try {
    await ops.acquire(m.oldHost, 'server move', ['server'], 0, token);
    await bind(m, await ops.fetchSnapshot(m.oldHost));
    const check = await checkMove(m);
    if (check.blockers.length) throw blocked(m, check.blockers, 'freeze');
    await ensureImages(m);
    await ops.writeUnits(m.oldHost, m.units);
    m.journal.originalRevision = m.snapshot.revision;
    m.journal.dns = check.dns;
    m.journal.measured.expectedSeconds = estimateDowntime(m.snapshot.config, m.units, m.journal.measured)?.total;
    m.journal.frozenAt = ops.now();
    saving = true; // from here the journal may be frozen even if the answer is lost
    await save(m);
  } catch (error) {
    if (!saving) await ops.release(m.oldHost, token).catch(() => {});
    throw error;
  }
}

const script = (m: MoveRun, unit: MoveUnit, verb: 'settle' | 'stop', text: string) => ops.runUnitScript(m.from, `${verb} ${unit.name}`, text);

async function stopUnits(m: MoveRun): Promise<void> {
  // Present once the facts are read: a rerun may find engines already stopped,
  // so what only works on a running one is then allowed to fail.
  const past = m.journal.facts !== undefined;
  for (const unit of m.units) {
    if (!unit.scripts.settle) continue;
    try { await script(m, unit, 'settle', unit.scripts.settle); }
    catch (error) { if (!past) throw error; }
  }
  await ops.setTimers(m.from, unitTimers(m.units), false);
  for (const unit of afterOpen(m.units).reverse()) await script(m, unit, 'stop', unit.scripts.stop);
  const facts = {...m.journal.facts};
  for (const unit of beforeOpen(m.units)) {
    if (!unit.scripts.facts) continue;
    try { facts[unit.name] = (await ops.runUnitScript(m.from, `facts ${unit.name}`, unit.scripts.facts)).trim(); }
    catch (error) { if (facts[unit.name] === undefined) throw error; }
  }
  m.journal.facts = facts;
  await save(m);
  for (const unit of beforeOpen(m.units).reverse()) await script(m, unit, 'stop', unit.scripts.stop);
}

export async function freeze(m: MoveRun): Promise<string> {
  const token = m.journal.lockToken ?? crypto.randomUUID();
  if (!m.journal.lockToken) { m.journal.lockToken = token; await save(m); }
  if (!m.journal.frozenAt) await commitToFreeze(m, token);
  else await ops.acquire(m.oldHost, 'server move', ['server'], 0, token);
  const began = ops.now();
  const state = await ops.readHost(m.oldHost);
  // A tombstone means everything before it is done, and the edge refuses its owner.
  if (state.control !== 'tombstone') {
    if (state.revision !== m.journal.originalRevision)
      throw new CliError('E_SERVER_CHANGED', 'The server changed after it was frozen; run server move rollback --apply and start again', {exit: 3});
    if (domainsOf(m.from).length) await withSecrets(m, () => ops.setMaintenance(m.from, {domains: 'all', retryAfterSeconds}));
    // Before the master's engines: a worker App writes to them.
    await stopWorkers(m);
    await stopUnits(m);
  }
  const keep = m.journal.leaveBehind.filter(i => i.startsWith('container:')).map(i => i.slice('container:'.length));
  await ops.fence(m.from, tombstone(m, crypto.randomUUID(), m.journal.frozenAt!), keep);
  return `maintenance page on, ${plural(m.units.length, 'unit')} stopped in ${formatDuration(secondsBetween(began, ops.now()))}, old VM locked`;
}

export async function start(m: MoveRun): Promise<string> {
  await ensureImages(m);
  await ops.ensureVolumes(m.from, m.to, (await presentTrees(m)).volumes);
  const engines = beforeOpen(m.units);
  for (const unit of engines) await ops.runUnitScript(m.to, `start ${unit.name}`, unit.scripts.start);
  for (const unit of engines) {
    if (!unit.scripts.facts) continue;
    const now = (await ops.runUnitScript(m.to, `facts ${unit.name}`, unit.scripts.facts)).trim();
    if (now !== m.journal.facts?.[unit.name])
      throw new CliError('E_FAILED', `${unit.name} does not report the same data identity on the new VM`);
  }
  if (domainsOf(m.to).length) {
    await withSecrets(m, () => ops.setMaintenance(m.to, {domains: 'all', retryAfterSeconds, marker: marker(m.journal)}));
    await ops.edgeAnswersMarker(m.to, hostsOf(m.to), marker(m.journal));
  }
  return engines.length ? `${engines.map(u => u.name).join(', ')}: started, same data identity` : 'nothing to start before the switch';
}

export async function dns(m: MoveRun): Promise<string> {
  const plan = m.journal.dns;
  if (!plan?.changes.length) return 'no records to switch';
  const config = withExtensionDomains(m.to);
  const began = ops.now();
  try {
    await withSecrets(m, async () => {
      await ops.applyOriginSwitch(config, plan);
      await ops.waitForMarker(config, plan.changes.map(c => c.host), marker(m.journal));
    });
  } catch (error) {
    // The maintenance page stays; the records go back so a later rollback or retry starts clean.
    await withSecrets(m, () => ops.revertOriginSwitch(config, plan)).then(
      () => progress(`dns      public HTTPS did not reach the new VM; ${plural(plan.changes.length, 'record')} returned to ${plan.changes[0]!.from}`),
      () => progress('dns      the records could not be returned; server move rollback --apply returns them'));
    throw error;
  }
  if (plan.stale?.length) progress(`dns      still pointing at the old VM, change them yourself: ${plan.stale.join(', ')}`);
  return `${plural(plan.changes.length, 'record')} switched, public HTTPS reaches the new VM after ${formatDuration(secondsBetween(began, ops.now()))}`;
}
