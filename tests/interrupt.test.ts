// Signals against the real launcher and CLI, with a fake VM behind ssh: its
// scripts run in local bash, and a test can pause any kind of step and send a
// signal while the CLI waits for it.
import { afterAll,afterEach,beforeAll,describe,expect,test } from 'bun:test';
import { existsSync,readFileSync,readdirSync,statSync } from 'node:fs';
import { chmod,mkdir,mkdtemp,rm,symlink } from 'node:fs/promises';
import { hostname,tmpdir,userInfo } from 'node:os';
import { dirname,join } from 'node:path';
import { configSchema } from '../src/modules/config/application/config';
import { trackChild,within } from '../src/shared/infrastructure/interrupt';

const root = new URL('..', import.meta.url).pathname;
const cli = join(root, 'src/cli.ts'), launcher = join(root, 'bin/2server.cjs');
const conn = ['--ssh', 'operator@vm.example'];
const digest = `sha256:${'a'.repeat(64)}`;
const key = 'FAKE-TLS-KEY-7f3a', secret = 'canary-secret-value-7f3a';
let dir: string, vm: string, bin: string, tmp: string, gates: string;
const running = new Set<{pid: number; kill(signal?: number | NodeJS.Signals): void; exited: Promise<number>}>();

async function stub(name: string, body: string) {
  await Bun.write(join(bin, name), `#!/bin/sh\n${body}\n`);
  await chmod(join(bin, name), 0o755);
}
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'two-signal-'));
  [vm, bin, tmp, gates] = ['vm', 'bin', 'tmp', 'gates'].map(name => join(dir, name)) as [string, string, string, string];
  for (const path of [vm, bin, tmp, gates, join(vm, 'edge')]) await mkdir(path, {recursive: true, mode: 0o700});
  await stub('ssh', `exec ${process.execPath} ${join(dir, 'ssh.ts')} "$@"`);
  await stub('docker', `case "$1" in pull) echo "Digest: ${digest}";; esac; exit 0`);
  // macOS has no flock and calls GNU mv gmv; neither matters to what is tested.
  await stub('flock', 'exit 0');
  await Bun.write(join(dir, 'ssh.ts'), `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const vm = ${JSON.stringify(vm)}, gates = ${JSON.stringify(gates)};
const command = process.argv.at(-1)!;
const input = new Uint8Array(await Bun.stdin.arrayBuffer());
const upload = command.includes('tar -xzf');
let script = upload ? '' : new TextDecoder().decode(input);
const payload = script.match(/b64decode\\('([A-Za-z0-9+/=]+)'\\)/)?.[1];
const kind = upload ? 'upload' : payload ? JSON.parse(atob(payload)).action
  : script.includes('PY_PRIVATE_SNAPSHOT') ? 'snapshot' : script.includes('ln -s revisions/') ? 'commit'
  : script.includes('2server-app-api.lock') ? 'rollout' : script.includes("'docker','pull'") || script.includes('docker pull') ? 'pull' : 'other';
appendFileSync(gates + '/calls', kind + '\\n');
if (existsSync(gates + '/block-' + kind)) {
  writeFileSync(gates + '/blocked-' + kind, String(process.pid));
  while (existsSync(gates + '/block-' + kind)) await Bun.sleep(10);
}
if (existsSync(gates + '/fail-' + kind)) { console.error('no space left on device'); process.exit(1); }
const local = (text: string) => text.replace('test "$(id -u)" = 0', 'test "$(id -u)" = ${process.getuid!()}')
  .replaceAll('/opt/2server', vm).replaceAll('/var/lock', vm).replaceAll('mv -Tf', ${JSON.stringify(process.platform === 'darwin' ? 'gmv -Tf' : 'mv -Tf')});
const p = upload
  ? Bun.spawn(['bash', '-c', local(command).replace(/^sudo -n /, '')], {stdin: new Blob([input]), stdout: 'inherit', stderr: 'inherit'})
  : Bun.spawn(['bash', '-se'], {stdin: new Blob([local(script)]), stdout: 'inherit', stderr: 'inherit'});
process.exit(await p.exited);
`);
  await Bun.write(join(vm, 'edge/owner'), 'contract');
  await Bun.write(join(dir, 'api.yaml'), `apiVersion: 2server.app/v1\nkind: App\nmetadata: {name: api}\nspec:\n  image: registry.example.com/api@${digest}\n  port: 8080\n  memoryMb: 256\n  cpus: 0.25\n`);
  // Unpinned images, so that resolving them is a step a test can pause.
  await Bun.write(join(dir, 'cache.yaml'), 'apiVersion: 2server.app/v1\nkind: Service\nmetadata: {name: cache}\nspec: {image: "redis:8", memoryMb: 128, cpus: 0.25}\n');
  await Bun.write(join(dir, 'tagged.yaml'), 'apiVersion: 2server.app/v1\nkind: App\nmetadata: {name: api}\nspec: {image: "registry.example.com/api:latest", port: 8080, memoryMb: 128, cpus: 0.25}\n');
  await Bun.write(join(dir, 'server.json'), JSON.stringify({...await Bun.file(join(root, 'examples/server.json')).json(), name: 'contract',
    ssh: {kind: 'ssh', host: 'vm.example', user: 'operator'}, extensions: {monitoring: false},
    apps: [{name: 'api', image: `registry.example.com/api@${digest}`, port: 8080, memoryMb: 128, cpus: 0.25}],
    domains: [{name: 'web', zone: 'example.com', hosts: ['app.example.com'], upstream: {kind: 'import', name: 'up_two_api'}}]}));
  await Bun.write(join(dir, 'secrets.env'), 'DB_PASSWORD=another-canary-value\n');
  await publish();
});
afterAll(() => rm(dir, {recursive: true, force: true}));
afterEach(async () => {
  for (const p of running) p.kill('SIGKILL');
  running.clear();
  await rm(gates, {recursive: true, force: true});
  await mkdir(gates, {mode: 0o700});
  await rm(tmp, {recursive: true, force: true});
  await mkdir(tmp, {mode: 0o700});
  await rm(join(vm, 'control/lock'), {recursive: true, force: true});
  await rm(join(vm, '2server-app-api.lock'), {force: true});
});

