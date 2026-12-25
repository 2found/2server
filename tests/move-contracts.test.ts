import { afterEach,beforeEach,describe,expect,spyOn,test } from 'bun:test';
import { chmod,mkdir,mkdtemp,rm,symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandLabel } from '../src/cli/main';
import { placementOf,placementSchema } from '../src/modules/apps/domain/placement';
import { nodeConfig } from '../src/modules/cluster/application/nodes';
import { clusterSchema } from '../src/modules/cluster/domain/schema';
import { configSchema,type Config } from '../src/modules/config/application/config';
import { controlOperations } from '../src/modules/control/application/operations';
import { connectedCommand,withSnapshotValues } from '../src/modules/control/application/session';
import { acquire,fetchRevision,fetchSnapshot,release,validateSnapshot,type Snapshot } from '../src/modules/control/application/snapshot';
import { controlCommand } from '../src/modules/control/cli/command';
import { controlLockScript } from '../src/modules/control/infrastructure/lock';
import { resolveBindings } from '../src/modules/extensions/application/bindings';
import { emit,emitError,ReportedError,setJson,setServer } from '../src/shared/cli/output';
import { CliError } from '../src/shared/domain/errors';
import { CommandError,connectionLost,run,sshArgs } from '../src/shared/infrastructure/process';
import { setVmSecrets,vmSecret } from '../src/shared/infrastructure/vm-secrets';

const example = await Bun.file(new URL('../examples/server.json', import.meta.url)).json();
const input = {...example, name: 'prod', apps: [], domains: [], extensions: {monitoring: false},
  ssh: {kind: 'ssh', host: 'old.example', user: 'deploy'}};
const config = configSchema.parse(input);
const app = {name: 'api', image: `example/api@sha256:${'a'.repeat(64)}`, port: 8080, memoryMb: 64, cpus: 1};
const gcp = {kind: 'gcp' as const, instance: 'prod-new', project: 'acme', zone: 'us-central1-a', iap: true};
const thrown = (fn: () => unknown): any => { try { fn(); } catch (e) { return e; } throw new Error('expected a throw'); };

function tombstone(to: object, extra: object = {}) {
  return {version: 1, revision: crypto.randomUUID(), config: {version: 1, name: 'prod', ssh: config.ssh, edge: config.edge},
    env: {}, state: {}, moved: {id: crypto.randomUUID(), to, at: '2027-01-14T03:12:44Z', ...extra}};
}

describe('fenced VM', () => {
  const target = {ssh: {kind: 'ssh', host: '198.51.100.20', user: 'deploy', port: 22}};

  test('an open move says where the server went and how to connect', () => {
    const error = thrown(() => validateSnapshot(JSON.stringify(tombstone(target, {open: true}))));
    expect(error.code).toBe('E_SERVER_MOVED');
    expect(error.message).toBe('prod moved to 198.51.100.20 on 2027-01-14T03:12:44Z; this VM is locked');
    expect(error.options).toEqual({exit: 3, hint: 'Run: 2srv connect --ssh deploy@198.51.100.20'});
    const port = thrown(() => validateSnapshot(JSON.stringify(tombstone({ssh: {...target.ssh, port: 2222}}, {open: true}))));
    expect(port.options.hint).toBe('Run: 2srv connect --ssh deploy@198.51.100.20 --port 2222');
    const cloud = thrown(() => validateSnapshot(JSON.stringify(tombstone({ssh: gcp, address: '203.0.113.9'}, {open: true}))));
    expect(cloud.message).toStartWith('prod moved to 203.0.113.9 ');
    expect(cloud.options.hint).toContain('2srv connect --connection FILE');
    for (const part of ['prod-new', 'acme', 'us-central1-a']) expect(cloud.options.hint).toContain(part);
  });

  test('a move that is not open points at move status; a malformed tombstone is only invalid', () => {
    const error = thrown(() => validateSnapshot(JSON.stringify(tombstone(target))));
    expect(error.message).toContain('prod is being moved to 198.51.100.20');
    expect(error.options.hint).toBe('2srv server move status');
    for (const bad of [tombstone({ssh: {...target.ssh, host: 'x; rm -rf /'}}), tombstone({ssh: target.ssh, address: 'a\nb'}),
      {...tombstone(target), env: {TOKEN: 'leak'}}]) {
      const invalid = thrown(() => validateSnapshot(JSON.stringify(bad)));
      expect(invalid.message).toBe('Invalid server control snapshot; no values logged');
      expect(invalid).not.toBeInstanceOf(CliError);
    }
  });
});

