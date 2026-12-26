// `--if-plan` and `history` through the real CLI against a fake VM: its scripts
// run in local bash, and the registry's answer for a tag can be changed.
import { afterAll,beforeAll,describe,expect,test } from 'bun:test';
import { existsSync,readdirSync,readFileSync } from 'node:fs';
import { chmod,mkdir,mkdtemp,rm,symlink } from 'node:fs/promises';
import { hostname,tmpdir,userInfo } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/modules/config/application/config';

const root = new URL('..', import.meta.url).pathname;
const cli = join(root, 'src/cli.ts');
const conn = ['--ssh', 'operator@vm.example'];
const sha = (c: string) => `sha256:${c.repeat(64)}`;
const secret = 'canary-secret-value-91c4', envValue = 'canary-env-value-91c4';
let dir: string, vm: string, bin: string;

const app = (name: string, extra = '') => `apiVersion: 2server.app/v1\nkind: App\nmetadata: {name: ${name}}\nspec: {image: "registry.example.com/${name}:latest", port: 8080, memoryMb: 128, cpus: 0.25, env: {GREETING: ${envValue}}${extra}}\n`;

async function stub(name: string, body: string) {
  await Bun.write(join(bin, name), `#!/bin/sh\n${body}\n`);
  await chmod(join(bin, name), 0o755);
}
async function ask(args: string[], env: Record<string, string> = {}) {
  const base: Record<string, string | undefined> = {...process.env, HOME: dir, TWO_SERVER_SSH_MUX: '0', PATH: `${bin}:${process.env.PATH}`};
  // The machine that runs the tests may itself be an agent or CI.
  for (const marker of ['CLAUDECODE', 'GITHUB_ACTIONS', 'TWO_SERVER_ACTOR']) delete base[marker];
  const p = Bun.spawn([process.execPath, '--no-env-file', cli, ...args], {cwd: dir, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: {...base, ...env} as Record<string, string>});
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return {code, out, err};
}
async function json(args: string[], env?: Record<string, string>) {
  const result = await ask([...args, '--json'], env);
  return {...result, body: JSON.parse(result.out)};
}
async function done(args: string[], env?: Record<string, string>) {
  const result = await json(args, env);
  expect([result.code, result.body.error]).toEqual([0, undefined]);
  return result.body.data;
}
const moveTag = (digest: string) => Bun.write(join(dir, 'digest'), digest);
const current = () => JSON.parse(readFileSync(join(vm, 'control/current/snapshot.json'), 'utf8'));
const locked = () => existsSync(join(vm, 'control/lock'));
const records = () => Object.entries(current().state as Record<string, string>).filter(([path]) => path.startsWith('deployments/'))
  .map(([, text]) => JSON.parse(text)).sort((a, b) => a.appliedAt.localeCompare(b.appliedAt));
