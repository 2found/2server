// The envelope and exit code of each command group, through the real entry point
// against a fake VM: its scripts run in local bash with /opt/2server in a
// temporary directory, and docker, ssh and terraform are stubs.
import { afterAll,beforeAll,describe,expect,test } from 'bun:test';
import { chmod,mkdir,mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/modules/config/application/config';
import { controlOperations } from '../src/modules/control/application/operations';
import { controlCommand } from '../src/modules/control/cli/command';
import { nodeStatuses } from '../src/modules/cluster/application/nodes';
import { clusterOperations } from '../src/modules/cluster/application/operations';
import { probePath } from '../src/modules/domains/domain/schema';
import { changes,domainActions } from '../src/modules/source/domain/changes';
import { run } from '../src/shared/infrastructure/process';

const cli = new URL('../src/cli.ts', import.meta.url).pathname;
const base = await Bun.file(new URL('../examples/server.json', import.meta.url)).json();
const conn = ['--ssh', 'operator@vm.example'];
const digest = `sha256:${'a'.repeat(64)}`;
const original = {...controlOperations};
let dir: string, vm: string, bin: string;

const local = (script: string) => script.replace('test "$(id -u)" = 0', `test "$(id -u)" = ${process.getuid!()}`)
  .replaceAll('/opt/2server', vm).replaceAll('mv -Tf', process.platform === 'darwin' ? 'gmv -Tf' : 'mv -Tf');

async function stub(name: string, body: string, at = bin) {
  await mkdir(at, {recursive: true});
  await Bun.write(join(at, name), `#!/bin/sh\n${body}\n`);
  await chmod(join(at, name), 0o755);
}

async function ask(args: string[], options: {path?: string; env?: Record<string, string>} = {}) {
  const p = Bun.spawn([process.execPath, '--no-env-file', cli, ...args], {
    cwd: dir, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: {...process.env, HOME: dir, PATH: `${options.path ?? bin}:${process.env.PATH}`, CLOUDFLARE_API_TOKEN: 'test-only-contract-token', ...options.env},
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return {code, out, err};
}
// With --json, stdout is exactly one object.
async function json(args: string[], options: Parameters<typeof ask>[1] = {}) {
  const result = await ask([...args, '--json'], options);
  expect(result.out.trim().split('\n')).toHaveLength(1);
  return {...result, body: JSON.parse(result.out)};
}
const ok = (command: string, server: string | undefined, data: unknown) =>
  ({schema: '2server.cli/v1', ok: true, command, ...(server ? {server} : {}), data, warnings: []});
const failed = (command: string, server: string | undefined, error: Record<string, unknown>) =>
  ({schema: '2server.cli/v1', ok: false, command, ...(server ? {server} : {}), warnings: [], error: {retryable: false, message: expect.any(String), ...error}});

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'two-contract-'));
  vm = join(dir, 'vm');
  bin = join(dir, 'bin');
  await mkdir(vm);
  await stub('ssh', `exec ${process.execPath} ${join(dir, 'ssh.ts')} "$@"`);
  await Bun.write(join(dir, 'ssh.ts'), `const script = (await Bun.stdin.text())
  .replace('test "$(id -u)" = 0', 'test "$(id -u)" = ${process.getuid!()}')
  .replaceAll('/opt/2server', ${JSON.stringify(vm)}).replaceAll('/var/lock', ${JSON.stringify(vm)}).replaceAll('/etc/os-release', ${JSON.stringify(join(vm, 'os-release'))}).replaceAll('mv -Tf', ${JSON.stringify(process.platform === 'darwin' ? 'gmv -Tf' : 'mv -Tf')});
const p = Bun.spawn(['bash', '-se'], {stdin: new Blob([script]), stdout: 'inherit', stderr: 'inherit'});
process.exit(await p.exited);
`);
  await stub('docker', 'exit 0');
  await Bun.write(join(vm, 'os-release'), 'ID=ubuntu\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04"\n');
  await Bun.write(join(dir, 'server.json'), JSON.stringify(configSchema.parse({...base, name: 'contract', apps: [], domains: [], extensions: {monitoring: false},
    ssh: {kind: 'ssh', host: 'vm.example', user: 'operator'}})));
  await Bun.write(join(dir, 'api.yaml'), `apiVersion: 2server.app/v1
kind: App
metadata:
  name: api
spec:
  image: registry.example.com/api@${digest}
  port: 8080
  memoryMb: 128
  cpus: 0.25
`);
  await Bun.write(join(dir, 'broken.yaml'), 'apiVersion: 2server.app/v1\nkind: App\nmetadata:\n  name: api\nspec:\n  port: eighty\n');
  controlOperations.remote = async (_c, script) => run(['bash', '-se'], local(script));
  controlOperations.upload = async (_c, files, target) => {
    const at = target.replace('/opt/2server', vm);
    await mkdir(at, {recursive: true, mode: 0o700});
    for (const [path, value] of Object.entries(files)) await Bun.write(join(at, path), value);
  };
  const saved = process.env.CLOUDFLARE_API_TOKEN, log = console.log, error = console.error;
  process.env.CLOUDFLARE_API_TOKEN = 'test-only-contract-token';
  console.log = console.error = () => {};
  try { await controlCommand(['server', 'publish', '-f', join(dir, 'server.json'), '--apply']); }
  finally {
    Object.assign(console, {log, error});
    Object.assign(controlOperations, original);
    if (saved === undefined) delete process.env.CLOUDFLARE_API_TOKEN; else process.env.CLOUDFLARE_API_TOKEN = saved;
  }
});
afterAll(() => rm(dir, {recursive: true, force: true}));