describe('control scripts on a real filesystem', () => {
  const original = {...controlOperations};
  const conn = ['--ssh', 'operator@vm.example'];
  const transport = {ssh: {kind: 'ssh', host: 'vm.example', user: 'operator', port: 22}} as Config;
  let dir: string, vm: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'two-move-contracts-'));
    vm = join(dir, 'vm');
    await mkdir(vm);
    controlOperations.remote = async (_c, script) => run(['bash', '-se'], script
      .replace('test "$(id -u)" = 0', `test "$(id -u)" = ${process.getuid!()}`).replaceAll('/opt/2server', vm));
    controlOperations.lockEvent = () => {};
  });
  afterEach(async () => {
    Object.assign(controlOperations, original);
    await rm(dir, {recursive: true, force: true});
  });
  const inspect = async () => JSON.parse(await controlOperations.remote(transport, controlLockScript(transport, 'inspect')));
  const unlock = (lockId: string) => controlCommand(['server', 'unlock', '--lock-id', lockId, '--apply', ...conn]);
  async function journal(value: object) {
    await Bun.write(join(vm, 'control/move.json'), JSON.stringify(value), {mode: 0o600});
    await chmod(join(vm, 'control/move.json'), 0o600);
  }
  async function revision(value: {revision: string}) {
    const target = join(vm, 'control/revisions', value.revision);
    await mkdir(target, {recursive: true, mode: 0o700});
    for (const path of ['control', 'control/revisions']) await chmod(join(vm, path), 0o700);
    await Bun.write(join(target, 'snapshot.json'), JSON.stringify(value), {mode: 0o600});
    await chmod(join(target, 'snapshot.json'), 0o600);
  }

  test('a connected command on the old VM answers E_SERVER_MOVED; the kept revision stays readable', async () => {
    const kept = {version: 1, revision: crypto.randomUUID(), config, env: {}, state: {}};
    await revision(kept);
    const fence = tombstone({ssh: {kind: 'ssh', host: '198.51.100.20', user: 'deploy'}}, {open: true});
    await revision(fence);
    await symlink(`revisions/${fence.revision}`, join(vm, 'control/current'));
    await mkdir(join(vm, 'edge'));
    await Bun.write(join(vm, 'edge/owner'), 'prod:moved');
    await expect(connectedCommand(['get', 'app', ...conn], async () => { throw new Error('dispatched'); }))
      .rejects.toMatchObject({code: 'E_SERVER_MOVED'});
    // Ownership is deliberately not checked for a named revision.
    expect((await fetchRevision({...transport, name: 'prod'}, kept.revision)).config.name).toBe('prod');
    await expect(fetchRevision(transport, '../../current')).rejects.toThrow();
  });

  test('the same token gets its lock back; another one gets E_LOCKED', async () => {
    const token = await acquire(transport, 'server move');
    expect(await acquire(transport, 'server move', ['server'], 0, token)).toBe(token);
    const error = await acquire(transport, 'deploy app', ['server'], 0, crypto.randomUUID()).then(() => undefined, e => e);
    expect(error).toBeInstanceOf(CliError);
    expect(error.code).toBe('E_LOCKED');
    expect(error.message).toContain('VM control lock conflict for server');
    expect(error.options).toMatchObject({exit: 3, retryable: true, details: {resources: ['server'], operation: 'server move'}});
    expect(JSON.stringify(error.options)).not.toContain(token);
    await release(transport, token);
    expect((await inspect()).locked).toBe(false);
  });

  test('unlock refuses the open move\'s own lock and still breaks an unrelated one', async () => {
    const token = await acquire(transport, 'server move');
    await journal({version: 1, lockToken: token});
    const {lockId} = await inspect();
    await expect(unlock(lockId)).rejects.toMatchObject({code: 'E_MOVE_INCOMPLETE', options: {exit: 3, hint: '2srv server move status'}});
    expect((await inspect()).lockId).toBe(lockId);
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      // A journal for another lock does not protect this one; nor does a closed move.
      await journal({version: 1, lockToken: crypto.randomUUID()});
      await unlock(lockId);
      expect((await inspect()).locked).toBe(false);
      const next = await acquire(transport, 'server move');
      await journal({version: 1, lockToken: next, closedAt: '2027-01-14T03:12:44Z'});
      await unlock((await inspect()).lockId);
      expect((await inspect()).locked).toBe(false);
    } finally { log.mockRestore(); }
  });
});

