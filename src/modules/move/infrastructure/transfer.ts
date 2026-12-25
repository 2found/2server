import { createHash,randomBytes } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { z } from 'zod';
import { CliError } from '../../../shared/domain/errors';
import { quote } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import { controlGuard } from '../../control/infrastructure/lock';
import { treeKey,type CopySource,type PassResult,type Tree } from '../domain/host';
import { volumeName } from '../domain/trees';
import { answer,bash,checkTrees,hostLock,locked,program,python,source as programSource } from './script';
import * as programs from './transfer-programs';

// The old VM serves its files read-only over the link; the new VM pulls them.
// No SSH key of one VM ever reaches the other, and the password is new each time.
const port = 8873;
const serverUnit = 'two-move-source.service', jobUnit = 'two-move-copy.service';
const runDir = '/run/2server-move', spool = '/var/tmp/2server-move';
// Each VM keeps its own: who owns the edge, and links an activation is swapping.
const edgeExcludes = ['/owner', '/current.next', '/current.restore', '/current.rollback', '/previous.*'];

const served = (trees: Tree[]) => checkTrees(trees).map(t => ({...t,
  module: `t${createHash('sha256').update(treeKey(t)).digest('hex').slice(0, 16)}`,
  exclude: t.kind === 'path' && t.name === '/opt/2server/edge' ? edgeExcludes : []}));
function checkAddress(address: string) {
  if (!isIPv4(address)) throw new CliError('E_FAILED', 'The link address is not an IPv4 address');
}

const stopServer = `systemctl stop ${serverUnit} 2>/dev/null || true
systemctl reset-failed ${serverUnit} 2>/dev/null || true
if systemctl is-active -q ${serverUnit}; then exit 1; fi
rm -rf ${runDir} ${spool}`;

// The password reaches its 0600 file through a shell builtin: in no argv, in no program.
async function serve<T>(old: Config, password: string, input: Record<string, unknown>): Promise<T> {
  return answer<T>(await locked(old, `${stopServer}
install -d -m 0700 ${runDir} ${runDir}/lists
(umask 077; printf 'move:%s\\n' ${quote(password)} > ${runDir}/secrets)
${controlGuard}
${program(programs.serve, {...input, port, runDir, spool, unit: serverUnit})}`));
}

// One transfer at a time, as a unit of its own: a later run stops whatever a
// killed one left, and reads of this VM do not wait for a long copy.
async function job<T>(to: Config, code: string, input: Record<string, unknown>, password?: string): Promise<T> {
  return answer<T>(await transferLock(to, `rm -rf ${runDir}
trap 'rm -rf ${runDir}' EXIT
install -d -m 0700 ${runDir}
${password ? `(umask 077; printf '%s\\n' ${quote(password)} > ${runDir}/password)` : ''}
cat > ${runDir}/job.py <<'PY_2SERVER_JOB'
${programSource(code, {...input, port, runDir})}
PY_2SERVER_JOB
systemd-run --unit=${jobUnit} --wait --pipe --collect --quiet --setenv=HOME=/root python3 ${runDir}/job.py &
job=$!
ticks=0
while kill -0 "$job" 2>/dev/null; do
  sleep 0.2
  ticks=$((ticks + 1))
  # Something on the wire now and then, so an idle connection is not cut.
  [ $((ticks % 150)) -ne 0 ] || printf . >&2
done
wait "$job"`));
}
const transferLock = (to: Config, body: string) => bash(to, `exec 8>/var/lock/2server-move-copy.lock
SECONDS=0
until flock -n 8; do
  systemctl stop ${jobUnit} 2>/dev/null || true
  [ "$SECONDS" -lt 600 ] || exit 75
  sleep 1
done
systemctl stop ${jobUnit} 2>/dev/null || true
systemctl reset-failed ${jobUnit} 2>/dev/null || true
${hostLock}
exec 9>&-
${body}`);

export async function startSource(old: Config, address: string, trees: Tree[]): Promise<CopySource> {
  checkAddress(address);
  const list = served(trees), password = randomBytes(32).toString('hex');
  try {
    const present = await serve<string[]>(old, password, {address, trees: list});
    return {address, password, trees: trees.filter(t => present.includes(treeKey(t)))};
  } catch (error) {
    // Nobody else holds this password: leave neither it nor a server behind.
    await stopSource(old).catch(() => {});
    throw error;
  }
}
export async function stopSource(old: Config): Promise<void> { // also removes its password and lists
  await locked(old, stopServer);
}

// Named volumes with the old driver, labels and name.
export async function ensureVolumes(old: Config, to: Config, names: string[]): Promise<void> {
  if (!names.length) return;
  if (names.some(n => !volumeName.test(n))) throw new CliError('E_FAILED', 'Invalid volume name');
  const volumes = await python(old, programs.readVolumes, names);
  await python(to, programs.createVolumes, volumes);
}

// A normal pass; with `since`, then a checksum pass over files whose ctime is newer.
export async function copyPass(old: Config, to: Config, source: CopySource, since?: string): Promise<PassResult> {
  checkAddress(source.address);
  if (!/^[a-f0-9]{64}$/.test(source.password)) throw new CliError('E_FAILED', 'Invalid copy password');
  const trees = served(source.trees);
  // The old VM's clock, read before any file: it is compared with ctime there.
  const {startedAt} = await python<{startedAt: string}>(old, programs.listChanged, {trees, runDir, unit: serverUnit,
    since: since ? Date.parse(z.string().datetime({offset: true}).parse(since)) / 1000 : null});
  const result = await job<Omit<PassResult, 'startedAt'>>(to, programs.transfer,
    {address: source.address, trees, compare: !!since}, source.password);
  return {startedAt, ...result};
}

const imageRef = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/;
function checkRefs(refs: string[]) {
  if (refs.some(r => !imageRef.test(r))) throw new CliError('E_FAILED', 'Invalid image reference');
}
export async function missingImages(to: Config, refs: string[]): Promise<string[]> {
  checkRefs(refs);
  return python<string[]>(to, programs.missingImages, refs);
}
export async function pullImage(to: Config, ref: string): Promise<void> { // E_IMAGE_PULL
  checkRefs([ref]);
  await job(to, programs.pull, {ref});
}
export async function sendImage(old: Config, to: Config, address: string, ref: string): Promise<void> {
  checkAddress(address);
  checkRefs([ref]);
  const password = randomBytes(32).toString('hex');
  try {
    await serve(old, password, {address, trees: [], image: ref});
    await job(to, programs.load, {address, ref, spool: `${spool}-in`}, password);
  } catch (error) {
    await stopSource(old).catch(() => {});
    throw error;
  }
  await stopSource(old);
}
