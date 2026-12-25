import { progress } from '../../../shared/cli/output';
import { CliError } from '../../../shared/domain/errors';
import { treeKey,type CopySource,type PassResult,type Tree } from '../domain/host';
import { estimateDowntime,formatBytes,formatDuration,linkOf,plural,unitImages,warmLimitBytes } from '../domain/steps';
import { moveTrees } from '../domain/trees';
import { save,withSecrets,type MoveRun } from './context';
import { moveOperations as ops } from './operations';
import { blocked,checkMove } from './preview';
import { workerPeers } from './workers';

async function assertNoBlockers(m: MoveRun) {
  const check = await checkMove(m);
  if (check.blockers.length) throw blocked(m, check.blockers, 'prepare');
  return check;
}

// Repeats on every run until the move is frozen: what it checks can change.
export async function prepare(m: MoveRun): Promise<string> {
  // Every blocker is looked for before the first change.
  const {newState} = await assertNoBlockers(m);
  const name = m.journal.server;
  if (newState.control === 'tombstone' || newState.owner === `${name}:moved`) await ops.resetFinished(m.to, name);
  if (!m.persisted) await save(m);
  await withSecrets(m, () => ops.setup(m.to, {adopt: false}));
  await ops.installPackages(m.from);
  await ops.installPackages(m.to);
  const link = linkOf(m.snapshot.config);
  const oldKey = await ops.ensureLinkHost(m.from, {address: link.old, port: link.port, cidr: link.cidr});
  const newKey = await ops.ensureLinkHost(m.to, {address: link.new, port: link.port, cidr: link.cidr});
  // The peer list is replaced as a whole: the workers stay on the old master beside the new VM.
  await ops.setLinkPeers(m.from, [{publicKey: newKey.publicKey, address: link.new, endpoint: m.journal.endpoint ?? m.to.originIp!, port: link.port}, ...workerPeers(m.from)]);
  await ops.setLinkPeers(m.to, [{publicKey: oldKey.publicKey, address: link.old, endpoint: m.from.originIp!, port: link.port}]);
  await ops.waitForHandshake(m.to, link.old);
  await ops.copyRegistryLogins(m.from, m.to);
  await assertNoBlockers(m);
  return 'new VM ready, link up';
}

// What exists on the old VM now. Its size is only read while Apps still run.
export async function presentTrees(m: MoveRun, sizes = false): Promise<{trees: Tree[]; bytes: number; volumes: string[]}> {
  const all = moveTrees(m.units);
  const uses = (await ops.measureTrees(m.from, all, sizes)).filter(u => u.exists);
  const trees = all.filter(t => uses.some(u => u.key === treeKey(t)));
  return {trees, bytes: uses.reduce((sum, u) => sum + u.bytes, 0), volumes: trees.filter(t => t.kind === 'volume').map(t => t.name)};
}

// Runs `fn` with the old VM serving `trees` read-only over the link.
async function withSource<T>(m: MoveRun, trees: Tree[], fn: (source: CopySource) => Promise<T>): Promise<T> {
  await ops.stopSource(m.from); // one left by a killed run has another password
  const source = await ops.startSource(m.from, linkOf(m.snapshot.config).old, trees);
  let result: T;
  try { result = await fn(source); }
  catch (error) {
    await ops.stopSource(m.from).catch(() => {});
    throw error;
  }
  await ops.stopSource(m.from);
  return result;
}

export async function copy(m: MoveRun): Promise<string> {
  const {trees, bytes, volumes} = await presentTrees(m, true);
  await ops.ensureVolumes(m.from, m.to, volumes);
  await withSource(m, trees, async source => {
    for (let n = 1; n <= 3; n++) {
      // Every pass but a move's first also compares what changed since the one before began.
      const pass = await ops.copyPass(m.from, m.to, source, m.journal.lastPassStartedAt);
      const measured = m.journal.measured;
      const rate = Math.round(pass.bytes / Math.max(pass.seconds, 1));
      m.journal.lastPassStartedAt = pass.startedAt;
      m.journal.measured = {...measured, bytes, passes: (measured.passes ?? 0) + 1, lastPassBytes: pass.bytes,
        ...(rate > (measured.bytesPerSecond ?? 0) ? {bytesPerSecond: rate} : {})};
      m.journal.measured.expectedSeconds = estimateDowntime(m.snapshot.config, m.units, m.journal.measured)!.total;
      await save(m);
      progress(`copy     pass ${m.journal.measured.passes}  ${formatBytes(pass.bytes)} in ${formatDuration(pass.seconds)} (${formatBytes(rate)}/s)`);
      if (pass.bytes < warmLimitBytes) break;
    }
  });
  return '';
}

export async function ensureImages(m: MoveRun): Promise<number> {
  const images = unitImages(m.units);
  const missing = images.length ? await ops.missingImages(m.to, images.map(i => i.ref)) : [];
  for (const image of images) {
    if (!missing.includes(image.ref)) continue;
    // Built on the old VM: no registry has it.
    if (image.local) await ops.sendImage(m.from, m.to, linkOf(m.snapshot.config).old, image.ref);
    else await ops.pullImage(m.to, image.ref);
  }
  return images.length;
}
export async function images(m: MoveRun): Promise<string> {
  const count = await ensureImages(m);
  // A template's check may need its image there. Asked now, `--copy-only` finds a
  // missing permission days before the window.
  const {checked} = (await assertNoBlockers(m)).inventory;
  return `${plural(count, 'image')} on the new VM${checked?.length ? `; checked from there: ${checked.join(', ')}` : ''}`;
}

// The final pass: nothing writes on the old VM now, and it repeats until a
// checksum comparison has nothing left to fix.
export async function sync(m: MoveRun): Promise<string> {
  const since = m.journal.lastPassStartedAt;
  if (!since) throw new CliError('E_FAILED', 'No warm copy pass is recorded; roll back and start the move again');
  const {trees, volumes} = await presentTrees(m);
  await ops.ensureVolumes(m.from, m.to, volumes);
  return withSource(m, trees, async source => {
    let bytes = 0, pass: PassResult | undefined;
    for (let n = 0; n < 3; n++) {
      // `since` stays at the last warm pass, so a rerun compares the same files.
      pass = await ops.copyPass(m.from, m.to, source, since);
      bytes += pass.bytes;
      if (!pass.fixed) return `${formatBytes(bytes)}, then ${pass.checked} changed files compared by checksum: equal`;
    }
    throw new CliError('E_FAILED', `${pass!.fixed} files still differed after 3 checksum passes; something is still writing on the old VM`);
  });
}