async function publish() {
  const base = await Bun.file(join(root, 'examples/server.json')).json();
  const config = configSchema.parse({...base, name: 'contract', domains: [], extensions: {monitoring: false},
    ssh: {kind: 'ssh', host: 'vm.example', user: 'operator'},
    apps: [{name: 'api', image: `registry.example.com/api@${digest}`, port: 8080, memoryMb: 128, cpus: 0.25}]});
  const revision = crypto.randomUUID(), at = join(vm, 'control/revisions', revision);
  await mkdir(at, {recursive: true, mode: 0o700});
  for (const path of [join(vm, 'control'), join(vm, 'control/revisions')]) await chmod(path, 0o700);
  await Bun.write(join(at, 'snapshot.json'), JSON.stringify({version: 1, revision, config, env: {},
    appSecrets: {api: {DB_PASSWORD: secret}}, state: {'certificates/web/pair.json': JSON.stringify({cert: 'x', key})}}), {mode: 0o600});
  for (const [path, mode] of [[at, 0o700], [join(at, 'snapshot.json'), 0o600]] as const) await chmod(path, mode);
  await symlink(`revisions/${revision}`, join(vm, 'control/current'));
}

interface Options {through?: 'launcher'; group?: boolean; path?: string}
function start(args: string[], options: Options = {}) {
  const command = options.through ? ['node', launcher] : [process.execPath, '--no-env-file', cli];
  const p = Bun.spawn([...command, ...args], {cwd: dir, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', detached: !!options.group,
    env: {...process.env, HOME: dir, TMPDIR: tmp, TWO_SERVER_SSH_MUX: '0', PATH: options.path ?? `${bin}:${dirname(process.execPath)}:${process.env.PATH}`}});
  running.add(p);
  const done = Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()])
    .then(([code, out, err]) => ({code, out, err, body: args.includes('--json') && out ? JSON.parse(out) : undefined}));
  return {p, done};
}
const run = (args: string[]) => start(args).done;

