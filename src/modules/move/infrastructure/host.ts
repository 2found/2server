import { z } from 'zod';
import { CliError } from '../../../shared/domain/errors';
import { CommandError,connectionLost,hold,quote,ssh } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import { controlGuard,controlRoot,lockOperator } from '../../control/infrastructure/lock';
import type { MoveUnit } from '../../extensions/domain/move';
import type { HostState,Lease,Tree,TreeUse,UnitLoss } from '../domain/host';
import { journalSchema,originSchema,type MoveJournal,type MoveOrigin } from '../domain/journal';
import * as programs from './host-programs';
import { checkTrees,locked,python } from './script';

type RawState = Omit<HostState, 'journal' | 'origin'> & {journal: string | null; origin: string | null};

function stored<T>(schema: z.ZodType<T>, text: string | null, what: string): T | undefined {
  if (text === null) return undefined;
  try { return schema.parse(JSON.parse(text)); }
  catch { throw new CliError('E_FAILED', `The ${what} on the VM is unreadable; inspect ${controlRoot}`); }
}

// An SSH user without passwordless sudo is a finding the preview reports, not a failure.
async function unprivileged(host: Config): Promise<HostState | undefined> {
  const out = await ssh(host, 'sudo -n true >/dev/null 2>&1 && echo root || echo noroot; . /etc/os-release; echo "$ID-$VERSION_ID"; echo "${NAME%% *} $VERSION_ID"; uname -m');
  const [root, os = '', osName = '', arch = ''] = out.trim().split('\n');
  return root === 'noroot' ? {root: false, os, osName, arch, control: 'none', containers: []} : undefined;
}

// Every reader and writer waits for a script a killed CLI may have left running.
export async function readHost(host: Config): Promise<HostState> {
  let raw: RawState;
  try { raw = await python<RawState>(host, programs.readState, {edge: host.edge?.container ?? null}); }
  catch (error) {
    if (!(error instanceof CommandError) || connectionLost(error)) throw error;
    const state = await unprivileged(host);
    if (state) return state;
    throw error;
  }
  const {journal, origin, ...state} = raw;
  const read = {journal: stored(journalSchema, journal, 'move journal'), origin: stored(originSchema, origin, 'move origin')};
  return {...state, ...(read.journal ? {journal: read.journal} : {}), ...(read.origin ? {origin: read.origin} : {})};
}

// Upload plus rename under the control mutex. `create` refuses while another open journal exists (E_MOVE_INCOMPLETE).
export async function writeJournal(old: Config, journal: MoveJournal, create = false): Promise<void> {
  const text = JSON.stringify(journalSchema.parse(journal));
  await python(old, programs.writeJournal, {text, id: journal.id, create});
}

const script = z.string();
const unitSchema: z.ZodType<MoveUnit> = z.object({
  name: z.string(), kind: z.enum(['app', 'template', 'service']), start: z.enum(['before-open', 'after-open']),
  paths: z.array(z.string()), volumes: z.array(z.string()), timers: z.array(z.string()),
  images: z.array(z.object({ref: z.string(), local: z.boolean()}).strict()),
  scripts: z.object({settle: script.optional(), stop: script, resume: script, start: script,
    open: script.optional(), facts: script.optional(), verify: script}).strict(),
}).strict();

export async function writeUnits(old: Config, units: MoveUnit[]): Promise<void> {
  await python(old, programs.writeControlFile, {file: 'move-units.json', text: JSON.stringify(z.array(unitSchema).parse(units))});
}
export async function readUnits(old: Config): Promise<MoveUnit[]> {
  return stored(z.array(unitSchema), await python<string>(old, programs.readUnits), 'saved move units')!;
}
export async function writeOrigin(to: Config, origin: MoveOrigin): Promise<void> {
  await python(to, programs.writeControlFile, {file: 'move-origin.json', text: JSON.stringify(originSchema.parse(origin))});
}
export async function removeOrigin(to: Config): Promise<void> {
  await python(to, programs.removeControlFile, {file: 'move-origin.json'});
}

const printable = z.string().max(256).regex(/^[^\x00-\x1f\x7f]*$/).catch('unknown');
const holderSchema = z.object({operator: printable, host: printable, pid: z.number().int().catch(0), time: printable});

function busyLease(line: string): CliError {
  let value: unknown;
  try { value = JSON.parse(line.slice('busy '.length)); } catch { value = undefined; }
  const owner = holderSchema.safeParse(value).data;
  return new CliError('E_LOCKED', `Another server move command is running on this server${owner ? ` (${owner.operator}@${owner.host} pid ${owner.pid}, since ${owner.time})` : ''}`,
    {exit: 3, retryable: true, details: owner ?? {}});
}

// One process drives a move. The kernel frees it when that process or its SSH ends. Busy → E_LOCKED with the owner.
export async function takeLease(old: Config): Promise<Lease> {
  const {operator, host, pid} = lockOperator('server move');
  const owner = JSON.stringify({operator, host, pid, time: new Date().toISOString()});
  const file = `${controlRoot}/move.flock`;
  // Opened without truncating: a second caller must still read who holds it.
  const lease = await hold(old, `${controlGuard}
umask 077
mkdir -p ${controlRoot}
chmod 700 ${controlRoot}
exec 7<>${file}
if ! flock -n 7; then printf 'busy %s\\n' "$(head -c 1024 ${file})"; exit 0; fi
printf '%s\\n' ${quote(owner)} > ${file}
echo held
exec cat >/dev/null`);
  if (lease.line !== 'held') {
    await lease.end();
    throw busyLease(lease.line);
  }
  return {alive: lease.alive, end: lease.end};
}

