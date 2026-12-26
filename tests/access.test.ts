// The CLI side of read-only access: the keys it accepts and what a connection
// with `access: read` does, through the real entry point. The fake ssh runs the
// read-only program for reads and records anything else.
import { afterAll,beforeAll,beforeEach,describe,expect,test } from 'bun:test';
import { chmod,mkdir,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { accessOperations,ask } from '../src/modules/access/infrastructure/client';
import { fingerprint,parseKeyName,parsePublicKey } from '../src/modules/access/domain/public-key';
import { config,fakeVm,python } from './fixtures/access/vm';

const cli = new URL('../src/cli.ts', import.meta.url).pathname;
let vm: Awaited<ReturnType<typeof fakeVm>>, work: string, stubs: string;

async function keygen(name: string, type: string, bits?: number) {
  const file = join(vm.dir, name);
  const made = Bun.spawn(['ssh-keygen', '-q', '-t', type, ...(bits ? ['-b', String(bits)] : []), '-N', '', '-C', 'ci@runner', '-f', file], {stdout: 'ignore'});
  expect(await made.exited).toBe(0);
  return {file, public: await Bun.file(`${file}.pub`).text(), private: await Bun.file(file).text()};
}

async function run(args: string[]) {
  const p = Bun.spawn([process.execPath, '--no-env-file', cli, ...args], {cwd: work, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: {HOME: work, PATH: `${stubs}:${process.env.PATH}`, TMPDIR: vm.dir}});
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return {code, out, err};
}
const json = async (args: string[]) => { const result = await run([...args, '--json']); return {...result, body: JSON.parse(result.out)}; };
const sshCalls = async () => (await Bun.file(join(vm.dir, 'ssh.log')).text().catch(() => '')).split('\n').filter(Boolean);

beforeAll(async () => {
  vm = await fakeVm();
  work = join(vm.dir, 'work');
  stubs = join(vm.dir, 'stubs');
  await mkdir(join(work, '.2server'), {recursive: true});
  await mkdir(stubs);
  await Bun.write(join(stubs, 'ssh'), `#!/bin/sh
last=; for arg in "$@"; do last=$arg; done
case "$*" in *"-O check"*) exit 1;; esac
if [ "$last" = "2srv-read/1" ]; then
  echo read >> ${vm.dir}/ssh.log
  if [ -f ${vm.dir}/shell ]; then cat ${vm.dir}/shell; exit 0; fi
  exec ${python} -I -B ${vm.dir}/driver.py ${vm.dir}/program.py ${vm.root} ${vm.bin} ci
fi
echo operator >> ${vm.dir}/ssh.log
exit 255
`);
  await chmod(join(stubs, 'ssh'), 0o755);
  await Bun.write(join(work, '.2server/connection.yaml'), 'kind: ssh\nhost: vm.example\nuser: two-read\naccess: read\n');
  await Bun.write(join(work, 'api.yaml'), `apiVersion: 2server.app/v1
kind: App
metadata:
  name: api
spec:
  image: registry.example.com/api@sha256:${'a'.repeat(64)}
  port: 8080
  memoryMb: 128
  cpus: 0.25
`);
  await vm.put('edge/owner', 'srv\n');
  const services = {cache: {image: `redis@sha256:${'b'.repeat(64)}`, env: {MODE: 'service-plain-value'}}};
  await vm.snapshot({config: {...config, extensions: {services}}, env: {DATABASE_URL: 'postgres://app:db-password-123@db:5432/app'}, state: {
    'deployments/0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b.json': JSON.stringify({action: 'deploy app', resource: 'App/api', ok: true, appliedAt: '2026-12-01T10:00:00.000Z', by: {user: 'op', host: 'laptop'}}),
  }});
  await vm.put('apps/api/current', 'blue\n');
  await vm.put('apps/api/blue.json', '{}');
  await vm.containers([{name: 'two-srv-api-blue', labels: {'io.2server.owner': 'srv', 'io.2server.app': 'api'}, logs: 'ready\nconnecting with db-password-123\n'},
    {name: 'two-srv-cache', labels: {'io.2server.owner': 'srv'}, logs: 'cache started\n'}]);
});
beforeEach(async () => { await rm(join(vm.dir, 'ssh.log'), {force: true}); });
afterAll(async () => { await vm?.remove(); });

describe('the public key', () => {
  test('ed25519, ecdsa and RSA of 3072 bits or more; the comment is dropped', async () => {
    for (const [name, type, bits] of [['ed', 'ed25519'], ['ec', 'ecdsa', 521], ['rsa', 'rsa', 3072]] as const) {
      const key = await keygen(name, type, bits);
      const parsed = parsePublicKey(key.public);
      expect(parsed.line).toBe(key.public.split(' ').slice(0, 2).join(' '));
      const printed = Bun.spawn(['ssh-keygen', '-lf', `${key.file}.pub`], {stdout: 'pipe'});
      expect(await new Response(printed.stdout).text()).toContain(await fingerprint(parsed));
    }
  });
  test('options, other types, more lines, short RSA and private keys are refused, unquoted', async () => {
    const ed = (await keygen('plain', 'ed25519')).public.trim();
    const [, data] = ed.split(' ');
    const short = await keygen('short', 'rsa', 2048);
    for (const bad of [`command="sh" ${ed}`, `restrict ${ed}`, `${ed}\n${ed}\n`, `ssh-dss ${data}`, `ssh-rsa ${data}`, `ssh-ed25519 ${data!.slice(0, 40)}`,
      `ssh-ed25519 ${data} a"b`, `ssh-ed25519 ${data} a\rcommand="x"`, `ssh-ed25519 ${data}  $(id)`, '', short.public, 'ssh-ed25519 AAAA'])
      expect(() => parsePublicKey(bad)).toThrow();
    let message = '';
    try { parsePublicKey(short.private); } catch (error) { message = (error as Error).message; }
    expect(message).toContain('private key');
    expect(message).not.toContain(short.private.split('\n')[1]!);
    const added = await json(['server', 'access', 'add', 'ci', '--public-key', short.file, '--ssh', 'op@vm.example']);
    expect([added.code, added.body.error.code]).toEqual([2, 'E_USAGE']);
    expect(added.out + added.err).not.toContain(short.private.split('\n')[1]!);
    expect(await sshCalls()).toEqual([]);
  }, 30_000);
  test('a name is lower-case, short and no option', () => {
    for (const bad of ['', '-x', 'CI', 'a b', 'a"', '../x', 'a'.repeat(33), 'ci\n']) expect(() => parseKeyName(bad)).toThrow();
    expect(parseKeyName('ci-runner-2')).toBe('ci-runner-2');
  });
});

describe('a connection with access: read', () => {
  test('every other command is refused before anything connects', async () => {
    const refused = [['deploy', '-f', 'api.yaml', '--apply'], ['apply', '-f', 'api.yaml'], ['plan', '-f', 'api.yaml'], ['delete', '-f', 'api.yaml'], ['delete', 'app', 'api', '--apply'],
      ['rollback', 'app', 'api'], ['scale', 'app', 'api', '--replicas', '2'], ['reload', 'pod', 'x'], ['app', 'api', 'restart'], ['app', 'api', 'deploy'], ['app', 'api', 'psql'],
      ['app-action', 'api', 'psql'], ['secret', 'list'], ['server', 'access', 'add', 'x', '--public-key', 'k'], ['server', 'access', 'list'], ['server', 'env', '--env-file', '.env'],
      ['server', 'harden'], ['server', 'lock'], ['server', 'move', '--to', 'x.json'], ['server', 'maintenance', 'status'], ['server', 'config', '--output', 'o.json'],
      ['server', 'backup', '--output', 'o', '--recipient-file', 'r'], ['node', 'list'], ['get', 'disk'], ['describe', 'monitor'], ['logs', 'vm', 'srv']];
    const answers: [string, number, string][] = [];
    for (let i = 0; i < refused.length; i += 6)
      answers.push(...await Promise.all(refused.slice(i, i + 6).map(async (args): Promise<[string, number, string]> => {
        const result = await json(args);
        return [args.join(' '), result.code, result.body.error.code];
      })));
    expect(answers).toEqual(refused.map(args => [args.join(' '), 4, 'E_READ_ONLY']));
    expect(await sshCalls()).toEqual([]);
  }, 60_000);
  test('offline commands work, and an operator connection given by hand is not limited', async () => {
    expect((await run(['validate', '-f', 'api.yaml'])).code).toBe(0);
    expect((await run(['schema', 'App'])).code).toBe(0);
    expect(await sshCalls()).toEqual([]);
    const operator = await json(['get', 'app', '--ssh', 'op@vm.example']);
    expect(operator.body.error.code).not.toBe('E_READ_ONLY');
    expect(await sshCalls()).toContain('operator');
  });
  test('get and describe show the configuration without values', async () => {
    const apps = await json(['get', 'app']);
    expect(apps.body).toMatchObject({ok: true, server: 'srv', data: [{name: 'api', envKeys: ['LOG_LEVEL', 'API_TOKEN'], secretKeys: ['DATABASE_URL']}, {name: 'cache', runtime: 'template'}]});
    for (const args of [['app'], ['app', 'api'], ['describe', 'app', 'api'], ['api', 'get'].reverse(), ['get', '-f', 'api.yaml'], ['describe', '-f', 'api.yaml']]) {
      const result = await run(args[0] === 'get' && args[1] === 'api' ? ['get', 'app', 'api'] : args);
      expect([args, result.code, result.out.includes('"name": "api"')]).toEqual([args, 0, true]);
      for (const hidden of ['visible-plain-value', 'config-token', 'db-password']) expect(result.out + result.err).not.toContain(hidden);
    }
    expect((await json(['get', 'pod'])).body.data.map((r: any) => r.name)).toEqual(['two-srv-api-blue', 'two-srv-cache']);
    expect((await json(['get', 'pod', 'two-srv-api-blue'])).body.data).toEqual([{id: expect.any(String), name: 'two-srv-api-blue', image: 'registry.example.com/app:1', status: 'Up 2 minutes'}]);
    const service = await run(['get', 'extension', 'cache']);
    expect([service.code, service.out.includes('(hidden)'), service.out.includes('service-plain-value')]).toEqual([0, true, false]);
    expect((await json(['get', 'vm'])).body.data).toEqual({name: 'srv', address: 'vm.example'});
    expect((await run(['get', 'domain'])).code).toBe(0);
    expect((await run(['app', 'api', 'help'])).out).toContain('get, deploy, logs');
    expect((await json(['get', 'app', 'nope'])).body.error.code).toBe('E_USAGE');
  }, 30_000);
  test('logs and history', async () => {
    const logs = await json(['logs', 'app', 'api', '--tail', '50']);
    expect(logs.body.data).toMatchObject({untrusted: true});
    expect(logs.body.data.output).toContain('ready');
    expect(logs.out).not.toContain('db-password');
    expect((await run(['app', 'api', 'logs', '--grep', 'ready'])).out).toBe('ready\n');
    expect((await run(['logs', 'pod', 'two-srv-api-blue'])).out).toContain('ready');
    // A Service is addressed as an App or an extension.
    for (const kind of ['app', 'extension']) expect([kind, (await run(['logs', kind, 'cache'])).out]).toEqual([kind, 'cache started\n']);
    for (const args of [['--tail', '5000'], ['--node', 'worker-1'], ['--since', '1w']])
      expect((await json(['logs', 'app', 'api', ...args])).body.error.code).toBe('E_USAGE');
    const history = await json(['history', '--app', 'api']);
    expect(history.body.data.records).toEqual([expect.objectContaining({action: 'deploy app', resource: 'App/api', by: {user: 'op', host: 'laptop'}})]);
  }, 30_000);
  test('doctor runs the program, and says when the program is from another release', async () => {
    await vm.put('access/doctor.py', `print('{"server":"srv","checkedAt":"2026-12-01T00:00:00Z","healthy":true,"checked":["app"],"findings":[],"unchecked":[]}')\n`);
    expect((await json(['doctor'])).body.data).toMatchObject({server: 'srv', healthy: true, findings: []});
    await vm.put('access/digest', `${'0'.repeat(64)}\n`);
    await rm(join(vm.root, 'access/doctor.json'), {force: true});
    try {
      expect((await json(['doctor'])).body.data).toMatchObject({healthy: false, findings: [{id: 'access-outdated', fix: expect.stringContaining('access refresh')}]});
    } finally { await vm.put('access/digest', `${vm.files.digest}\n`); }
  });
  test('connect saves the read connection; a moved server says so', async () => {
    await Bun.write(join(work, 'ci.yaml'), 'kind: ssh\nhost: vm.example\nuser: two-read\naccess: read\n');
    const connected = await json(['connect', '--connection', 'ci.yaml']);
    expect(connected.body.data).toMatchObject({server: 'srv', access: 'read'});
    expect(await Bun.file(join(work, '.2server/connection.yaml')).text()).toContain('access: read');
    await vm.put('edge/owner', 'srv:moved\n');
    try {
      const moved = await json(['get', 'app']);
      expect([moved.code, moved.body.error.code]).toEqual([3, 'E_SERVER_MOVED']);
    } finally { await vm.put('edge/owner', 'srv\n'); }
  });
  test('an answer that is not from the program is not quoted', async () => {
    await Bun.write(join(vm.dir, 'shell'), 'Welcome, the password is hunter2hunter\n');
    try {
      const result = await json(['get', 'app']);
      expect(result.body.error.code).toBe('E_FAILED');
      expect(result.out + result.err).not.toContain('hunter2');
    } finally { await rm(join(vm.dir, 'shell')); }
  });
});

test('a busy server is asked again, then reported as retryable', async () => {
  const original = {...accessOperations};
  const busy = '2srv-read/1 - {"ok":false,"error":{"code":"busy","message":"busy"}}\n';
  const target = {kind: 'ssh' as const, host: 'vm.example', user: 'two-read', port: 22};
  let calls = 0;
  accessOperations.sleep = async () => {};
  try {
    accessOperations.ssh = async () => ++calls < 3 ? busy : '2srv-read/1 state {"ok":true,"data":1,"digest":"d"}\n';
    expect(await ask(target, {v: 1, op: 'state'})).toEqual({data: 1, digest: 'd'});
    accessOperations.ssh = async () => busy;
    await expect(ask(target, {v: 1, op: 'state'})).rejects.toMatchObject({code: 'E_FAILED', options: {retryable: true}});
  } finally { Object.assign(accessOperations, original); }
});