async function until(what: () => boolean, label: string) {
  const deadline = Date.now() + 8000;
  while (!what()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(10);
  }
}
const block = (kind: string) => Bun.write(join(gates, `block-${kind}`), '');
const unblock = (kind: string) => rm(join(gates, `block-${kind}`), {force: true});
const reached = (kind: string) => until(() => existsSync(join(gates, `blocked-${kind}`)), `a blocked ${kind}`);
const calls = () => existsSync(join(gates, 'calls')) ? readFileSync(join(gates, 'calls'), 'utf8').split('\n').filter(Boolean) : [];
const locked = () => existsSync(join(vm, 'control/lock'));
const current = () => JSON.parse(readFileSync(join(vm, 'control/current/snapshot.json'), 'utf8'));
const leftovers = () => readdirSync(tmp).filter(name => name.startsWith('2server'));
function filesUnder(path: string): string[] {
  return readdirSync(path, {withFileTypes: true}).flatMap(e => e.isDirectory() ? filesUnder(join(path, e.name)) : e.isFile() ? [join(path, e.name)] : []);
}
// Every file the CLI has under TMPDIR that holds the key or a secret.
const exposed = () => filesUnder(tmp).filter(file => statSync(file).size < 1e6 && [key, secret].some(value => readFileSync(file, 'utf8').includes(value)));
const nothingChanged = {code: 'E_INTERRUPTED', retryable: true};
const records = () => Object.entries(current().state as Record<string, string>).filter(([path]) => path.startsWith('deployments/'))
  .map(([, text]) => JSON.parse(text)).sort((a, b) => a.appliedAt.localeCompare(b.appliedAt));
const last = () => { const {action, ok, code} = records().at(-1) ?? {}; return [action, ok, code]; };
const deploy = ['deploy', '-f', 'api.yaml', '--apply', ...conn, '--json'];

