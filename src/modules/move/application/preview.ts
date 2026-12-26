import { ReportedError } from '../../../shared/cli/output';
import type { CommandResult } from '../../../shared/cli/result';
import { connectionLost } from '../../../shared/infrastructure/process';
import { configSchema } from '../../config/application/config';
import type { MoveBlocker,MoveInventory,MoveUnit } from '../../extensions/domain/move';
import { enabledExtensions } from '../../extensions/application/registry';
import type { DnsPlan } from '../../domains/domain/switch';
import { treeKey,type HostState,type TreeUse } from '../domain/host';
import { addressOf,estimateDowntime,formatBytes,formatDuration,plural } from '../domain/steps';
import { supportedSystems } from '../../server/domain/schema';
import { moveTrees,unitTrees } from '../domain/trees';
import { bare,domainsOf,withSecrets,type MoveRun } from './context';
import { moveOperations as ops } from './operations';
import { keyInstallBlockers } from './read-keys';
import { workerBlockers,workersOf } from './workers';

export interface MoveCheck {
  blockers: MoveBlocker[];
  inventory: MoveInventory;
  uses: TreeUse[];          // what is on the old VM
  dns?: DnsPlan;
  oldState: HostState; newState: HostState;
}

const blocker = (code: string, subject: string, reason: string, fix: string): MoveBlocker => ({code, subject, reason, fix});

function targetBlockers(m: MoveRun, oldState: HostState, newState: HostState): MoveBlocker[] {
  const name = m.journal.server, found: MoveBlocker[] = [];
  const target = (reason: string, fix: string) => found.push(blocker('target', 'target', reason, fix));
  if (!newState.root) target('the SSH user cannot become root without a password', 'Grant passwordless sudo on the new VM.');
  if (!supportedSystems.includes(newState.os)) target(`${newState.osName} is not supported`, 'Use Debian 12/13 or Ubuntu 22.04/24.04.');
  if (newState.control === 'live') target('the new VM already runs a server', 'Use an empty VM.');
  // Only a finished old VM holds nothing anyone still needs.
  else if (newState.control === 'tombstone' && !(newState.journal?.closedAt && newState.journal.server === name && newState.owner === `${name}:moved`))
    target('a move from that VM is not finished; it may still hold data', 'Run server move finish for it first.');
  else if (newState.owner && newState.owner !== name && newState.owner !== `${name}:moved`)
    target('the new VM is set up for another server', 'Use an empty VM.');
  if (newState.worker) target('the new VM is a worker node of a server', 'Use an empty VM, or remove that node first.');
  if (newState.containers.length) target(`${plural(newState.containers.length, 'container')} already on the new VM`, 'Remove them or use an empty VM.');
  if (newState.arch !== oldState.arch) found.push(blocker('arch', 'arch', `the old VM is ${oldState.arch}, the new VM is ${newState.arch}`, 'Use the same CPU architecture.'));
  return found;
}

async function diskBlockers(m: MoveRun, uses: TreeUse[]): Promise<MoveBlocker[]> {
  const found: MoveBlocker[] = [];
  const paths = m.target.disks.map(d => d.mountPath);
  const missing = paths.length ? await ops.missingMounts(m.to, paths) : [];
  for (const disk of m.snapshot.config.disks)
    if (!m.target.disks.some(d => d.name === disk.name && d.mountPath === disk.mountPath))
      found.push(blocker('disk', `disk:${disk.name}`, `the target file has no disk at ${disk.mountPath}`, 'Add it to disks in the --to file.'));
  for (const disk of m.target.disks)
    if (missing.includes(disk.mountPath))
      found.push(blocker('disk', `disk:${disk.name}`, `${disk.mountPath} is not mounted on the new VM`, 'Attach and mount the disk.'));
  const present = moveTrees(m.units).filter(t => uses.some(u => u.key === treeKey(t) && u.exists));
  const there = present.length ? await ops.measureTrees(m.to, present) : [];
  const filesystems = new Map<string, {need: number; have: number; free: number}>();
  for (const use of there) {
    const row = filesystems.get(use.filesystem) ?? {need: 0, have: 0, free: use.freeBytes};
    row.need += 1.2 * (uses.find(u => u.key === use.key)?.bytes ?? 0);
    row.have += use.bytes;
    filesystems.set(use.filesystem, row);
  }
  for (const [filesystem, row] of filesystems)
    if (row.need - row.have > row.free) found.push(blocker('disk', 'disk',
      `needs ${formatBytes(row.need - row.have)} free on ${filesystem}, ${addressOf(m.to)} has ${formatBytes(row.free)}`, 'Use a larger disk.'));
  return found;
}