test('withSnapshotValues loads VM values only and restores the environment when fn throws', async () => {
  const c = {...config, cloudflare: {tokenEnv: 'MOVE_TEST_TOKEN', originTokenEnv: 'MOVE_TEST_ABSENT'}};
  const snapshot = {version: 1, revision: crypto.randomUUID(), config: c, env: {MOVE_TEST_TOKEN: 'from-vm'},
    appSecrets: {api: {KEY: 'app-value'}}, state: {}} as Snapshot;
  process.env.MOVE_TEST_TOKEN = 'local';
  process.env.MOVE_TEST_ABSENT = 'local-only';
  try {
    await expect(withSnapshotValues(snapshot, async () => {
      expect(process.env.MOVE_TEST_TOKEN).toBe('from-vm');
      expect(process.env.MOVE_TEST_ABSENT).toBeUndefined();
      expect(vmSecret('api', 'KEY')).toBe('app-value');
      throw new Error('step failed');
    })).rejects.toThrow('step failed');
    expect(process.env.MOVE_TEST_TOKEN).toBe('local');
    expect(process.env.MOVE_TEST_ABSENT).toBe('local-only');
    expect(() => vmSecret('api', 'KEY')).toThrow('connected session');
  } finally {
    delete process.env.MOVE_TEST_TOKEN;
    delete process.env.MOVE_TEST_ABSENT;
    setVmSecrets();
  }
});

test('placement, cluster and expose are refused and never serialised', () => {
  const key = 'A'.repeat(43) + '=';
  const cluster = {cidr: '10.213.0.0/24', port: 51820, endpoint: '203.0.113.10', publicKey: key, nodes: []};
  const extensionApps = {cache: {template: 'redis', spec: {passwordEnv: 'REDIS_PASSWORD'}}};
  expect(configSchema.safeParse({...input, extensionApps}).success).toBe(true);
  for (const [field, value] of [['placement', {...input, apps: [{...app, placement: {master: 1}}]}], ['cluster', {...input, cluster}],
    ['expose', {...input, extensionApps: {cache: {...extensionApps.cache, expose: {cluster: 6379}}}}]] as const) {
    const messages = configSchema.safeParse(value).error!.issues.map(i => i.message);
    expect(messages).toEqual([`${field} is not available in this version`]);
  }
  const serialised = JSON.stringify(configSchema.parse({...input, apps: [app], extensionApps}));
  for (const field of ['placement', 'cluster', 'expose']) expect(serialised).not.toContain(`"${field}"`);
  // A newer CLI's snapshot still asks for an upgrade, naming the field.
  expect(() => validateSnapshot(JSON.stringify({version: 1, revision: crypto.randomUUID(), config: {...input, cluster}, env: {}, state: {}})))
    .toThrow(/newer 2server CLI.*\(config\.cluster\).*Upgrade/);
});

test('nodes, bindings and placement fail closed outside the master', () => {
  expect(nodeConfig(config, 'master')).toBe(config);
  expect(thrown(() => nodeConfig(config, 'worker-1'))).toMatchObject({code: 'E_UNKNOWN_NODE', options: {exit: 2}});
  const node = {name: 'worker-1', ssh: {kind: 'ssh', host: 'worker.example', user: 'deploy'}, address: '10.213.0.2',
    endpoint: '203.0.113.11', publicKey: 'B'.repeat(43) + '='};
  const cluster = clusterSchema.parse({cidr: '10.213.0.0/24', port: 51820, endpoint: '203.0.113.10', publicKey: node.publicKey, nodes: [node]});
  expect(sshArgs(nodeConfig({...config, cluster}, 'worker-1'), 'true')).toContain('deploy@worker.example');
  expect(clusterSchema.safeParse({...cluster, nodes: [node, node]}).success).toBe(false);
  expect(clusterSchema.safeParse({...cluster, nodes: [{...node, name: 'master'}]}).success).toBe(false);
  expect(resolveBindings(config, {})).toEqual({});
  expect(thrown(() => resolveBindings(config, {}, 'worker-1'))).toMatchObject({code: 'E_NOT_EXPOSED', options: {exit: 2}});
  expect(placementOf({replicas: 0})).toEqual({master: 0});
  expect(placementOf({replicas: 1, placement: {'worker-1': 2}})).toEqual({'worker-1': 2});
  for (const bad of [{}, {master: 0}, {master: 33}, {'Bad Node': 1}]) expect(placementSchema.safeParse(bad).success).toBe(false);
});