describe('a signal ends the command and says what it left', () => {
  test('through the launcher: the CLI gets it, the launcher waits for the cleanup, one envelope', async () => {
    await block('snapshot');
    const read = start(['get', 'app', ...conn, '--json'], {through: 'launcher'});
    await reached('snapshot');
    read.p.kill('SIGTERM');
    const ended = await read.done;
    expect([ended.code, ended.body.error]).toEqual([1, expect.objectContaining(nothingChanged)]);
    expect(ended.out.trim().split('\n')).toHaveLength(1);
    expect(leftovers()).toEqual([]);

  });

  test('through the launcher: SIGHUP after a change began exits 5 with the CLI', async () => {
    await block('rollout');
    const change = start(deploy, {through: 'launcher'});
    await reached('rollout');
    change.p.kill('SIGHUP');
    const ended = await change.done;
    expect([ended.code, ended.body.error.code, locked()]).toEqual([5, 'E_PARTIAL', true]);
    expect(calls()).not.toContain('release');
  });

  test('while a Service image is pulled: no lock is held yet and nothing changed', async () => {
    await block('pull');
    const change = start(['deploy', '-f', 'cache.yaml', '--apply', ...conn, '--json']);
    await reached('pull');
    expect(locked()).toBe(false);
    change.p.kill('SIGTERM');
    const ended = await change.done;
    expect([ended.code, ended.body.error, locked(), leftovers()]).toEqual([1, expect.objectContaining(nothingChanged), false, []]);
    expect(calls()).not.toContain('acquire');
  });

  test('while reading: nothing to undo', async () => {
    await block('snapshot');
    const read = start(['get', 'app', ...conn, '--json']);
    await reached('snapshot');
    read.p.kill('SIGINT');
    const ended = await read.done;
    expect([ended.code, ended.body.error]).toEqual([1, expect.objectContaining(nothingChanged)]);
    expect([leftovers(), locked()]).toEqual([[], false]);
  });

  test('while the lock is being taken: the answer is awaited and the lock given back', async () => {
    await block('acquire');
    const change = start(deploy);
    await reached('acquire');
    change.p.kill('SIGTERM');
    await unblock('acquire');
    const ended = await change.done;
    expect([ended.code, ended.body.error]).toEqual([1, expect.objectContaining(nothingChanged)]);
    expect(calls()).toContain('release');
    expect([locked(), leftovers()]).toEqual([false, []]);
  });

  test('reserved: the launcher waits for the release, then exits 1', async () => {
    // The second snapshot fetch is the one under the lock.
    await block('release');
    await Bun.write(join(gates, 'block-acquire'), '');
    const change = start(deploy, {through: 'launcher'});
    await reached('acquire');
    await block('snapshot');
    await unblock('acquire');
    await reached('snapshot');
    change.p.kill('SIGTERM');
    // The record of the interrupted command reads the state again, before the release.
    await unblock('snapshot');
    await until(() => existsSync(join(gates, 'blocked-release')), 'the release');
    expect([change.p.exitCode, locked()]).toEqual([null, true]);
    await unblock('release');
    const ended = await change.done;
    expect([ended.code, ended.body.error]).toEqual([1, expect.objectContaining(nothingChanged)]);
    expect([locked(), leftovers()]).toEqual([false, []]);
    // Written before the release, which was still waiting.
    expect(last()).toEqual(['deploy', false, 'E_INTERRUPTED']);
  });

  for (const [name, args] of [
    ['server publish', ['server', 'publish', '-f', 'server.json', '--apply']],
    ['server maintenance', ['server', 'maintenance', 'on', '-f', 'server.json', '--apply']],
  ] as const) test(`${name} gives its lock back too`, async () => {
    await block('acquire');
    const change = start([...args, '--json']);
    await reached('acquire');
    change.p.kill('SIGTERM');
    await unblock('acquire');
    const ended = await change.done;
    expect([ended.code, ended.body.error.code]).toEqual([1, 'E_INTERRUPTED']);
    expect([calls().includes('release'), locked()]).toEqual([true, false]);
  });

  test('a release that fails is said, never claimed', async () => {
    await block('acquire');
    const change = start(deploy);
    await reached('acquire');
    await block('snapshot');
    await unblock('acquire');
    await reached('snapshot');
    await Bun.write(join(gates, 'fail-release'), '');
    change.p.kill('SIGTERM');
    await unblock('snapshot');
    const ended = await change.done;
    expect([ended.code, ended.body.error.code]).toEqual([5, 'E_PARTIAL']);
    expect(ended.body.error.message).toContain('before any change, but the release of the server lock failed');
    expect(ended.body.error.hint).toContain('2srv server lock --ssh operator@vm.example');
    expect(locked()).toBe(true);
  });

  test('after a change began: the lock stays, and the next run says who held it and how to free it', async () => {
    await block('rollout');
    const change = start(deploy);
    await reached('rollout');
    change.p.kill('SIGTERM');
    const ended = await change.done;
    expect([ended.code, ended.body.error.code, ended.body.error.retryable]).toEqual([5, 'E_PARTIAL', false]);
    expect(ended.body.error.hint).toContain('2srv get app --ssh operator@vm.example');
    expect(ended.body.error.hint).toContain('2srv server unlock --lock-id ID --apply');
    expect([locked(), calls().includes('release'), leftovers()]).toEqual([true, false, []]);
    expect(last()).toEqual(['deploy', false, 'E_PARTIAL']);

    await rm(join(gates, 'block-rollout'));
    const next = await run(deploy);
    const {error} = next.body;
    expect([next.code, error.code, error.retryable]).toEqual([3, 'E_LOCKED', false]);
    expect(error.details).toMatchObject({operation: 'deploy App/api', holder: 'ended', running: false, pid: change.p.pid});
    expect(error.hint).toContain(`2srv server unlock --lock-id ${error.details.lockId} --apply --ssh operator@vm.example`);
    expect(next.err + next.out).not.toContain('file-action');
    // The command in the hint works.
    expect((await run(['server', 'unlock', '--lock-id', error.details.lockId, '--apply', ...conn])).code).toBe(0);
    expect(locked()).toBe(false);
    expect(records().at(-1)).toMatchObject({action: 'server unlock (deploy)', resource: 'App/api', ok: true});
  });

  test('while saving: the save ends first, then the lock is released', async () => {
    const before = current().revision;
    await block('commit');
    const change = start(['secret', 'set', '--env-file', 'secrets.env', '--apply', ...conn, '--json']);
    await reached('commit');
    change.p.kill('SIGINT');
    // It waits: still running while the commit is paused.
    await Bun.sleep(200);
    expect(change.p.exitCode).toBeNull();
    await unblock('commit');
    const ended = await change.done;
    expect([ended.code, ended.body.error.code]).toEqual([5, 'E_PARTIAL']);
    expect(ended.body.error.message).toContain('state was saved and the lock released');
    expect([current().revision === before, current().env.DB_PASSWORD, locked()]).toEqual([false, 'another-canary-value', false]);
  });

  test('a save that fails after the signal keeps the copy, the lock and says both', async () => {
    await block('commit');
    const change = start(deploy);
    await reached('commit');
    change.p.kill('SIGTERM');
    await Bun.write(join(gates, 'fail-commit'), '');
    await unblock('commit');
    const ended = await change.done;
    expect([ended.code, ended.body.error.code, locked()]).toEqual([5, 'E_STATE_SAVE', true]);
    const [left] = leftovers();
    expect(existsSync(join(tmp, left!, 'recovery-snapshot.json'))).toBe(true);
    expect(ended.body.error.message).toContain(left!);
    expect(ended.body.error.hint).toContain('2srv server unlock');
  });

  test('a terminal Ctrl-C reaches the CLI twice and still cleans up once', async () => {
    await block('release');
    await block('acquire');
    const change = start(deploy, {through: 'launcher', group: true});
    await reached('acquire');
    await block('snapshot');
    await unblock('acquire');
    await reached('snapshot');
    process.kill(-change.p.pid, 'SIGINT'); // launcher and CLI, and the launcher passes it on
    await unblock('snapshot');
    await reached('release');
    process.kill(-change.p.pid, 'SIGINT');
    await unblock('release');
    const ended = await change.done;
    expect([ended.code, ended.body.error.code, locked()]).toEqual([1, 'E_INTERRUPTED', false]);
    expect(ended.err).not.toContain('Interrupted again');
  });

  test('a second signal after 2 s exits at once and keeps a copy of the unsaved state', async () => {
    await block('commit');
    const change = start(deploy);
    await reached('commit');
    change.p.kill('SIGTERM');
    await Bun.sleep(2100);
    expect(change.p.exitCode).toBeNull();
    change.p.kill('SIGTERM');
    const ended = await change.done;
    expect(ended.code).toBe(5);
    expect(ended.err).toContain('Interrupted again');
    const [left] = leftovers();
    expect(existsSync(join(tmp, left!, 'recovery-snapshot.json'))).toBe(true);
    expect(ended.err).toContain(left!);
    // A later run keeps the only copy.
    await unblock('commit');
    expect((await run(['get', 'app', ...conn])).code).toBe(0);
    expect(leftovers()).toEqual([left!]);
  }, 15_000);
});