describe('envelopes and exit codes', () => {
  test('validate', async () => {
    const good = await json(['validate', '-f', 'api.yaml']);
    expect([good.code, good.body]).toEqual([0, ok('validate', undefined, {valid: true, kind: 'App', name: 'api', config: expect.stringContaining('api.yaml')})]);
    const bad = await json(['validate', '-f', 'broken.yaml']);
    expect([bad.code, bad.body]).toEqual([2, failed('validate', undefined, {code: 'E_INVALID_FILE', details: expect.anything()})]);
    expect(bad.body.error.message).toContain('broken.yaml is not valid: spec');
    const missing = await json(['validate', '-f', 'nowhere.yaml']);
    expect([missing.code, missing.body.error.code]).toEqual([2, 'E_INVALID_FILE']);
  });

  test('text output without --json is unchanged, and --json keeps prose off stdout', async () => {
    const text = await ask(['validate', '-f', 'api.yaml']);
    expect([text.code, text.err]).toEqual([0, '']);
    expect(text.out).toStartWith('Valid App: api; config=');
    expect((await json(['validate', '-f', 'api.yaml'])).err).toContain('Valid App: api');
  });

  test('plan and a deploy preview report what would change', async () => {
    for (const command of ['plan', 'deploy']) {
      const good = await json([command, '-f', 'api.yaml', ...conn]);
      expect([good.code, good.body.command, good.body.server, good.body.ok]).toEqual([0, command, 'contract', true]);
      expect(good.body.data).toMatchObject({revision: expect.stringMatching(/^[0-9a-f-]{36}$/), resource: 'App/api', domains: [], restarts: [],
        image: `registry.example.com/api@${digest}`, previous: null});
      expect(good.body.data.changes).toContainEqual({path: 'spec.image', action: 'add'});
    }
    const bad = await json(['deploy', '-f', 'broken.yaml', ...conn]);
    // The file is read before any connection, so no server is named.
    expect([bad.code, bad.body]).toEqual([2, failed('deploy', undefined, {code: 'E_INVALID_FILE', details: expect.anything()})]);
  });

  test('a plan of a service file is labelled with its kind', async () => {
    await Bun.write(join(dir, 'cache.yaml'), `apiVersion: 2server.app/v1\nkind: Service\nmetadata:\n  name: cache\nspec:\n  image: redis@${digest}\n  memoryMb: 128\n  cpus: 0.25\n`);
    const {code, body} = await json(['plan', '-f', 'cache.yaml', ...conn]);
    expect([code, body.data.resource, body.data.applied]).toEqual([0, 'Service/cache', undefined]);
  });

  test('connection options may come before the command', async () => {
    const good = await json([...conn, 'get', 'app']);
    expect([good.code, good.body.command]).toEqual([0, 'get app']);
    expect((await ask([...conn, 'secret', 'list'])).code).toBe(0);
  });

  test('a file with a syntax error is named; unreadable output of the VM is not blamed on it', async () => {
    await Bun.write(join(dir, 'torn.yaml'), 'spec: [unclosed\n');
    const bad = await json(['validate', '-f', 'torn.yaml']);
    expect([bad.code, bad.body.error.code]).toEqual([2, 'E_INVALID_FILE']);
    expect(bad.body.error.message).toContain('torn.yaml is not valid');
    const garbled = join(dir, 'garbled');
    await stub('ssh', 'cat >/dev/null; echo "not json"', garbled);
    const vmOutput = await json(['get', 'app', ...conn], {path: garbled});
    expect([vmOutput.code, vmOutput.body.error.code]).toEqual([1, 'E_FAILED']);
  });

  test('a held lock is retryable and exits 3', async () => {
    await mkdir(join(vm, 'control/lock'), {mode: 0o700});
    await Bun.write(join(vm, 'control/lock/token'), 'another-operator');
    try {
      const {code, body} = await json(['deploy', '-f', 'api.yaml', '--apply', ...conn], {env: {TWO_SERVER_LOCK_WAIT: '0'}});
      expect([code, body.error.code, body.error.retryable]).toEqual([3, 'E_LOCKED', true]);
    } finally { await rm(join(vm, 'control/lock'), {recursive: true}); }
  });

  test('get', async () => {
    const good = await json(['get', 'app', ...conn]);
    expect([good.code, good.body]).toEqual([0, ok('get app', 'contract', [])]);
    const vmResource = await json(['get', 'vm', ...conn]);
    expect([vmResource.code, vmResource.body]).toEqual([0, ok('get vm', 'contract', {name: 'contract', address: expect.any(String)})]);
    const none = await json(['get', 'app']);
    expect([none.code, none.body]).toEqual([4, failed('get app', undefined, {code: 'E_NOT_CONNECTED', hint: expect.any(String)})]);
  });

  test('node', async () => {
    const good = await json(['node', 'list', ...conn]);
    expect([good.code, good.body.ok, good.body.command, good.body.server]).toEqual([0, true, 'node list', 'contract']);
    expect(good.body.data).toEqual({nodes: []});
    const bad = await json(['node', 'add', 'worker-1', ...conn]);
    expect([bad.code, bad.body.ok, bad.body.command, bad.body.error.code]).toEqual([2, false, 'node add', 'E_USAGE']);
  });

  test('server move', async () => {
    const good = await json(['server', 'move', 'status', ...conn]);
    expect([good.code, good.body]).toEqual([0, ok('server move status', undefined, {state: 'none'})]);
    const bad = await json(['server', 'move', '--to', 'nowhere.json', ...conn]);
    expect([bad.code, bad.body.ok, bad.body.command, bad.body.error.code]).toEqual([2, false, 'server move', 'E_INVALID_FILE']);
  });
});