// Later commands know one key: the saved connection's. With another one they could
// reach only one of the VMs, and a rollback would leave the new one running.
async function keyBlockers(m: MoveRun): Promise<MoveBlocker[]> {
  const from = m.oldHost.ssh, to = m.newSsh;
  if (from.kind !== 'ssh' || to.kind !== 'ssh' || from.identityFile === to.identityFile) return [];
  const opens = async (ssh: typeof from, key: string | undefined) => {
    try { await ops.readHost(bare({...ssh, identityFile: key})); return true; }
    catch (error) { if (connectionLost(error)) return false; throw error; }
  };
  if (await opens(to, from.identityFile) && (!to.identityFile || await opens(from, to.identityFile))) return [];
  return [blocker('ssh-key', 'ssh-key', 'the two VMs do not accept the same SSH key; status, rollback and finish need one key for both',
    'Authorize the key of the saved connection on the new VM, and name it as identityFile in the --to file.')];
}

// Leaves the units on the run. `probe`: templates may also run their check on the
// new VM, which a preview must not do, nor a move that is refused anyway.
export async function checkMove(m: MoveRun, probe = true): Promise<MoveCheck> {
  // The full configs name the edge container, which is not a foreign one.
  const oldState = await ops.readHost(m.from), newState = await ops.readHost(m.to);
  const blockers = targetBlockers(m, oldState, newState);
  // Only before the link is up: a worker lost after that is reported and does not stop the move.
  if (!m.journal.done.prepare) blockers.push(...await workerBlockers(m));
  blockers.push(...await keyBlockers(m));
  const parsed = configSchema.safeParse(m.target);
  if (!parsed.success) blockers.push(blocker('config', 'config', `the moved configuration is not valid: ${parsed.error.issues.map(i => i.message).join('; ')}`, 'Fix the --to file.'));
  const inventory = await withSecrets(m, () => ops.moveInventory(m.from, m.to, m.journal.leaveBehind, probe && !blockers.length));
  m.units = inventory.units;
  const trees = moveTrees(m.units);
  const uses = await ops.measureTrees(m.from, trees);
  blockers.push(...await diskBlockers(m, uses), ...inventory.blockers);
  const dns = domainsOf(m.from).length
    ? await withSecrets(m, () => ops.planOriginSwitch(m.from, m.from.originIp!, m.to.originIp!)) : undefined;
  // Its own page replaces one that is on, and goes when the move opens.
  const page = domainsOf(m.from).length && !m.journal.frozenAt ? await ops.readMaintenance(m.from) : undefined;
  if (page?.on) inventory.notes.push(`the maintenance page of ${page.domains.join(', ')} ends with the move; turn it on again afterwards if you still need it`);
  if (oldState.readKeys?.length) {
    if (newState.root) blockers.push(...await keyInstallBlockers(m));
    inventory.notes.push(`read-only keys move with the server (${oldState.readKeys.join(', ')}); their holders then need a new connection file: 2srv server access show NAME`);
  }
  for (const b of dns?.blockers ?? []) blockers.push(blocker('dns', b.host, b.reason, 'Set it back in Cloudflare, or remove the host from the Domain file.'));
  return {blockers, inventory, uses, dns, oldState, newState};
}

export function blocked(m: MoveRun, blockers: MoveBlocker[], step: 'prepare' | 'freeze'): ReportedError {
  const message = `${plural(blockers.length, 'blocker')}; nothing changed`;
  return new ReportedError('E_MOVE_BLOCKED', message, {exit: 3, step, hint: 'Fix each blocker and run the same command again', details: {blockers}}, {
    out: [`Move ${m.journal.server}: cannot start. ${blockers.length === 1 ? '1 thing needs' : `${blockers.length} things need`} a decision.`, '',
      ...blockers.flatMap(b => [`  ${b.subject.padEnd(16)}  ${b.reason}`, `${' '.repeat(20)}Fix: ${b.fix}`]), ''],
    err: [`E_MOVE_BLOCKED: ${message}`],
  });
}