describe('history of what did not finish', () => {
  test('a record that cannot be written changes neither the error nor the exit code', async () => {
    const before = records().length;
    await block('rollout');
    const change = start(deploy);
    await reached('rollout');
    await Bun.write(join(gates, 'fail-commit'), '');
    change.p.kill('SIGTERM');
    const ended = await change.done;
    expect([ended.code, ended.body.error.code, locked(), records().length]).toEqual([5, 'E_PARTIAL', true, before]);
  });

  test('a hanging record: a second signal still ends the command at once', async () => {
    await block('rollout');
    const change = start(deploy);
    await reached('rollout');
    await block('upload');
    change.p.kill('SIGTERM');
    await reached('upload');
    await Bun.sleep(2100);
    expect(change.p.exitCode).toBeNull();
    const asked = Date.now();
    change.p.kill('SIGTERM');
    const ended = await change.done;
    expect([ended.code, Date.now() - asked < 2000, locked()]).toEqual([5, true, true]);
  }, 15_000);

  test('a failed secret change has a record with its code only; a refused one has none', async () => {
    const before = records().length;
    const usage = await run(['secret', 'set', '--apply', ...conn, '--json']);
    expect([usage.body.error.code, records().length]).toEqual(['E_USAGE', before]);
    const failed = await run(['secret', 'delete', '--app', 'api', '--key', 'ABSENT_KEY', '--apply', ...conn, '--json']);
    expect([failed.body.error.code, records().length, locked()]).toEqual(['E_MISSING_SECRET', before + 1, false]);
    expect(records().at(-1)).toEqual({action: 'secret delete', resource: 'App/api', ok: false, code: 'E_MISSING_SECRET',
      appliedAt: expect.any(String), by: expect.any(Object)});
    expect(JSON.stringify(records())).not.toContain(secret);

    await Bun.write(join(gates, 'fail-commit'), '');
    const unwritten = await run(['secret', 'delete', '--app', 'api', '--key', 'ABSENT_KEY', '--apply', ...conn, '--json']);
    expect([unwritten.code, unwritten.body.error, records().length, locked()]).toEqual([failed.code, failed.body.error, before + 1, false]);
    expect(unwritten.err).toContain('this command is not in the server history');
  });
});