// Without `sizes` only what exists is answered, which costs nothing while visitors wait.
export async function measureTrees(host: Config, trees: Tree[], sizes = true): Promise<TreeUse[]> {
  return python<TreeUse[]>(host, programs.measure, {trees: checkTrees(trees), sizes});
}
export async function missingMounts(host: Config, mountPaths: string[]): Promise<string[]> {
  return python<string[]>(host, `done([p for p in ARG if p not in mounts()])`, mountPaths);
}
export async function installPackages(host: Config): Promise<void> { // rsync, wireguard-tools
  await locked(host, `if ! command -v rsync >/dev/null || ! command -v wg >/dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get -o DPkg::Lock::Timeout=120 update -qq >&2
  apt-get -o DPkg::Lock::Timeout=120 install -y -qq --no-install-recommends --no-upgrade rsync wireguard-tools >&2
fi`);
}
export async function copyRegistryLogins(old: Config, to: Config): Promise<string[]> { // registry hosts; new VM's own logins win
  const logins = await python(old, programs.readLogins);
  return python<string[]>(to, programs.mergeLogins, logins);
}

// Runs one unit script as root under `set -Eeuo pipefail`; returns stdout. Failure names `what`, never the script or its output.
export async function runUnitScript(host: Config, what: string, script: string): Promise<string> {
  const end = `TWO_UNIT_${crypto.randomUUID().replaceAll('-', '')}`;
  // A child shell without the lock: anything the unit leaves running must not keep it.
  try {
    return await locked(host, `bash -s 9>&- <<'${end}' || exit 1
set -Eeuo pipefail
{
:
${script}
} </dev/null
${end}`);
  } catch (error) {
    if (!(error instanceof CommandError) || connectionLost(error)) throw error;
    throw new CliError('E_FAILED', `${what} failed on the VM`);
  }
}

export async function setTimers(host: Config, timers: string[], on: boolean): Promise<void> {
  if (!timers.length) return;
  const names = timers.map(t => t.endsWith('.timer') ? t : `${t}.timer`);
  if (names.some(n => !/^[a-zA-Z0-9_][a-zA-Z0-9@_.:\\-]*$/.test(n))) throw new CliError('E_FAILED', 'A unit names an invalid timer');
  // A job the timer already started would keep writing while the data is copied.
  await locked(host, on
    ? `systemctl daemon-reload
systemctl enable -q --now ${names.map(quote).join(' ')}`
    : `for timer in ${names.map(quote).join(' ')}; do
  [ "$(systemctl show -p LoadState --value "$timer")" != not-found ] || continue
  job=$(systemctl show -p Unit --value "$timer")
  systemctl disable -q --now "$timer"
  [ -z "$job" ] || systemctl stop "$job"
done`);
}

// Files changed since the switch, per unit.
export async function changedSince(to: Config, units: MoveUnit[], since: string): Promise<UnitLoss[]> {
  const list = units.map(u => ({unit: u.name, trees: checkTrees([
    ...u.paths.map(name => ({kind: 'path' as const, name})), ...u.volumes.map(name => ({kind: 'volume' as const, name})),
  ])}));
  return python<UnitLoss[]>(to, programs.changed, {units: list, since: Date.parse(z.string().datetime({offset: true}).parse(since)) / 1000});
}

// Every host answers 503 with the marker header from the edge on this VM itself.
export async function edgeAnswersMarker(to: Config, hosts: string[], marker: string): Promise<void> {
  if (!/^[a-f0-9]{8,64}$/.test(marker) || hosts.some(h => !/^(\*\.)?[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(h)))
    throw new CliError('E_FAILED', 'Invalid host or marker');
  if (!hosts.length) return;
  // A site that requires a client certificate refuses a probe without it.
  const pulls = (to.domains ?? []).filter(d => d.originPull);
  const present = !pulls.length ? '' : `
  client=()
  case "$host" in
${pulls.map(d => `    ${d.hosts.map(quote).join('|')}) client=(--cert /opt/2server/edge/current/tls/${d.name}/client.pem --key /opt/2server/edge/current/tls/${d.name}/client-key.pem) ;;`).join('\n')}
  esac`;
  // The edge reloads in the background, so each host gets a few seconds to change.
  const out = await locked(to, `for host in ${hosts.map(h => quote(h.replace('*', 'two-probe'))).join(' ')}; do
  end=$((SECONDS + 20))${present}
  until reply=$(curl -sk --max-time 5 ${pulls.length ? '${client[@]+"${client[@]}"} ' : ''}-o /dev/null -D - --resolve "$host:443:127.0.0.1" "https://$host/" | tr -d '\\r') \\
    && grep -qE '^HTTP/[0-9.]+ 503' <<< "$reply" && grep -qiE '^x-2server-maintenance: *${marker}$' <<< "$reply"; do
    [ "$SECONDS" -lt "$end" ] || { echo "$host"; exit 0; }
    sleep 0.3
  done
done`);
  const failed = out.trim();
  if (failed) throw new CliError('E_FAILED', `The edge on the new VM does not answer 503 with this move's marker for ${failed}`);
}