describe('output', () => {
  let out: string[], err: string[], spies: {mockRestore(): void}[];
  beforeEach(() => {
    out = []; err = [];
    spies = [spyOn(console, 'log').mockImplementation((line: string) => { out.push(line); }),
      spyOn(console, 'error').mockImplementation((line: string) => { err.push(line); })];
  });
  afterEach(() => { for (const spy of spies) spy.mockRestore(); setJson(false); setServer(); });
  const locked = new CliError('E_LOCKED', 'app:api is locked', {exit: 3, retryable: true, hint: 'Wait', step: 'lock', details: {lockId: 'x'}});
  const blocked = new ReportedError('E_MOVE_BLOCKED', '3 blockers; nothing changed', {exit: 3}, {out: ['postgres'], err: ['E_MOVE_BLOCKED: 3 blockers']});

  test('text keeps plain errors as they were and prefixes coded ones', () => {
    emit({command: 'server move', data: {}, lines: ['a', 'b']});
    expect(out).toEqual(['a', 'b']);
    expect(emitError('deploy', new Error('boom'))).toBe(1);
    expect(emitError('deploy', 'not an error')).toBe(1);
    expect(emitError('deploy', locked)).toBe(3);
    expect(err).toEqual(['boom', 'Operation failed', 'E_LOCKED: app:api is locked', 'Wait']);
    out = []; err = [];
    expect(emitError('server move', blocked)).toBe(3);
    expect([out, err]).toEqual([['postgres'], ['E_MOVE_BLOCKED: 3 blockers']]);
  });

  test('JSON is exactly one envelope on stdout', () => {
    setJson(true);
    setServer('prod');
    emit({command: 'server move status', data: {state: 'none'}, lines: ['No move in progress.']});
    emitError('deploy', new Error('boom'));
    emitError('deploy', locked);
    emitError('server move', blocked);
    expect(err).toEqual([]);
    const base = {schema: '2server.cli/v1', server: 'prod', warnings: []};
    expect(out.map(line => JSON.parse(line))).toEqual([
      {...base, ok: true, command: 'server move status', data: {state: 'none'}},
      {...base, ok: false, command: 'deploy', error: {code: 'E_FAILED', message: 'boom', retryable: false}},
      {...base, ok: false, command: 'deploy', error: {code: 'E_LOCKED', message: 'app:api is locked', hint: 'Wait', retryable: true, step: 'lock', details: {lockId: 'x'}}},
      {...base, ok: false, command: 'server move', error: {code: 'E_MOVE_BLOCKED', message: '3 blockers; nothing changed', retryable: false}},
    ]);
  });

  test('the error label never takes a flag value', () => {
    expect(commandLabel(['server', 'move', '--to', 'new.json'])).toBe('server move');
    expect(commandLabel(['--json', 'server', 'move', 'status', '--ssh', 'a@b'])).toBe('server move status');
    expect(commandLabel(['deploy', '-f', 'api.yaml'])).toBe('deploy');
    expect(commandLabel([])).toBe('help');
  });
});

test('the executable prints a --json usage error as one envelope and exits 2', async () => {
  const p = Bun.spawn([process.execPath, new URL('../src/cli.ts', import.meta.url).pathname, 'server', 'move', '--json'],
    {stdout: 'pipe', stderr: 'pipe'});
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code).toBe(2);
  expect(stderr).toBe('');
  expect(JSON.parse(stdout)).toMatchObject({ok: false, command: 'server move', error: {code: 'E_USAGE'}});
});

test('a lost SSH connection is still recognisable through the control errors, other causes are not passed on', async () => {
  const previous = {...controlOperations};
  const revision = crypto.randomUUID(), c = {ssh: {kind: 'ssh', host: 'vm.example', user: 'ops', port: 22}} as Config;
  const calls = [() => acquire(c, 'server move'), () => release(c, revision), () => fetchSnapshot(c), () => fetchRevision(c, revision)];
  try {
    controlOperations.lockEvent = () => {};
    for (const [exitCode, lost] of [[255, true], [1, false]] as const) {
      controlOperations.remote = async () => { throw new CommandError('ssh failed', 'ssh', exitCode); };
      for (const call of calls) {
        const error = await call().then(() => undefined, (e: Error) => e);
        expect(error).toBeInstanceOf(Error);
        expect([connectionLost(error), error!.cause !== undefined]).toEqual([lost, lost]);
      }
    }
  } finally { Object.assign(controlOperations, previous); }
});