const rollouts = () => existsSync(join(dir, 'rollouts')) ? readFileSync(join(dir, 'rollouts'), 'utf8').length : 0;
const planned = async (file: string, verb = 'plan') => (await done([verb, '-f', file, ...conn])).planId as string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'two-plan-'));
  vm = join(dir, 'vm'); bin = join(dir, 'bin');
  for (const path of [vm, bin, join(vm, 'edge'), join(vm, 'edge/apps')]) await mkdir(path, {recursive: true, mode: 0o700});
  await moveTag(sha('a'));
  await stub('ssh', `exec ${process.execPath} ${join(dir, 'ssh.ts')} "$@"`);
  // Only the edge container exists, and a candidate answers its health probe.
  await stub('docker', `case "$1" in
pull) echo "Digest: $(cat ${join(dir, 'digest')})" ;;
inspect) [ "$2" = caddy ] || exit 1 ;;
run) case "$*" in *curlimages*) printf 200 ;; esac ;;
esac
exit 0`);
  // A rollout stops the previous generation after a drain, in the background:
  // not after the test, when the stubs are gone.
  await stub('sleep', 'exit 0');
  // macOS has no flock and calls GNU mv gmv; neither matters to what is tested.
  await stub('flock', 'exit 0');
  await Bun.write(join(dir, 'ssh.ts'), `import { appendFileSync, existsSync, unlinkSync } from 'node:fs';
const vm = ${JSON.stringify(vm)}, dir = ${JSON.stringify(dir)};
const command = process.argv.at(-1)!;
const input = new Uint8Array(await Bun.stdin.arrayBuffer());
const upload = command.includes('tar -xzf');
const script = upload ? '' : new TextDecoder().decode(input);
if (upload && existsSync(dir + '/fail-upload')) { unlinkSync(dir + '/fail-upload'); console.error('no space left on device'); process.exit(1); }
if (script.includes('2server-harden.lock') && existsSync(dir + '/fail-harden')) { console.error('sshd rejected the baseline'); process.exit(1); }
// A host cannot be hardened here: the baseline applies and its audit passes.
if (script.includes('2server-harden.lock')) process.exit(0);
if (script.includes('two_security_check')) { console.log('two_security_check{check="stub"} 1'); process.exit(0); }
if (script.includes('2server-app-api.lock')) {
  appendFileSync(dir + '/rollouts', '.');
  if (existsSync(dir + '/fail-rollout')) { console.error('no space left on device'); process.exit(1); }
}
const local = (text: string) => text.replace('test "$(id -u)" = 0', 'test "$(id -u)" = ${process.getuid!()}')
  .replaceAll('/opt/2server', vm).replaceAll('/var/lock', vm).replaceAll('mv -Tf', ${JSON.stringify(process.platform === 'darwin' ? 'gmv -Tf' : 'mv -Tf')});
// Two hours later, what a test has just made is old.
const clock = Number(process.env.VM_CLOCK ?? 0);
const p = upload
  ? Bun.spawn(['bash', '-c', local(command).replace(/^sudo -n /, '')], {stdin: new Blob([input]), stdout: 'inherit', stderr: 'inherit'})
  : Bun.spawn(['bash', '-se'], {stdin: new Blob([local(script).replaceAll('time.time()', '(time.time() + ' + clock + ')')]), stdout: 'inherit', stderr: 'inherit'});
process.exit(await p.exited);
`);
  await Bun.write(join(vm, 'edge/owner'), 'contract');
  await Bun.write(join(dir, 'api.yaml'), app('api'));
  await Bun.write(join(dir, 'web.yaml'), app('web'));
  await Bun.write(join(dir, 'cache.yaml'), 'apiVersion: 2server.app/v1\nkind: Service\nmetadata: {name: cache}\nspec: {image: "redis:8", memoryMb: 128, cpus: 0.25}\n');
  await Bun.write(join(dir, 'api.env'), `DB_PASSWORD=${secret}\n`);
  const base = await Bun.file(join(root, 'examples/server.json')).json();
  const config = configSchema.parse({...base, name: 'contract', apps: [], domains: [], extensions: {monitoring: false},
    ssh: {kind: 'ssh', host: 'vm.example', user: 'operator'}});
  const revision = crypto.randomUUID(), at = join(vm, 'control/revisions', revision);
  await mkdir(at, {recursive: true, mode: 0o700});
  for (const path of [join(vm, 'control'), join(vm, 'control/revisions')]) await chmod(path, 0o700);
  await Bun.write(join(at, 'snapshot.json'), JSON.stringify({version: 1, revision, config, env: {}, state: {}}), {mode: 0o600});
  for (const [path, mode] of [[at, 0o700], [join(at, 'snapshot.json'), 0o600]] as const) await chmod(path, mode);
  await symlink(`revisions/${revision}`, join(vm, 'control/current'));
});
afterAll(() => rm(dir, {recursive: true, force: true}));