describe('real causes, without secret values', () => {
  const token = 'cf-contract-token-9f8e7d6c5b4a';
  const leaking = `echo "token ${token} postgres://app:hunter2secret@db.internal/app" >&2`;
  const tool = async (name: string, body: string) => {
    const at = join(dir, `${name}-${crypto.randomUUID()}`);
    await stub(name, `cat >/dev/null 2>&1 || true\n${body}`, at);
    return {path: at, env: {CLOUDFLARE_API_TOKEN: token}};
  };
  const clean = (result: {out: string; err: string}) => {
    for (const secret of [token, 'hunter2secret']) expect(result.out + result.err).not.toContain(secret);
  };

  test.each([
    ['ssh refused', "echo 'deploy@203.0.113.10: Permission denied (publickey).' >&2; exit 255", 4, 'E_SSH_AUTH'],
    ['host key', "echo 'Host key verification failed.' >&2; exit 255", 4, 'E_SSH_HOST_KEY'],
    ['no route', "echo 'ssh: connect to host vm.example port 22: Operation timed out' >&2; exit 255", 4, 'E_SSH_UNREACHABLE'],
    ['sudo', "echo 'sudo: a password is required' >&2; exit 1", 4, 'E_SUDO'],
    ['a failing script', `${leaking}; echo 'no space left on device' >&2; exit 1`, 1, 'E_FAILED'],
  ])('%s', async (_name, body, exit, code) => {
    const ssh = await tool('ssh', body);
    const result = await json(['get', 'app', ...conn], ssh);
    expect([result.code, result.body.error.code]).toEqual([exit, code]);
    clean(result);
    const text = await ask(['get', 'app', ...conn], ssh);
    expect(text.code).toBe(exit);
    // A plain failure prints its message alone, as before; a classified one leads with its code.
    expect(text.err).toStartWith(code === 'E_FAILED' ? 'Cannot read VM control config' : `${code}: `);
    clean(text);
  });

  test('the output of a failing script is shown with its reason', async () => {
    const result = await ask(['get', 'app', ...conn], await tool('ssh', `${leaking}; echo 'no space left on device' >&2; exit 1`));
    expect(result.err).toContain('no space left on device');
    expect(result.err).toContain('[redacted]');
  });

  test('Terraform names its first error', async () => {
    await Bun.write(join(dir, 'gcp.tfvars'), 'name = "contract"\n');
    const terraform = await tool('terraform', `[ "$2" = init ] && exit 0\necho 'Error: Error creating instance: quota CPUS exceeded' >&2\n${leaking}\nexit 1`);
    const result = await json(['provision', 'gcp', 'gcp.tfvars'], terraform);
    expect([result.code, result.body.error.code, result.body.error.step]).toEqual([1, 'E_TERRAFORM', 'terraform']);
    expect(result.body.error.message).toContain('quota CPUS exceeded');
    clean(result);
  });
});