export async function previewMove(m: MoveRun): Promise<CommandResult> {
  const check = await checkMove(m, false);
  if (check.blockers.length) throw blocked(m, check.blockers, 'prepare');
  const config = m.snapshot.config;
  const bytesOf = (keys: string[]) => check.uses.filter(u => u.exists && keys.includes(u.key)).reduce((sum, u) => sum + u.bytes, 0);
  const units = m.units.map(u => ({name: u.name, kind: u.kind, bytes: bytesOf(unitTrees([u]).map(treeKey)), start: u.start}));
  const total = bytesOf(moveTrees(m.units).map(treeKey));
  const describe = (u: MoveUnit) => {
    const app = config.apps.find(a => a.name === u.name);
    if (u.kind !== 'app') return `${u.kind} ${config.extensionApps[u.name]?.template ?? u.name}`;
    const claims = app?.volumeMounts.map(v => v.name) ?? [];
    return ['App', ...(app && app.replicas > 1 ? [`${app.replicas} replicas`] : []), ...(claims.length ? [`volume ${claims.join(', ')}`] : [])].join(', ');
  };
  const note = (u: MoveUnit) => u.start !== 'before-open' ? 'starts after the switch' : u.scripts.open ? 'read-only until the switch' : '';
  const handled = new Set([...m.units.map(u => u.name), ...check.inventory.blockers.map(b => b.subject)]);
  const elsewhere = enabledExtensions(config).filter(e => !handled.has(e.name))
    .map(e => ({name: e.name, template: config.extensionApps[e.name]?.template ?? e.cliName ?? e.name}));
  const changes = check.dns?.changes ?? [];
  const kept = check.dns?.kept ?? [];
  const estimate = estimateDowntime(config, m.units, m.journal.measured);
  const from = addressOf(m.from), to = addressOf(m.to), workers = workersOf(config).map(n => n.name);
  return {command: 'server move', server: m.journal.server, warnings: [...m.warnings, ...check.inventory.notes], data: {
    state: 'preview', from: {address: from, os: check.oldState.os}, to: {address: to, os: check.newState.os}, units,
    dns: changes.map(c => ({host: c.host, from: c.from, to: c.to})), dnsKept: kept.map(entry => { const [host, ...reason] = entry.split(': '); return {host, reason: reason.join(': ')}; }), blockers: [], notOnVm: elsewhere.map(e => e.name), ...(workers.length ? {workers} : {}),
    downtimeSeconds: estimate?.total ?? null,
  }, lines: [
    `Move ${m.journal.server}: ${from} (${check.oldState.osName}) → ${to} (${check.newState.osName})`, '', 'Moves',
    ...m.units.map((u, i) => `  ${u.name.padEnd(14)} ${describe(u).padEnd(40)} ${formatBytes(units[i]!.bytes).padStart(9)}   ${note(u)}`.trimEnd()),
    ...(elsewhere.length ? [`Not on this VM: ${elsewhere.map(e => `${e.name} (${e.template})`).join(', ')}`] : []),
    ...check.inventory.notes.map(n => `Note: ${n}`), '',
    ...(workers.length ? [`Workers ${workers.join(', ')}: keep their address and learn the new master; their Apps stop for the switch`, ''] : []),
    ...(changes.length ? ['Cloudflare records that change', ...changes.map(c => `  ${c.host.padEnd(18)} A  ${c.from} → ${c.to}`), ''] : []),
    ...(kept.length ? ['Cloudflare records that stay', ...kept.map(k => `  ${k}`), ''] : []),
    `Before the switch  installs rsync and wireguard-tools on both VMs, copies ${formatBytes(total)} while Apps run`,
    `Downtime           ${estimate ? `at most ${formatDuration(estimate.total)}` : 'unknown until a copy pass has run; use --copy-only --apply to measure it'}`,
    `During downtime    ${domainsOf(m.from).length ? 'visitors get a 503 maintenance page' : 'there is no maintenance page: no Domain is configured'}`,
    `Afterwards         ${from} is locked and stopped, its data stays until \`server move finish\``,
    'App rollback       history starts again on the new VM; deploy an earlier image by digest if needed', '',
    'Nothing changed. Run again with --copy-only --apply, then with --apply.',
  ]};
}