// The tests share one server and run in this order.
describe('a reviewed plan', () => {
  test('plan names an id; the text prints its first 12 characters', async () => {
    const id = await planned('api.yaml');
    expect(id).toMatch(/^[a-f0-9]{64}$/);
    expect(await planned('api.yaml')).toBe(id);
    expect(await planned('api.yaml', 'deploy')).toBe(id);
    const text = await ask(['plan', '-f', 'api.yaml', ...conn]);
    expect(text.out).toContain(`\nPlan: ${id.slice(0, 12)}\n`);
    expect(records()).toEqual([]);
  }, 20_000);

  test('a tag that moved is refused: exit 3, no rollout, no revision, no record, no lock', async () => {
    const id = await planned('api.yaml');
    await moveTag(sha('b'));
    const before = current().revision;
    const refused = await json(['deploy', '-f', 'api.yaml', '--apply', '--if-plan', id, ...conn]);
    expect([refused.code, refused.body.error.code, refused.body.error.retryable]).toEqual([3, 'E_PLAN_CHANGED', false]);
    expect(refused.body.error.hint).toContain('plan -f api.yaml again, review it');
    expect(refused.out + refused.err).not.toContain(await planned('api.yaml'));
    expect([current().revision, rollouts(), records(), locked()]).toEqual([before, 0, [], false]);
    await moveTag(sha('a'));
  }, 20_000);

  test('another App in between does not matter; the reviewed plan is released once', async () => {
    const id = await planned('api.yaml');
    await done(['deploy', '-f', 'web.yaml', '--apply', ...conn]);
    await done(['deploy', '-f', 'api.yaml', '--apply', '--if-plan', id.slice(0, 12), ...conn]);
    expect(current().config.apps.map((a: {name: string}) => a.name).sort()).toEqual(['api', 'web']);
    // The server now runs it, so the same id approves nothing more.
    const again = await json(['apply', '-f', 'api.yaml', '--apply', '--if-plan', id, ...conn]);
    expect([again.code, again.body.error.code]).toEqual([3, 'E_PLAN_CHANGED']);
  }, 20_000);

  test('an --image the plan did not have, and a change to the same App, are refused', async () => {
    const id = await planned('api.yaml');
    const other = await json(['deploy', '-f', 'api.yaml', '--image', `registry.example.com/api@${sha('c')}`, '--apply', '--if-plan', id, ...conn]);
    expect(other.body.error.code).toBe('E_PLAN_CHANGED');
    await done(['scale', 'app', 'api', '--replicas', '2', '--apply', ...conn]);
    const stale = await json(['deploy', '-f', 'api.yaml', '--apply', '--if-plan', id, ...conn]);
    expect([stale.body.error.code, current().config.apps.find((a: {name: string}) => a.name === 'api').replicas]).toEqual(['E_PLAN_CHANGED', 2]);
  }, 20_000);

  test('a Service is compared with its resolved digest', async () => {
    const id = await planned('cache.yaml');
    await moveTag(sha('d'));
    const refused = await json(['deploy', '-f', 'cache.yaml', '--apply', '--if-plan', id, ...conn]);
    expect([refused.body.error.code, current().config.extensions.services.cache, locked()]).toEqual(['E_PLAN_CHANGED', undefined, false]);
    await moveTag(sha('a'));
    await done(['deploy', '-f', 'cache.yaml', '--apply', '--if-plan', id, ...conn]);
    expect(current().config.extensions.services.cache.image).toBe(`redis:8@${sha('a')}`);
  }, 20_000);

  test('delete has its own id; a deploy id does not approve it', async () => {
    const deploy = await planned('web.yaml'), removal = await planned('web.yaml', 'delete');
    expect(removal).not.toBe(deploy);
    const wrong = await json(['delete', '-f', 'web.yaml', '--apply', '--if-plan', deploy, ...conn]);
    expect([wrong.body.error.code, current().config.apps.length]).toEqual(['E_PLAN_CHANGED', 2]);
    expect(wrong.body.error.hint).toContain('delete -f web.yaml');
    await done(['delete', '-f', 'web.yaml', '--apply', '--if-plan', removal, ...conn]);
    expect(current().config.apps.map((a: {name: string}) => a.name)).toEqual(['api']);
  }, 20_000);

  const id = 'a'.repeat(12), only = 'applies to deploy, apply or delete -f FILE with --apply';
  test.each([
    ['without --apply', ['deploy', '-f', 'api.yaml', '--if-plan', id], only],
    ['on plan', ['plan', '-f', 'api.yaml', '--if-plan', id], only],
    ['on rollback', ['rollback', '-f', 'api.yaml', '--apply', '--if-plan', id], only],
    ['too short', ['deploy', '-f', 'api.yaml', '--apply', '--if-plan', 'a'.repeat(11)], 'at least its first 12 characters'],
    ['not an id', ['deploy', '-f', 'api.yaml', '--apply', '--if-plan', 'latest-plan-id'], 'at least its first 12 characters'],
    ['on a resource command', ['deploy', 'app', 'api', '--apply', '--if-plan', id], '--if-plan'],
    ['on a SootSource', ['deploy', '-f', 'slice.yaml', '--apply', '--if-plan', id], 'review a plan file'],
    ['on a source plan', ['deploy', '-f', 'soot.yaml', '--apply', '--if-plan', id], 'review a plan file'],
    ['on a provider template', ['deploy', '-f', 'mail.yaml', '--apply', '--if-plan', id], 'deploys through its provider'],
  ])('--if-plan %s is a usage error, never ignored', async (_name, args, message) => {
    await Bun.write(join(dir, 'slice.yaml'), 'apiVersion: 2server.app/v1\nkind: SootSource\nmetadata: {name: docs}\nspec: {runtime: assistant, bundle: "."}\n');
    if (args.includes('soot.yaml')) await done(['init', 'app', 'assistant', '--template', 'soot', '-o', 'soot.yaml']);
    if (args.includes('mail.yaml')) await done(['init', 'app', 'mail', '--template', 'email-routing', '-o', 'mail.yaml']);
    const before = current().revision;
    const result = await ask([...args, ...conn]);
    expect([result.code, current().revision]).toEqual([2, before]);
    expect(result.err).toContain(message);
  }, 20_000);
});

