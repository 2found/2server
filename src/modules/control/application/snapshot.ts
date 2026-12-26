import { portableStatePolicy } from "./state-policy";
import { z } from 'zod';
import { CliError } from '../../../shared/domain/errors';
import { name } from '../../../shared/domain/schema';
import { lostCause,quote,vmReason } from '../../../shared/infrastructure/process';
import { sshSchema } from '../../server/domain/schema';
import { configSchema,type Config } from '../../config/application/config';
import { mergeControl } from '../domain/merge';
import { envSchema,secretKeys } from "../domain/secrets";
import { controlGuard,controlLockScript,controlMutex,controlRoot,lockOperator } from '../infrastructure/lock';
import { controlRetention } from '../infrastructure/retention';
import { keptLockHint,lockConflict } from './lock-conflict';
import { controlOperations } from "./operations";
import { guard,settle,type Guard } from '../../../shared/infrastructure/interrupt';
import { registerApps,registerSecrets } from '../../../shared/infrastructure/redact';
import { isTransportError } from '../../../shared/infrastructure/causes';
import { coded,usageError } from '../../../shared/domain/codes';
// One control record per VM, matching the existing single edge owner contract.
const id = z.string().uuid();
const snapshotSchema = z.object({
  version: z.literal(1), revision: id, config: configSchema,
  env: envSchema, appSecrets: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),envSchema).optional(), state: z.record(portableStatePolicy().schema, z.string().max(1024 * 1024)),
}).strict();
export type Snapshot = z.infer<typeof snapshotSchema>;
// What a master move leaves in control/current on the old VM. Older CLIs refuse
// the unknown `moved`; this one says where the server went. Every value that
// reaches a message is constrained here.
export const tombstoneSchema = z.object({
  version: z.literal(1), revision: id,
  config: z.object({version: z.literal(1), name, ssh: sshSchema, edge: configSchema.shape.edge}).strict(),
  env: z.object({}).strict(), state: z.object({}).strict(),
  moved: z.object({
    id,
    to: z.object({ssh: sshSchema, address: z.string().max(253).regex(/^[a-zA-Z0-9][a-zA-Z0-9.:-]*$/).optional()}).strict(),
    at: z.string().datetime({offset: true}),
    open: z.literal(true).optional(),
  }).strict(),
}).strict();
export type Tombstone = z.infer<typeof tombstoneSchema>;
function movedError({config, moved}: Tombstone): CliError {
  const to = moved.to.ssh;
  const address = moved.to.address ?? (to.kind === 'ssh' ? to.host : to.instance);
  const hint = !moved.open ? '2srv server move status'
    : to.kind === 'ssh' ? `Run: 2srv connect --ssh ${to.user}@${to.host}${to.port === 22 ? '' : ` --port ${to.port}`}`
    : `Run: 2srv connect --connection FILE (FILE: kind gcp, instance ${to.instance}, project ${to.project}, zone ${to.zone}${to.iap ? '' : ', iap false'})`;
  return new CliError('E_SERVER_MOVED', `${config.name} ${moved.open ? 'moved to' : 'is being moved to'} ${address} on ${moved.at}; this VM is locked`, {exit: 3, hint});
}
// Field names a newer CLI added, for the upgrade hint. Only schema-shaped path
// segments are named; anything else in an untrusted snapshot stays unprinted.
const fieldName = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
function newerFields(error: z.ZodError): string[] | undefined {
  const fields: string[] = [];
  const add = (path: string[]) => {
    if (path.every(part => fieldName.test(part) || /^\d{1,4}$/.test(part))) fields.push(path.join('.'));
  };
  for (const issue of error.issues) {
    // A field this release parses but refuses was also written by a newer CLI.
    if (issue.code === 'custom' && issue.message.endsWith('is not available in this version')) add(issue.path.map(String));
    else if (issue.code !== 'unrecognized_keys') return undefined;
    else for (const key of issue.keys) add([...issue.path.map(String), key]);
  }
  return fields;
}
export function validateSnapshot(raw: string): Snapshot {
  if (Buffer.byteLength(raw) > 8 * 1024 * 1024) throw new Error('Server configuration exceeds 8 MiB');
  let parsed: ReturnType<typeof snapshotSchema.safeParse>;
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { throw new Error('Invalid server control snapshot; no values logged'); }
  // A tombstone answers before strict parsing, which would only call it newer.
  if (value && typeof value === 'object' && 'moved' in value) {
    const tombstone = tombstoneSchema.safeParse(value);
    if (!tombstone.success) throw new Error('Invalid server control snapshot; no values logged');
    throw movedError(tombstone.data);
  }
  try { parsed = snapshotSchema.safeParse(value); }
  catch { throw new Error('Invalid server control snapshot; no values logged'); }
  // The schema stays strict: an older CLI that dropped unknown fields would
  // write the snapshot back without a newer CLI's settings.
  if (!parsed.success) {
    const fields = newerFields(parsed.error);
    if (fields) throw coded('E_CLI_TOO_OLD', `Invalid server control snapshot: a newer 2server CLI wrote fields this CLI does not know${fields.length ? ` (${fields.slice(0, 5).join(', ')}${fields.length > 5 ? ', …' : ''})` : ''}. Upgrade this CLI to the version that last changed the server (npm install -g @2server/cli@latest); no values logged`);
    throw new Error('Invalid server control snapshot; no values logged');
  }
  try { secretKeys(parsed.data.config); } // Stored secrets may outlive the checkout that references them.
  catch { throw new Error('Invalid server control snapshot; no values logged'); }
  registerSecrets(Object.values(parsed.data.env));
  registerApps(parsed.data.appSecrets ?? {}, parsed.data.config.apps.filter(a => a.compose).map(a => a.name));
  return parsed.data;
}
// The lock is intentionally persistent if the operator dies or SSH is lost.
// Never time-expire it while a Cloudflare/deployment request may still be active.
// Process-local timing only; reservation ownership remains exclusively on the VM.
const heldLocks = new Map<string,{started:number;operation:string;resources:string[]}>();
// TWO_SERVER_LOCK_WAIT: seconds a scoped mutation waits for a conflicting
// reservation before failing. Unset or 0 keeps the immediate failure.
export function lockWaitMs(value = process.env.TWO_SERVER_LOCK_WAIT): number {
  if (value === undefined || value.trim() === '') return 0;
  if (!/^\d{1,4}$/.test(value.trim()) || Number(value) > 3600) throw usageError('TWO_SERVER_LOCK_WAIT must be whole seconds from 0 to 3600');
  return Number(value) * 1000;
}
// A caller that kept its token (a resumed move) gets its own reservation back.
export async function acquire(c: Config, operation: string, resources = ['server'], waitMs = 0, token: string = crypto.randomUUID()) {
  const started = performance.now();
  let reported = false, attempt = 0;
  for (;;) {
    let result: {error?:unknown;lock?:unknown};
    try {
      // A signal waits for the answer, so it knows whether there is a lock to give back.
      const output = await settle(async () => {
        const answered = await controlOperations.remote(c, controlLockScript(c, 'acquire', {token, resources, operator: lockOperator(operation)}));
        // Noted here: a signal leaves this flow before it reads the answer.
        if (!answered.trim()) heldLocks.set(token,{started:performance.now(),operation,resources:[...resources]});
        return answered;
      }, 15_000);
      result = output.trim() ? JSON.parse(output) : {};
      if (output.trim() && (!result || result.error !== 'Resource is locked')) throw new Error('Invalid lock response');
    } catch (error) {
      controlOperations.lockEvent({event:'acquire-failed',operation,resources,waitMs:Math.round(performance.now()-started)});
      if (isTransportError(error)) throw error;
      throw new Error(`Cannot acquire VM control lock for ${resources.join(', ')}: SSH, ownership or control response failed; run server lock to inspect before retrying${vmReason(error)}`, lostCause(error));
    }
    const elapsed = performance.now()-started;
    if (!result.error) {
      controlOperations.lockEvent({event:'acquired',operation,resources,waitMs:Math.round(elapsed)});
      return token;
    }
    const exhausted = elapsed >= waitMs;
    const conflict = lockConflict(result.lock, resources, Math.round(elapsed));
    if (!reported || exhausted) {
      controlOperations.lockEvent({event:exhausted?'blocked':'waiting',operation,resources,waitMs:Math.round(elapsed),blocker:conflict.blocker});
      reported = true;
    }
    if (exhausted) throw conflict.error;
    // Each poll is a remote control step: back off from 250ms to 2s so a long
    // wait does not keep the VM busy answering it.
    await Bun.sleep(Math.min(Math.min(2000, 250 * 2 ** Math.min(attempt++, 3)), waitMs-elapsed));
  }
}
// What `token` was granted by this process; none when it got no lock.
export const lockResources = (token: string) => heldLocks.get(token)?.resources;
export async function release(c: Config, token: string) {
  const held = heldLocks.get(token);
  try {
    await controlOperations.remote(c, controlLockScript(c, 'release', {token}));
  } catch (error) {
    if(held)controlOperations.lockEvent({event:'release-failed',operation:held.operation,resources:held.resources,heldMs:Math.round(performance.now()-held.started)});
    throw new Error(`VM control lock release failed; run server lock to inspect ownership${vmReason(error)}`, lostCause(error));
  } finally {
    heldLocks.delete(token);
  }
  if(held)controlOperations.lockEvent({event:'released',operation:held.operation,resources:held.resources,heldMs:Math.round(performance.now()-held.started)});
}
// Releases whatever `token` holds; one that never got a lock is not an error.
export async function giveBack(c: Config, token: string) {
  await controlOperations.remote(c, controlLockScript(c, 'release', {token, ifHeld: true}));
  heldLocks.delete(token);
}
// Tells the signal handler about one reservation. Call `saved` once the work it
// covers is done, and `drop` when the lock has been released.
export function lockGuard(c: Config, token: string, hint?: () => string, record?: Guard['record']) {
  let done = false;
  const drop = guard({release: () => giveBack(c, token), done: () => done, next: hint ?? (() => keptLockHint()), record});
  return {saved: () => { done = true; }, drop};
}
// Runs `fn` under the VM lock. A signal at any moment finds the guard in place:
// it is set before the lock is asked for and dropped after it was given back.
export async function withReservation<T>(c: Config, operation: string, hint: () => string,
  fn: (token: string, held: {saved: () => void}) => Promise<T>,
  record?: (token: string, code: string) => Promise<void>): Promise<T> {
  const token = crypto.randomUUID(), held = lockGuard(c, token, hint, record && (code => record(token, code)));
  try {
    await acquire(c, operation, ['server'], 0, token);
    try { return await fn(token, held); }
    finally { await release(c, token); }
  } finally { held.drop(); }
}
// `target` is a Python expression naming the revision, relative to the control root.
async function readRevision(c: Config, target: string, ownerCheck = '', verifyOwner = false) {
  let raw: string;
  try { raw = await controlOperations.remote(c, `${controlGuard}
${ownerCheck}
python3 - <<'PY_PRIVATE_SNAPSHOT'
import os, stat, re, json
from pathlib import Path
root = Path('${controlRoot}')
target = ${target}
if not re.fullmatch(r'revisions/[a-f0-9-]{36}', target):
    raise RuntimeError('Invalid control revision')
for path in [root, root / 'revisions', root / target, root / target / 'snapshot.json']:
    s = path.lstat()
    expected = stat.S_ISREG if path.name == 'snapshot.json' else stat.S_ISDIR
    if not expected(s.st_mode) or s.st_uid != os.geteuid() or s.st_mode & 0o077:
        raise RuntimeError('Control state must be root-only')
text = (root / target / 'snapshot.json').read_text()
${verifyOwner ? `# The owner must be the server the snapshot names; a moved one says where it went.
try:
    value = json.loads(text)
    named = None if 'moved' in value else value['config']['name']
except (ValueError, KeyError, TypeError):
    named = None
owner = Path('/opt/2server/edge/owner')
if isinstance(named, str) and owner.is_file() and owner.read_text().rstrip(chr(10)) != named:
    raise RuntimeError('Server ownership mismatch')
` : ''}print(text)
PY_PRIVATE_SNAPSHOT`); }
  catch (error) {
    if (isTransportError(error)) throw error;
    throw new Error(`Cannot read VM control config; check sudo/SSH, root ownership and permissions, or run server publish once from the original machine${vmReason(error)}`, lostCause(error));
  }
  return validateSnapshot(raw);
}
// `verifyOwner` checks the owner against the name in the snapshot, for a caller
// that does not know the server's name yet.
export async function fetchSnapshot(c: Config, {verifyOwner = false} = {}) {
  return readRevision(c, "os.readlink(root / 'current')",
    c.name ? `if test -f /opt/2server/edge/owner; then test "$(cat /opt/2server/edge/owner)" = ${quote(c.name)}; fi` : '', verifyOwner);
}
// A named revision, without the owner check: a fenced VM's owner is not its name.
export async function fetchRevision(c: Config, revision: string) {
  return readRevision(c, `'revisions/${id.parse(revision)}'`);
}
// A signal waits for a save to end.
export async function storeSnapshot(c: Config, s: Snapshot, token: string, previous?: string, scoped = false, extraTokens: string[] = []): Promise<boolean> {
  return settle(() => writeSnapshot(c, s, token, previous, scoped, extraTokens));
}
async function writeSnapshot(c: Config, s: Snapshot, token: string, previous: string | undefined, scoped: boolean, extraTokens: string[]): Promise<boolean> {
  // Validate before uploading anything; errors must not print secret values.
  validateSnapshot(JSON.stringify(s));
  const target = `${controlRoot}/revisions/${s.revision}`;
  const portable = structuredClone(s);
  if (portable.config.ssh.kind === 'ssh') delete portable.config.ssh.identityFile;
  await controlOperations.upload(c, {
    'snapshot.json': JSON.stringify(portable),
    'server.json': JSON.stringify(portable.config, null, 2) + '\n',
    '.env': '# Managed by 2server; update with server env, never source in a shell.\n' +
      Object.entries(s.env).map(([k,v]) => `${k}=${JSON.stringify(v)}`).join('\n') + '\n',
  }, target);
  const result = await controlOperations.remote(c, controlMutex(`set -euo pipefail
umask 077
test "$(cat ${controlRoot}/lock/${scoped ? `${id.parse(token)}/` : ''}token)" = ${quote(token)}
${extraTokens.map(t=>`test "$(cat ${controlRoot}/lock/${id.parse(t)}/token)" = ${quote(t)}`).join('\n')}
${previous ? `if test "$(readlink ${controlRoot}/current)" != revisions/${id.parse(previous)}; then
  # This upload lost the race and holds secrets nobody will read.
  test "$(readlink ${controlRoot}/current)" = revisions/${s.revision} || rm -rf -- ${target} || true
  echo conflict; exit 0
fi` : `test ! -e ${controlRoot}/current`}
chmod 700 ${target}
chmod 600 ${target}/snapshot.json ${target}/server.json ${target}/.env
ln -s revisions/${s.revision} ${controlRoot}/next-${s.revision}
mv -Tf ${controlRoot}/next-${s.revision} ${controlRoot}/current
{
${controlRetention()}
} 2>&1`));
  const lines = result.trim().split('\n');
  if (lines.includes('conflict')) return false;
  for (const line of lines) if (line.startsWith('warning: ')) console.warn(line);
  return true;
}
export async function commitSnapshot(c:Config, base:Snapshot, next:Snapshot, token:string, scoped:boolean, extraTokens:string[] = []) {
  return settle(async () => {
    for (let attempt=0; attempt<20; attempt++) {
      const current = await fetchSnapshot(c);
      const merged = mergeControl(base,next,current);
      merged.revision = crypto.randomUUID();
      if (await storeSnapshot(c,merged,token,current.revision,scoped,extraTokens)) return;
    }
    throw new Error('Control snapshot remained busy; private recovery required');
  });
}