describe('what --json and the checks are built from', () => {
  test('changes name fields, never values', () => {
    expect(changes({image: 'a', env: {A: '1', B: '2'}}, {image: 'b', env: {A: '1', C: '3'}}, 'spec')).toEqual([
      {path: 'spec.image', action: 'change'}, {path: 'spec.env.B', action: 'remove'}, {path: 'spec.env.C', action: 'add'}]);
    expect(changes(undefined, {image: 'a', env: {A: 'secret'}}, 'spec')).toEqual([{path: 'spec.image', action: 'add'}, {path: 'spec.env', action: 'add'}]);
    const web = {name: 'web', hosts: ['example.com']};
    expect(domainActions([web], [web, {name: 'api', hosts: ['api.example.com']}])).toEqual([{host: 'example.com', action: 'keep'}, {host: 'api.example.com', action: 'add'}]);
  });

  test('a domain is checked at the health path of the App it serves', () => {
    const apps = [{name: 'api', healthPath: '/healthz'}];
    const upstream = {kind: 'import' as const, name: 'up_two_api'};
    expect(probePath({cache: 'app', upstream}, apps)).toBe('/healthz');
    expect(probePath({cache: 'app', upstream, healthPath: '/ready'}, apps)).toBe('/ready');
    expect(probePath({cache: 'app', upstream: {kind: 'import', name: 'up_other'}}, apps)).toBe('/');
    // Image and audio domains expect 404 at "/".
    expect(probePath({cache: 'images', upstream}, apps)).toBe('/');
  });

  test('node status names a template on the master that does not run', async () => {
    const config = configSchema.parse({...base, name: 'contract', apps: [], domains: [],
      extensions: {monitoring: false, services: {cache: {image: 'redis:8'}}}});
    const saved = {...clusterOperations};
    try {
      clusterOperations.appRecords = async () => [];
      for (const [listed, expected] of [['|||two-contract-cache|exited', 'exited'], ['', 'missing'], ['|||two-contract-cache|running', 'running']] as const) {
        clusterOperations.remote = async () => listed;
        const [master] = await nodeStatuses(config);
        expect(master!.templates?.[0]?.state).toBe(expected);
      }
      // One missing container of several is named, an unconfigured one is not.
      const monitored = configSchema.parse({...base, name: 'contract', apps: [], domains: [], extensions: {monitoring: {zone: 'example.com'}}});
      clusterOperations.remote = async () => '|||two-contract-node-exporter|running';
      expect((await nodeStatuses(monitored))[0]!.templates).toEqual([
        {name: 'monitoring', container: 'two-contract-prometheus', state: 'missing'},
        {name: 'monitoring', container: 'two-contract-node-exporter', state: 'running'}]);
    } finally { Object.assign(clusterOperations, saved); }
  });
});