describe('history', () => {
  test('lists deploy, scale, delete, secrets and failures, newest first, with who and image', async () => {
    await done(['secret', 'set', '--app', 'api', '--env-file', 'api.env', '--apply', ...conn], {TWO_SERVER_ACTOR: 'release-bot'});
    await Bun.write(join(dir, 'fail-rollout'), '');
    const failed = await json(['deploy', '-f', 'api.yaml', '--apply', ...conn], {CLAUDECODE: '1'});
    await rm(join(dir, 'fail-rollout'));
    expect(failed.code).not.toBe(0);
    const before = current().revision;
    const {records: listed} = await done(['history', ...conn]);
    expect(current().revision).toBe(before);
    expect(listed.map((r: any) => [r.action, r.resource, r.ok])).toEqual([
      ['deploy', 'App/api', false], ['secret set', 'App/api', true], ['delete', 'App/web', true], ['deploy', 'Service/cache', true],
      ['scale', 'App/api', true], ['deploy', 'App/api', true], ['deploy', 'App/web', true]]);
    const who = {user: userInfo().username, host: hostname()};
    expect(listed[0]).toMatchObject({code: failed.body.error.code, by: {...who, agent: 'claude-code'}, image: 'registry.example.com/api:latest'});
    expect(listed[1].by).toEqual({...who, agent: 'release-bot'});
    expect(listed[2]).toMatchObject({by: who, image: null});
    expect(listed[4].image).toBe(`registry.example.com/api@${sha('a')}`);
    expect(listed[6].image).toBe(`registry.example.com/web@${sha('a')}`);

    const text = await ask(['history', '--app', 'api', '--limit', '2', ...conn]);
    expect([text.code, text.out.trim().split('\n').length]).toEqual([0, 3]);
    expect(text.out).toContain('secret set');
    expect(text.out).toContain('(release-bot)');
    expect(text.out).not.toContain('App/web');
    const all = await ask(['history', ...conn, '--json']);
    for (const value of [secret, envValue]) expect(all.out + all.err + text.out).not.toContain(value);
  }, 20_000);

  test('a record holds no more than a file deploy did, and none of a secret', () => {
    const [web] = records();
    expect(Object.keys(web).sort()).toEqual(['action', 'appliedAt', 'appliedConfig', 'by', 'configPath', 'document', 'ok', 'requestedImage', 'resolvedImage', 'resource']);
    for (const record of records()) expect(JSON.stringify(record)).not.toContain(secret);
    // A failed deploy and a command without a file record no configuration.
    for (const record of records().filter(r => !r.ok || !r.configPath)) expect(JSON.stringify(record)).not.toContain(envValue);
  });

  test('a failed restore and harden record a code; a refused publish records nothing', async () => {
    await stub('age', 'cat "$4"');
    await Bun.write(join(dir, 'backup.json'), JSON.stringify(current()));
    await Bun.write(join(dir, 'server.json'), JSON.stringify(current().config));
    const restore = ['server', 'restore', '-f', 'server.json', '--backup', 'backup.json', '--backup-identity', 'key', '--apply', '--replace', 'contract'];
    // As setup writes it: `publish` reads the revision from the line after.
    await Bun.write(join(vm, 'edge/owner'), 'contract\n');
    const before = records().length;
    const last = () => { const {action, ok, code} = records().at(-1)!; return [action, ok, code]; };

    const refused = await json(['server', 'publish', '-f', 'server.json', '--apply']);
    console.log(refused.body.error, records().at(-1));
    expect([refused.body.error.message.includes('already has control state'), records().length]).toEqual([true, before]);

    await Bun.write(join(dir, 'fail-upload'), '');
    const failed = await json(restore);
    expect([failed.code !== 0, records().length, last(), locked()]).toEqual([true, before + 1, ['server restore', false, failed.body.error.code], false]);

    await Bun.write(join(dir, 'fail-harden'), '');
    const hardened = await json(['server', 'harden', '--apply', ...conn]);
    expect([hardened.code !== 0, records().length, last(), locked()]).toEqual([true, before + 2, ['server harden', false, hardened.body.error.code], false]);
    expect(JSON.stringify(records())).not.toContain('sshd');
    await rm(join(dir, 'fail-harden'));
    expect((await json(['server', 'harden', '--apply', ...conn])).code).toBe(0);
    expect([records().length, last(), locked()]).toEqual([before + 3, ['server harden', true, undefined], false]);
    // An audit changes nothing.
    await ask(['server', 'harden', ...conn]);
    expect(records().length).toBe(before + 3);
  }, 40_000);

  test('server cleanup lists, then removes every old revision and release and records it', async () => {
    const old = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const revisions = join(vm, 'control/revisions'), releases = join(vm, 'apps/gone/releases');
    // Nothing is old yet on this VM: a cleanup never touches the last hour.
    expect((await done(['server', 'cleanup', ...conn])).entries).toBe(0);
    for (let n = 0; n < 70; n++) await Bun.write(join(revisions, old(n), 'snapshot.json'), '{}');
    for (let n = 0; n < 7; n++) await Bun.write(join(releases, old(n), 'app.env'), 'x');
    const env = {VM_CLOCK: '7200'}, before = records().length, revision = current().revision;
    const listed = await done(['server', 'cleanup', ...conn], env);
    expect([listed.applied, records().length, current().revision, readdirSync(releases).length, locked()]).toEqual([false, before, revision, 7, false]);
    const text = await ask(['server', 'cleanup', ...conn], env);
    expect(text.out).toContain('Pass --apply to remove them.');
    const cleaned = await done(['server', 'cleanup', '--apply', ...conn], env);
    expect([cleaned.applied, cleaned.entries]).toEqual([true, listed.entries]);
    expect([readdirSync(releases).length, readdirSync(revisions).length <= 22, locked()]).toEqual([5, true, false]);
    const {action, resource, ok} = records().at(-1)!;
    expect([records().length, action, resource, ok]).toEqual([before + 1, 'server cleanup', 'server', true]);
  }, 40_000);

  test('bad arguments are refused', async () => {
    for (const args of [['--limit', '0'], ['--limit', '51'], ['--app', 'No Such'], ['--apply'], ['extra']])
      expect([args, (await ask(['history', ...args, ...conn])).code]).toEqual([args, 2]);
  }, 20_000);
});