test('work given up at its bound loses the child it waits for, and those it starts after', async () => {
  let code: number | undefined, later: number | undefined;
  await expect(within(200, async () => {
    code = await trackChild(Bun.spawn(['sleep', '30'])).exited;
    later = await trackChild(Bun.spawn(['sleep', '30'])).exited;
  })).rejects.toThrow('no answer within');
  await until(() => later !== undefined, 'the second child');
  expect([code !== 0, later !== 0]).toEqual([true, true]);
});

describe('reads keep secrets off the disk', () => {
  for (const [name, args, pause] of [
    ['plan', ['plan', '-f', 'tagged.yaml', ...conn, '--json'], 'pull'],
    ['get', ['get', 'pod', ...conn, '--json'], 'other'],
  ] as const) test(`${name}: no certificate or secret file while it runs, nothing after SIGTERM`, async () => {
    await block(pause);
    const read = start([...args]);
    await reached(pause);
    expect(leftovers().length).toBeGreaterThan(0);
    expect(filesUnder(tmp).filter(file => file.endsWith('pair.json'))).toEqual([]);
    expect(exposed()).toEqual([]);
    read.p.kill('SIGTERM');
    const ended = await read.done;
    expect([ended.code, ended.body.error.code]).toEqual([1, 'E_INTERRUPTED']);
    expect(leftovers()).toEqual([]);
  });

  test('a read fetches the snapshot once; a change reads it again under its lock', async () => {
    expect((await run(['get', 'app', ...conn])).code).toBe(0);
    expect(calls()).toEqual(['snapshot']);
    await rm(join(gates, 'calls'));
    expect((await run(['secret', 'set', '--env-file', 'secrets.env', '--apply', ...conn])).code).toBe(0);
    expect(calls().slice(0, 3)).toEqual(['snapshot', 'acquire', 'snapshot']);
  });
});

describe('E_LOCKED says whether waiting can help', () => {
  async function hold(owner: Record<string, unknown> | undefined) {
    await mkdir(join(vm, 'control/lock'), {mode: 0o700});
    await Bun.write(join(vm, 'control/lock/token'), 'another-command');
    if (owner) await Bun.write(join(vm, 'control/lock/metadata.json'), JSON.stringify(owner), {mode: 0o600});
  }
  const mine = async () => {
    const gone = Bun.spawn(['true']);
    await gone.exited;
    return {operation: 'deploy App/api', operator: userInfo().username, host: hostname(), pid: gone.pid};
  };
  const conflict = async () => {
    const result = await run(deploy);
    expect([result.code, result.body.error.code]).toEqual([3, 'E_LOCKED']);
    const listed = await run(['server', 'lock', ...conn, '--json']);
    return {error: result.body.error, row: listed.body.data};
  };

  test('a holder that ended: not retryable, with the unlock command', async () => {
    await hold(await mine());
    const {error, row} = await conflict();
    expect([error.retryable, error.details.holder, error.details.running]).toEqual([false, 'ended', false]);
    expect(error.hint).toContain(`2srv server unlock --lock-id ${row.lockId} --apply`);
    expect(row).toMatchObject({holder: 'ended', running: false});
    expect(locked()).toBe(true);
  });

  test('a live holder and one on another host are worth waiting for', async () => {
    await hold({...await mine(), pid: process.pid});
    const alive = await conflict();
    expect([alive.error.retryable, alive.error.details.holder, alive.row.holder]).toEqual([true, 'alive', 'alive']);
    expect(alive.error.hint).not.toContain('unlock');
    await rm(join(vm, 'control/lock'), {recursive: true});
    await hold({...await mine(), host: 'elsewhere.example'});
    const away = await conflict();
    expect([away.error.retryable, away.error.details.holder]).toEqual([true, 'unknown']);
  });

  test('locks of older CLIs still read, without the internal name', async () => {
    await hold(undefined);
    const bare = await conflict();
    expect([bare.error.retryable, bare.error.details.holder, bare.row.owner]).toEqual([true, 'unknown', null]);
    await rm(join(vm, 'control/lock'), {recursive: true});
    await hold({operation: 'file-action'});
    const old = await conflict();
    expect([old.error.details.operation, old.row.owner.operation, old.error.details.holder]).toEqual(['deploy -f', 'deploy -f', 'unknown']);
    expect(JSON.stringify([old.error, old.row])).not.toContain('file-action');
  });

  test('a rollout still running on the VM makes even a dead holder worth waiting for', async () => {
    await hold(await mine());
    const lock = join(vm, '2server-app-api.lock');
    const holder = Bun.spawn(['python3', '-c', 'import fcntl,sys\nf=open(sys.argv[1],"w")\nfcntl.flock(f,fcntl.LOCK_EX)\nprint("held",flush=True)\nsys.stdin.read()', lock],
      {stdin: 'pipe', stdout: 'pipe'});
    running.add(holder);
    await holder.stdout.getReader().read();
    const {error, row} = await conflict();
    expect([error.retryable, error.details.holder, error.details.running, row.running]).toEqual([true, 'ended', true, true]);
    expect(error.hint).toContain('rollout');
    await holder.stdin.end();
    await holder.exited;
  });
});

test('the launcher still names a missing Bun', async () => {
  const node = Bun.which('node')!;
  const p = Bun.spawn([node, launcher, '--version'], {env: {PATH: join(dir, 'nowhere')}, stdout: 'pipe', stderr: 'pipe'});
  const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
  expect(code).toBe(1);
  expect(err).toContain('requires Bun');
});
