import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindingOperations, assertBindingsReady, movedSatellites, resolveBindings } from '../src/modules/extensions/application/bindings';
import { deployAll } from '../src/modules/extensions/application/deploy';
import { configSchema, type Config } from '../src/modules/config/application/config';
import { extensionFor } from '../src/modules/extensions/application/registry';
import { openSatellites, removeSatellites, SatelliteFailure, satelliteOperations } from '../src/modules/extensions/application/satellites';
import { removeStateful, statefulFiles } from '../src/modules/extensions/application/stateful';
import { run as postgresCommand } from '../src/modules/extensions/infrastructure/templates/postgres/cli';
import { planDiverged, readerRow, readerTable, type SlotFacts, type WriterFacts } from '../src/modules/extensions/infrastructure/templates/postgres/reader-status';
import { planReaders, readerOperations } from '../src/modules/extensions/infrastructure/templates/postgres/readers';
import { assertWriterData } from '../src/modules/extensions/infrastructure/templates/postgres/lost-writer';
import { postgresHooks } from '../src/modules/extensions/infrastructure/templates/postgres/hooks';
import { nodeStatuses } from '../src/modules/cluster/application/nodes';
import { clusterOperations } from '../src/modules/cluster/application/operations';
import { removeNode, replaceNode } from '../src/modules/cluster/application/remove';
import { fileCommand, fileOperations } from '../src/modules/source/cli/command';
import { CliError } from '../src/shared/domain/errors';
import { sshArgs } from '../src/shared/infrastructure/process';
import { setVmSecrets } from '../src/shared/infrastructure/vm-secrets';

const wg = (letter: string) => `${letter.repeat(43)}=`;
const node = (name: string, n: number) => ({ name, ssh: { kind: 'ssh', host: `198.51.100.${n}`, user: 'root', port: 22 }, address: `10.213.0.${n}`, endpoint: `198.51.100.${n}`, publicKey: wg('ABCDEFG'[n]!) });
const cluster = { cidr: '10.213.0.0/24', port: 51820, endpoint: '203.0.113.10', publicKey: wg('A'), nodes: [node('worker-1', 2), node('worker-2', 3)] };
const secrets = { POSTGRES_PASSWORD: 'app-'.repeat(8), POSTGRES_ADMIN_PASSWORD: 'admin'.repeat(6), POSTGRES_MIGRATION_PASSWORD: 'migrate'.repeat(4) };
const readers = [{ node: 'worker-1' }];
const postgres = (spec: object = {}, expose: object | null = { cluster: 5432 }) => ({ template: 'postgres', spec: { passwordEnv: 'POSTGRES_PASSWORD', ...spec },
  secrets: Object.fromEntries(Object.keys(secrets).map(key => [key, { provider: 'vm', key }])), ...(expose ? { expose } : {}) });
const app = (more: object = {}) => ({ name: 'api', image: `registry.example/app@sha256:${'a'.repeat(64)}`, port: 8080, healthPath: '/', memoryMb: 64, cpus: 0.5,
  bindings: { READ_URL: { extension: 'db', output: 'readUrl' } }, ...more });
const server = (db: object, more: object = {}) => ({ version: 1, name: 'prod', ssh: { kind: 'ssh', host: '203.0.113.10', user: 'root', port: 22 }, originIp: '203.0.113.10',
  edge: { mode: 'managed' }, cluster, extensionApps: { db }, ...more });
const parse = (db: object, more: object = {}) => configSchema.parse(server(db, more));
const refused = (db: object, more: object = {}) => (configSchema.safeParse(server(db, more)).error?.issues ?? []).map(i => i.message).join('; ');
const ctx = (c: Config) => extensionFor(c, 'db')!.context!(c);
const hostOf = (c: Config) => /root@([0-9.]+)/.exec(sshArgs(c, 'true').join(' '))![1]!;
const failure = async (work: Promise<unknown>) => work.then(() => { throw new Error('expected a refusal'); }, (error: CliError) => error);

const real = { satellite: { ...satelliteOperations }, reader: { ...readerOperations }, binding: { ...bindingOperations }, cluster: { ...clusterOperations }, log: console.log, warn: console.warn };
afterEach(() => {
  Object.assign(satelliteOperations, real.satellite); Object.assign(readerOperations, real.reader);
  Object.assign(bindingOperations, real.binding); Object.assign(clusterOperations, real.cluster);
  console.log = real.log; console.warn = real.warn;
  setVmSecrets();
});
const withSecrets = () => setVmSecrets({ db: secrets });
const captured = () => { const lines: string[] = []; console.log = console.warn = (...parts: unknown[]) => { lines.push(parts.join(' ')); }; return lines; };

test('a server without readers keeps its saved spec and its release bundle', async () => {
  withSecrets();
  const c = parse(postgres());
  expect(Object.keys(c.extensionApps.db!.spec).filter(k => /reader/i.test(k))).toEqual([]);
  const files = await statefulFiles(c, extensionFor(c, 'db')!);
  expect(Object.keys((await statefulFiles(parse(postgres({ readers })), extensionFor(parse(postgres({ readers })), 'db')!)))).toEqual(Object.keys(files));
  expect(files['metrics.sh']).not.toContain('reader');
  const withReader = parse(postgres({ readers }));
  const more = await statefulFiles(withReader, extensionFor(withReader, 'db')!);
  // The writer runs as before: replication needs no server option that a start has to set.
  expect(more['compose.json']).toBe(files['compose.json']!);
  expect(more['metrics.sh']).toContain('two_postgres_reader_');
});

test.each([
  ['without expose', postgres({ readers }, null), 'add expose: {cluster: 5432}'],
  ['on an unknown node', postgres({ readers: [{ node: 'worker-9' }] }), 'unknown node worker-9'],
  ['on the master', postgres({ readers: [{ node: 'master' }] }), 'put readers on workers'],
  ['twice on one node', postgres({ readers: [...readers, ...readers] }), 'one reader per node'],
  ['with a WAL limit but no reader', postgres({ readerWalKeepMb: 512 }), 'applies only with spec.readers'],
  ['when the application user has the name of the replication role', postgres({ readers, username: 'two_replicator' }), 'username is reserved'],
])('readers are refused %s', (_label, db, message) => { expect(refused(db)).toContain(message); });

test('at most five readers', () => {
  const nodes = Array.from({ length: 6 }, (_, i) => ({ node: `w${i}` }));
  expect(refused(postgres({ readers: nodes }))).toContain('Invalid template spec');
});

test('readUrl connects to the reader on the node, the master to the first one', () => {
  withSecrets();
  const c = parse(postgres({ readers: [...readers, { node: 'worker-2' }] }, { cluster: 6432 }));
  const url = (at: string) => new URL(resolveBindings(c, { READ_URL: { extension: 'db', output: 'readUrl' } }, at).READ_URL!).host;
  expect([url('master'), url('worker-1'), url('worker-2')]).toEqual(['10.213.0.2:6432', '10.213.0.2:6432', '10.213.0.3:6432']);
  expect(resolveBindings(c, { URL: { extension: 'db', output: 'appUrl' } }, 'worker-1').URL).toContain('@10.213.0.1:6432/');
});

test('a binding to readUrl is refused without a reader it can reach', () => {
  expect(refused(postgres(), { apps: [app()] })).toContain('api on master binds to db.readUrl, but db has nothing there to connect to. Add a reader on a worker to spec.readers');
  // Workers have no tunnel to each other.
  expect(refused(postgres({ readers }), { apps: [app({ placement: { 'worker-2': 1 } })] })).toBe('api on worker-2 binds to db.readUrl, but db has nothing there to connect to. Add a reader on worker-2 to spec.readers and deploy it, or bind to appUrl, the writer');
  // Two nodes, a reader on one of them.
  expect(refused(postgres({ readers }), { apps: [app({ placement: { 'worker-1': 1, 'worker-2': 1 } })] })).toContain('api on worker-2');
  expect(refused(postgres({ readers }), { apps: [app({ placement: { master: 1, 'worker-1': 1 } })] })).toBe('');
});

test('at run time the refusal has its own code and never falls back to the writer', () => {
  withSecrets();
  const c = parse(postgres({ readers }));
  let error: CliError | undefined;
  try { resolveBindings(c, { READ_URL: { extension: 'db', output: 'readUrl' } }, 'worker-2', 'api'); } catch (e) { error = e as CliError; }
  expect([error?.code, error?.options.exit, error?.message]).toEqual(['E_NOT_EXPOSED', 2, expect.stringContaining('api on worker-2')]);
});

test('an App that only reads needs the reader, not the writer', async () => {
  const c = parse(postgres({ readers })), asked: string[] = [];
  bindingOperations.remote = async (host, script) => { asked.push(`${hostOf(host)} ${script}`); return ''; };
  await assertBindingsReady(c, { READ_URL: { extension: 'db', output: 'readUrl' } });
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain('/dev/tcp/10.213.0.2/5432');
  expect(asked[0]).not.toContain('two-prod-db ');
  // The writer has the same port, so the address says which of them is closed.
  bindingOperations.remote = async () => '10.213.0.2:5432\n';
  expect((await failure(assertBindingsReady(c, { READ_URL: { extension: 'db', output: 'readUrl' } }))).message).toContain('master cannot connect to db at 10.213.0.2:5432');
});

test('a worker that does not answer stops the deploy before anything changes', async () => {
  const c = parse(postgres({ readers })), log: string[] = [];
  satelliteOperations.remote = async host => { log.push(hostOf(host)); throw new Error('ssh exited 255'); };
  satelliteOperations.upload = async () => { log.push('upload'); };
  const error = await failure(openSatellites(c, extensionFor(c, 'db')!));
  expect([error.code, error.options.exit, error.message]).toEqual(['E_NODE_UNREACHABLE', 4, expect.stringContaining('db was not changed')]);
  expect(log).toEqual(['198.51.100.2']);
});

test('a deploy installs its readers and removes those it no longer has', async () => {
  const c = parse(postgres({ readers })), log: string[] = [];
  captured();
  const facts = `${'a'.repeat(64)}\n1048576\n7001\nmax_connections=250\nmax_wal_senders=10\n`;
  readerOperations.remote = async () => facts;
  let uploaded: Record<string, string> = {};
  satelliteOperations.upload = async (host, files, release) => { uploaded = files; log.push(`upload ${hostOf(host)} ${release.replace(/[^/]+$/, 'ID')}`); };
  satelliteOperations.remote = async (host, script) => {
    if (script.startsWith('cat ')) return '{"worker-1":true,"worker-2":true,"worker-gone":true}';
    if (script.includes("satellites.json'.next")) { log.push(`record ${/\{".*?\}/.exec(script)![0]}`); return ''; }
    if (script.includes('pg_basebackup')) { log.push(`install ${hostOf(host)}${script.includes('fresh=1') ? ' fresh' : ''}`); return 'copied 1 MB, streaming\n'; }
    if (script.includes('rm -rf --one-file-system')) log.push(`remove ${hostOf(host)}`);
    expect(script).toContain('/opt/2server/node.json');
    return '';
  };
  await (await openSatellites(c, extensionFor(c, 'db')!))!.rollOut();
  expect(log).toEqual(['remove 198.51.100.3', 'record {"worker-1":true}', 'upload 198.51.100.2 /opt/2server/extensions/db-reader/releases/ID', 'install 198.51.100.2']);
  const service = JSON.parse(uploaded['compose.json']!).services['two-prod-db-reader'];
  expect(service.ports).toEqual(['10.213.0.2:5432:5432']);
  expect(service.command).toContain('max_connections=250');
  expect(service.command).toContain('primary_slot_name=two_reader_worker_1');
  // The password is in its own file only, never in arguments that `docker inspect` shows.
  expect(uploaded['replication.pgpass']).toContain('a'.repeat(64));
  expect(uploaded['compose.json']).not.toContain('a'.repeat(64));
  // Nothing of the master's own secrets goes to a worker.
  expect(Object.keys(uploaded).sort()).toEqual(['compose.json', 'entrypoint.sh', 'replication.pgpass', 'writer-bytes', 'writer-id']);
});

test('a reader the App did not have is copied, whatever an earlier one left on that worker', async () => {
  const c = parse(postgres({ readers })), installs: string[] = [];
  captured();
  readerOperations.remote = async () => `${'a'.repeat(64)}\n1\n7001\n`;
  satelliteOperations.upload = async () => {};
  satelliteOperations.remote = async (_host, script) => { if (script.startsWith('cat ')) return '{}'; if (script.includes('pg_basebackup')) installs.push(script); return 'copied'; };
  await (await openSatellites(c, extensionFor(c, 'db')!))!.rollOut();
  expect(installs).toHaveLength(1);
  expect(installs[0]).toContain('fresh=1');
});

test('a first copy that failed starts from nothing again, on a slot of its own time', async () => {
  const c = parse(postgres({ readers: [...readers, { node: 'worker-2' }] })), log: string[] = [];
  captured();
  let saved = '{}', broken = true;
  readerOperations.remote = async () => `${'a'.repeat(64)}\n1\n7001\n`;
  satelliteOperations.upload = async () => {};
  satelliteOperations.remote = async (host, script) => {
    if (script.startsWith('cat ')) return saved;
    if (script.includes("satellites.json'.next")) { saved = /\{".*?\}/.exec(script)![0]; return ''; }
    if (script.includes('pg_create_physical_replication_slot')) log.push(`slot for ${/slot_name = 'two_reader_(\w+)'/.exec(script)![1]}`);
    if (script.includes('pg_basebackup')) {
      log.push(`${hostOf(host)}${script.includes('fresh=1') ? ' fresh' : ''}`);
      if (broken && hostOf(host).endsWith('.2')) throw new Error('not enough free disk');
    }
    return 'copied';
  };
  const deploy = async () => (await openSatellites(c, extensionFor(c, 'db')!))!.rollOut();
  expect((await failure(deploy())).code).toBe('E_PARTIAL');
  expect(JSON.parse(saved)).toEqual({ 'worker-1': false, 'worker-2': true });
  broken = false;
  await deploy();
  expect(JSON.parse(saved)).toEqual({ 'worker-1': true, 'worker-2': true });
  expect(log).toEqual(['slot for worker_1', '198.51.100.2 fresh', 'slot for worker_2', '198.51.100.3 fresh', 'slot for worker_1', '198.51.100.2 fresh', '198.51.100.3']);
});

test('an App whose readers failed does not keep the others from their deploy', async () => {
  const other = { template: 'redis', spec: { passwordEnv: 'REDIS_PASSWORD' }, secrets: { REDIS_PASSWORD: { provider: 'vm', key: 'REDIS_PASSWORD' } } };
  setVmSecrets({ db: secrets, cache: { REDIS_PASSWORD: 'redis-'.repeat(6) } });
  const c = parse(postgres({ readers }), { extensionApps: { db: postgres({ readers }), cache: other } }), db = extensionFor(c, 'db')!, cache = extensionFor(c, 'cache')!;
  const deployed: string[] = [], stub = (ext: object, deploy: () => Promise<void>) => ({ ...ext, stateful: undefined, deploy }) as never;
  const error = await failure(deployAll(c, [
    stub(db, async () => { throw new SatelliteFailure([{ app: 'db', node: 'worker-1', reason: 'not enough free disk' }]); }),
    stub(cache, async () => { deployed.push('cache'); })]));
  expect([error.code, error.options.exit, error.message]).toEqual(['E_PARTIAL', 5, 'db runs on the master, but not everywhere: worker-1: not enough free disk']);
  expect(deployed).toEqual(['cache']);
});

test('Apps on the master keep the reader they were deployed with', async () => {
  const two = [...readers, { node: 'worker-2' }], apps = [app()];
  const both = parse(postgres({ readers: two }), { apps }), swapped = parse(postgres({ readers: [two[1], two[0]] }), { apps }), last = parse(postgres({ readers: [two[1]] }), { apps });
  let reads = '', asked = '';
  bindingOperations.remote = async (_host, script) => { asked = script; return reads; };
  expect(await movedSatellites(both, both, 'db')).toEqual([]);
  expect(await movedSatellites(both, swapped, 'db')).toEqual(['api on the master still connect to worker-1; deploy it again to use worker-2.']);
  expect(await movedSatellites(parse(postgres({ readers: two })), parse(postgres({ readers: [two[1]] })), 'db')).toEqual([]);
  expect(asked).toBe('');
  // The running container says which reader it uses, also when the file already names another one first.
  expect(await movedSatellites(swapped, last, 'db')).toEqual([]);
  expect(asked).toContain("'@10.213.0.2:5432'");
  reads = 'api worker-1\n';
  for (const before of [both, swapped]) {
    const error = await failure(movedSatellites(before, last, 'db'));
    expect([error.code, error.message]).toEqual(['E_NODE_IN_USE', 'api on the master connect to the copy of db on worker-1, which this file drops; nothing was changed']);
  }
});

test('deleting the App deletes the readers only after the master agreed', async () => {
  const c = parse(postgres({ readers })), log: string[] = [];
  captured();
  satelliteOperations.remote = async (_host, script) => { log.push(script.startsWith('cat ') ? 'read' : 'satellite'); return '{}'; };
  // No SSH here: the master cannot be asked, so it did not agree.
  const spawn = Bun.spawn;
  Bun.spawn = (() => { throw new Error('the lock is held'); }) as never;
  try { expect((await failure(removeStateful(c, extensionFor(c, 'db')!))).message).toContain('the lock is held'); } finally { Bun.spawn = spawn; }
  expect(log).toEqual([]);
});

test('a reseed that fails before the copy starts the old reader again', async () => {
  const c = ctx(parse(postgres({ readers }))), done: string[] = [];
  captured();
  satelliteOperations.remote = async (_host, script) => { if (script.includes('pg_create_physical_replication_slot')) throw new Error('the lock is held'); const step = /docker (stop|start|rm)/.exec(script)?.[0]; if (step) done.push(step); return '{"running":false}'; };
  readerOperations.remote = async (_host, script) => { return '{"running":true}'; };
  expect((await failure(postgresCommand(c, 'reseed', ['--node', 'worker-1', '--apply']))).code).toBe('E_PARTIAL');
  expect(done).toEqual(['docker stop', 'docker start']);
});

test('reading the state never waits for a copy that holds the lock', async () => {
  const c = ctx(parse(postgres({ readers }))), asked: string[] = [];
  captured();
  readerOperations.remote = async () => JSON.stringify(writer(slot()));
  satelliteOperations.remote = async (_host, script) => { asked.push(script); return '{"running":false}'; };
  await postgresCommand(c, 'readers', []);
  expect(asked).toHaveLength(1);
  expect(asked[0]).not.toContain('flock');
});

test('a dead worker does not keep the App from dropping its reader', async () => {
  const c = parse(postgres()), lines = captured();
  satelliteOperations.remote = async (_host, script) => { if (script.includes('satellites.json')) return '{"worker-1":true}'; throw new Error('ssh exited 255'); };
  await (await openSatellites(c, extensionFor(c, 'db')!))!.rollOut();
  await removeSatellites(c, extensionFor(c, 'db')!);
  expect(lines.join('\n')).toContain('worker-1: two-prod-db-reader could not be removed');
});

test('a reader that fails leaves the App deployed and says so', async () => {
  const c = parse(postgres({ readers }));
  readerOperations.remote = async () => `${'a'.repeat(64)}\n1\n7001\n`;
  satelliteOperations.upload = async () => {};
  satelliteOperations.remote = async (_host, script) => { if (script.includes('satellites.json')) return '{}'; if (script.includes('pg_basebackup')) throw new Error('not enough free disk'); return ''; };
  const error = await failure((await openSatellites(c, extensionFor(c, 'db')!))!.rollOut());
  expect([error.code, error.options.exit, error.message]).toEqual(['E_PARTIAL', 5, expect.stringContaining('worker-1: not enough free disk')]);
});

test('the server records what runs on the master when a reader fails, and nothing when the deploy fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pgrd-unit-')), manifest = join(dir, 'server.json'), file = join(dir, 'db.yaml');
  const operations = { ...fileOperations };
  withSecrets();
  captured();
  try {
    await writeFile(manifest, JSON.stringify(server(postgres())));
    const { template, spec, secrets: refs, expose } = postgres({ readers }) as ReturnType<typeof postgres> & { expose: object };
    await writeFile(file, JSON.stringify({ apiVersion: '2server.app/v1', kind: 'Extension', metadata: { name: 'db' }, template, spec, secrets: refs, expose }));
    fileOperations.connectedCommand = async (args, fn) => { await fn([...args, '-f', manifest]); return true; };
    fileOperations.resolveImage = async (_c, ref) => `${ref}@sha256:${'a'.repeat(64)}`;
    const saved = async () => configSchema.parse(JSON.parse(await readFile(manifest, 'utf8'))).extensionApps.db!.spec.readers;
    const deploy = () => failure(fileCommand(['deploy', '-f', file, '--ssh', 'operator@host', '--apply']));
    fileOperations.deployExtension = async () => { throw new Error('readiness failed'); };
    expect((await deploy()).message).toContain('readiness failed');
    expect(await saved()).toBeUndefined();
    fileOperations.deployExtension = async () => { throw new SatelliteFailure([{ app: 'db', node: 'worker-1', reason: 'no disk' }]); };
    expect((await deploy()).code).toBe('E_PARTIAL');
    expect(await saved()).toMatchObject([{ node: 'worker-1' }]);
  } finally { Object.assign(fileOperations, operations); await rm(dir, { recursive: true, force: true }); }
});

test('the writer drops slots without a reader and cleans up after the last one', () => {
  const setup = (spec: object) => postgresHooks.stateful.postInstall(ctx(parse(postgres(spec))));
  const one = setup({ readers, readerWalKeepMb: 512 });
  expect(one).toContain("max_slot_wal_keep_size = '512MB'");
  expect(one).toContain('host replication two_replicator 10.213.0.0/24 scram-sha-256');
  expect(one).toContain("ARRAY['two_reader_worker_1']::text[]");
  const none = setup({});
  expect(none).toContain('DROP ROLE IF EXISTS two_replicator');
  // Only where readers were set up before.
  expect(none.startsWith('if [ -e ')).toBe(true);
});

test('plan names the copy, its size and the WAL limit; a limit the disk cannot hold is refused', async () => {
  const c = ctx(parse(postgres({ readers })));
  readerOperations.remote = async () => `40000 100 ${Math.round(18.4 * 1024 ** 3)}\n`;
  expect(await planReaders(c, {})).toEqual(['db: add reader on worker-1 (512 MB). Copies 18.4 GB from the writer, which keeps running.', 'The writer keeps at most 4096 MB of WAL for it.', 'This deploy restarts db once, before the copy starts.']);
  expect(await planReaders(c, { readers })).toEqual([]);
  expect(await planReaders(ctx(parse(postgres())), { readers })).toEqual(['db: remove the reader on worker-1 and its copy of the data.', 'This deploy restarts db once.']);
  readerOperations.remote = async () => '6000 1000 0\n';
  const error = await failure(planReaders(c, {}));
  expect([error.code, error.message, error.options.hint]).toEqual(['E_INVALID_FILE', expect.stringContaining('above half of the free disk'), expect.stringContaining('3500')]);
});

const seg = 16 * 1024 ** 2;
const slot = (more: Partial<SlotFacts> = {}): SlotFacts => ({ slot: 'two_reader_worker_1', walStatus: 'reserved', restart: 10 * seg, inactiveSeconds: null, state: 'streaming', lagSeconds: 0.21, replayed: 10 * seg + 5, ...more });
const writer = (s?: SlotFacts, more: Partial<WriterFacts> = {}): WriterFacts => ({ running: true, timeline: 1, lsn: 10 * seg + 5, slots: s ? [s] : [], ...more });
const gone = { state: null, lagSeconds: null, replayed: null, inactiveSeconds: 90 };
const up = { running: true, recovery: true, lsn: 10 * seg + 5, timeline: 1, conflicts: 0 };

test('the state of a reader', () => {
  const row = (w: WriterFacts, r?: object) => readerRow('worker-1', w, r as never);
  expect(row(writer(slot()), up)).toEqual({ node: 'worker-1', state: 'streaming', lagSeconds: 0.2, lagBytes: 0, slot: 'reserved', walKeptBytes: seg, conflicts: 0 });
  expect(row(writer(slot()))).toMatchObject({ state: 'streaming', note: expect.stringContaining('worker-1 does not answer') });
  // Its copy is what holds the slot.
  expect(row(writer(slot()), { running: false })).toMatchObject({ state: 'copying', lagSeconds: null });
  expect(row(writer(slot(gone), { lsn: 12 * seg }), { running: false })).toMatchObject({ state: 'stopped', lagSeconds: 90, walKeptBytes: 3 * seg });
  expect(row(writer(slot(gone)))).toMatchObject({ state: 'unreachable', lagSeconds: 90 });
  expect(row(writer(slot({ ...gone, walStatus: 'lost', restart: null })), { running: false })).toMatchObject({ state: 'lost', walKeptBytes: 0, note: 'needs a new copy; the writer is not affected' });
  // A deploy replaced its lost slot: the WAL it needs is still gone.
  expect(row(writer(slot({ ...gone, restart: 40 * seg }), { lsn: 41 * seg }), up).state).toBe('lost');
  expect(row(writer(undefined), up).state).toBe('lost');
  // After a server move was rolled back it is on a timeline the writer never had.
  expect(row(writer(slot(gone)), { ...up, timeline: 2 }).state).toBe('diverged');
  expect(row({ running: false }, { ...up, lastChange: '2027-02-02T10:14:55Z' })).toMatchObject({ state: 'no-writer', slot: 'unknown', note: 'the writer does not run; last change here 2027-02-02T10:14:55Z' });
  // Promoted from another copy: this one went on after the point where the writer left its timeline.
  const after = writer(slot(gone), { timeline: 2, forks: [{ timeline: 1, lsn: 5 * seg }] });
  expect(row(after, { ...up, timeline: 1, lsn: 6 * seg }).state).toBe('diverged');
  expect(row(after, { ...up, timeline: 1, lsn: 5 * seg, received: 5 * seg }).state).not.toBe('diverged');
  // The writer started empty: it is far ahead of nothing, and still another database.
  expect(row(writer(slot(gone), { system: '2', lsn: 99 * seg }), { ...up, system: '1' })).toMatchObject({ state: 'diverged', note: expect.stringContaining('data the writer does not have') });
  expect(readerTable([row(writer(slot()), up), { ...row(writer(slot({ ...gone, walStatus: 'lost', restart: null })), up), node: 'worker-2' }])).toEqual([
    'NODE      STATE      LAG        WAL KEPT',
    'worker-1  streaming  0.2s, 0 B  16 MB',
    'worker-2  lost       -          0 B       needs a new copy; the writer is not affected',
  ]);
});

test('promotion is refused while the writer runs, and shows what it would do when it is gone', async () => {
  const c = ctx(parse(postgres({ readers }))), lines = captured(), scripts: string[] = [];
  readerOperations.remote = async (_host, script) => { scripts.push(script); return script.includes('.failed-') ? '{"failed":"/opt/2server/data/db.failed-20270202","freeBytes":99999999}' : 'true\n'; };
  satelliteOperations.remote = async (_host, script) => { scripts.push(script); return script.includes('replication.pgpass') ? `*:*:*:two_replicator:${'b'.repeat(64)}\n` : script.includes('json_build_object') ? JSON.stringify({ ...up, lastChange: '2027-02-02T10:14:55Z' }) : '1000\n'; };
  const error = await failure(postgresCommand(c, 'promote-reader', ['--node', 'worker-1', '--apply']));
  expect([error.code, error.options.exit, error.message]).toEqual(['E_CONFIRM', 3, 'the writer is running; promotion is for a writer that is gone']);
  expect(scripts).toHaveLength(1);
  const before = readerOperations.remote;
  readerOperations.remote = async (host, script) => script.startsWith('docker inspect') ? 'false\n' : before(host, script);
  await postgresCommand(c, 'promote-reader', ['--node', 'worker-1']);
  expect(lines).toEqual([['Rebuild the writer on master from worker-1.', 'Last change on worker-1: 2027-02-02T10:14:55Z. Later writes, if any, are lost.',
    'The failed data directory is kept as /opt/2server/data/db.failed-20270202.', 'Nothing changed. Pass --apply to run it.'].join('\n')]);
  expect(scripts.join('\n')).not.toContain('mv -T');
  // The directory stops counting as an unfinished copy before it can take a write.
  await postgresCommand(c, 'promote-reader', ['--node', 'worker-1', '--apply']).catch(() => {});
  const rebuild = scripts.find(script => script.includes('mv -T -- '))!;
  expect(rebuild.search(/rm -f \S+\.2server-promoting/)).toBeGreaterThan(rebuild.indexOf('pg_basebackup'));
  expect(rebuild.search(/rm -f \S+\.2server-promoting/)).toBeLessThan(rebuild.indexOf('pg_promote'));
  // pgBackRest needs the new timeline on disk before the full backup.
  expect(rebuild.indexOf('CHECKPOINT')).toBeGreaterThan(rebuild.indexOf('pg_promote'));
  // Not enough room for a second copy: refused before the old directory moves.
  readerOperations.remote = async (_host, script) => script.startsWith('docker inspect') ? '' : '{"failed":null,"freeBytes":100}';
  expect((await failure(postgresCommand(c, 'promote-reader', ['--node', 'worker-1', '--apply']))).message).toContain('nothing was changed');
});

test('reseed needs a configured reader and a running writer', async () => {
  const c = ctx(parse(postgres({ readers })));
  expect((await failure(postgresCommand(c, 'reseed', ['--apply']))).code).toBe('E_USAGE');
  expect((await failure(postgresCommand(c, 'reseed', ['--node', 'worker-2', '--apply']))).code).toBe('E_UNKNOWN_NODE');
  satelliteOperations.remote = readerOperations.remote = async () => '{"running":false}';
  expect((await failure(postgresCommand(c, 'reseed', ['--node', 'worker-1', '--apply']))).message).toContain('nothing to copy from');
  await expect(postgresCommand(c, 'readers', ['--apply'])).rejects.toThrow('option');
});

test('a node with a reader is neither removed nor replaced, and its status lists the reader', async () => {
  const c = parse(postgres({ readers })), changed: string[] = [];
  const snapshot = { version: 1, revision: 'r1', config: c, env: {}, state: {} };
  Object.assign(clusterOperations, {
    remote: async (host: Config, script: string) => script.includes('docker ps -a --format') ? hostOf(host) === '198.51.100.2' ? 'prod|db||two-prod-db-reader|running\n' : 'prod|db||two-prod-db|running\n' : '',
    fetchSnapshot: async () => structuredClone(snapshot), resolveOrigin: async () => {}, acquire: async () => 'token', release: async () => {},
    commitSnapshot: async () => { changed.push('commit'); }, setLinkPeers: async () => { changed.push('peers'); }, removeLink: async () => { changed.push('unlink'); },
    linkStatus: async () => [{ address: '10.213.0.2', publicKey: '', secondsAgo: 5 }, { address: '10.213.0.3', publicKey: '', secondsAgo: 5 }], appRecords: async () => [],
  });
  const ssh = c.ssh, target = { ssh: { ...ssh, host: '198.51.100.40' }, originIp: '198.51.100.40' };
  for (const work of [removeNode({ ssh, name: 'worker-1', lost: false, apply: true }), removeNode({ ssh, name: 'worker-1', lost: true, apply: true }), removeNode({ ssh, name: 'worker-1', lost: false, apply: false }),
    replaceNode({ ssh, name: 'worker-1', target, apply: true } as never)]) {
    const error = await failure(work);
    expect([error.code, error.options.exit, error.options.details]).toEqual(['E_NODE_IN_USE', 3, { apps: ['db'] }]);
  }
  expect(changed).toEqual([]);
  const statuses = await nodeStatuses(c);
  expect(statuses.map(n => n.templates)).toEqual([[{ name: 'db', container: 'two-prod-db', state: 'running' }], [{ name: 'db', container: 'two-prod-db-reader', state: 'running' }], undefined]);
});

test('a deploy does not start an empty writer while a reader still has the data', async () => {
  const c = ctx(parse(postgres({ readers }))), asked: string[] = [];
  let state = 'lost', held = 'copy';
  satelliteOperations.remote = async (host, script) => { if (script.includes('satellites.json')) return '{"worker-2":true}'; asked.push(hostOf(host)); return held; };
  readerOperations.remote = async () => state;
  const error = await failure(assertWriterData(c));
  expect([error.code, error.options.exit, error.message]).toEqual(['E_CONFIRM', 3, 'the data of db is gone from the master, and the reader on worker-1, worker-2 still has a copy; nothing was changed']);
  expect(error.options.hint).toContain('2srv app db promote-reader --node worker-1');
  expect(asked).toEqual(['198.51.100.2', '198.51.100.3']);
  // Both the plan and the deploy ask.
  expect((await failure(postgresHooks.stateful.plan(c, {}))).code).toBe('E_CONFIRM');
  expect((await failure(postgresHooks.stateful.beforeUpload(c))).code).toBe('E_CONFIRM');
  // A master that was set up again has nothing to promote with yet.
  state = 'new';
  expect((await assertWriterData(c)).join()).toContain('docker stop two-prod-db on the master, then 2srv app db promote-reader --node worker-1');
  held = '';
  expect(await assertWriterData(c)).toEqual([]);
  held = 'copy'; state = 'present'; asked.length = 0;
  expect(await assertWriterData(c)).toEqual([]);
  expect(asked).toEqual([]);
});

test('promotion names a reader that has more, refuses the older one, and leaves what it could not compare', async () => {
  const c = ctx(parse(postgres({ readers: [...readers, { node: 'worker-2' }] }))), lines = captured(), scripts: string[] = [];
  const facts: Record<string, object> = { '198.51.100.2': { ...up, lastChange: '2027-02-02T10:14:55Z' }, '198.51.100.3': { ...up, received: 11 * seg, lastChange: '2027-02-02T10:14:57Z' } };
  readerOperations.remote = async (_host, script) => { scripts.push(script); return script.startsWith('docker inspect') ? 'false\n' : '{"failed":null,"freeBytes":99999999}'; };
  satelliteOperations.remote = async (host, script) => { if (script.includes('json_build_object')) return JSON.stringify(facts[hostOf(host)]); return script.includes('replication.pgpass') ? `*:*:*:two_replicator:${'b'.repeat(64)}\n` : '1000\n'; };
  await postgresCommand(c, 'promote-reader', ['--node', 'worker-1']);
  expect(lines.join('\n')).toContain('The reader on worker-2 has newer data: its last change is 2027-02-02T10:14:57Z.');
  expect(lines.join('\n')).toContain('Use the newer one: 2srv app db promote-reader --node worker-2');
  const error = await failure(postgresCommand(c, 'promote-reader', ['--node', 'worker-1', '--apply']));
  expect([error.code, error.message]).toEqual(['E_CONFIRM', expect.stringContaining('Promoting worker-1 would delete it; nothing was changed')]);
  expect(scripts.join()).not.toContain('pg_basebackup');
  lines.length = 0;
  await postgresCommand(c, 'promote-reader', ['--node', 'worker-2']);
  expect(lines.join('\n')).toContain('The data is then copied to worker-1 again, over what is there.');
  // A stopped one may have more too: nothing overwrites it unasked.
  facts['198.51.100.2'] = { running: false }; lines.length = 0;
  await postgresCommand(c, 'promote-reader', ['--node', 'worker-2']);
  expect(lines.join('\n')).toContain('The reader on worker-1 does not answer, so it could not be compared.');
  const partial = await failure(postgresCommand(c, 'promote-reader', ['--node', 'worker-2', '--apply']));
  expect([partial.code, partial.message, partial.options.hint]).toEqual(['E_PARTIAL', expect.stringContaining('worker-1 was left as it is'), expect.stringContaining('reseed --node worker-1 --apply')]);
});

test('reseed refuses a reader of another database and says when changes are deleted', async () => {
  const c = ctx(parse(postgres({ readers }))), lines = captured();
  let system = '1';
  readerOperations.remote = async (_host, script) => script.includes('json_build_object') ? JSON.stringify(writer(slot(gone), { system: '2' })) : '9000 0 1000\n';
  satelliteOperations.remote = async () => JSON.stringify({ ...up, system, lsn: 12 * seg });
  const error = await failure(postgresCommand(c, 'reseed', ['--node', 'worker-1']));
  expect([error.code, error.options.hint]).toEqual(['E_CONFIRM', expect.stringContaining('promote-reader --node worker-1')]);
  system = '2';
  await postgresCommand(c, 'reseed', ['--node', 'worker-1']);
  expect(lines.join('\n')).toContain('has changes that the writer does not have. They are deleted.');
});

test('a deploy and its plan leave a reader with data the writer lacks as it is; any other is deployed', async () => {
  const c = parse(postgres({ readers })), lines = captured(), log: string[] = [];
  const writers: Record<string, WriterFacts> = {
    diverged: writer(slot(gone), { timeline: 2, forks: [{ timeline: 1, lsn: 5 * seg }], system: '7001' }),
    // Lost WAL only: it holds nothing of its own.
    lost: writer(slot({ ...gone, walStatus: 'lost', restart: null }), { system: '7001' }),
    // Refused where it is installed, with its own message.
    empty: writer(slot(gone), { system: '7002' }),
    streaming: writer(slot(), { system: '7001' }),
  };
  let facts: WriterFacts, answers = true;
  readerOperations.remote = async (_host, script) => script.includes('two_reader_') && script.includes("'forks'") ? JSON.stringify(facts) : `${'a'.repeat(64)}\n1\n7001\n`;
  satelliteOperations.upload = async () => { log.push('upload'); };
  satelliteOperations.remote = async (_host, script) => {
    if (script.startsWith('cat ')) return '{"worker-1":true}';
    if (script.includes('pg_basebackup')) { log.push('install'); return 'streaming\n'; }
    if (!script.includes('json_build_object')) return '';
    if (!answers) throw new Error('ssh exited 255');
    return JSON.stringify({ ...up, system: '7001', lsn: 6 * seg });
  };
  const deploy = async (state: string) => { log.length = 0; lines.length = 0; facts = writers[state]!; await (await openSatellites(c, extensionFor(c, 'db')!))!.rollOut(); return [...log]; };
  expect(await deploy('diverged')).toEqual([]);
  expect(lines.join('\n')).toContain('worker-1: the reader has data the writer does not have; a deploy leaves it running as it is.');
  expect(lines.join('\n')).toContain('2srv app db promote-reader --node worker-1');
  for (const state of ['lost', 'empty', 'streaming']) expect([state, await deploy(state)]).toEqual([state, ['upload', 'install']]);
  answers = false;
  expect(await deploy('diverged')).toEqual(['upload', 'install']);
  answers = true;
  const planned = async (state: string, before: unknown = { readers }) => { facts = writers[state]!; return planDiverged(ctx(c), before); };
  expect(await planned('diverged')).toEqual([expect.stringContaining('worker-1: the reader has data the writer does not have; a deploy leaves it running as it is.')]);
  expect(await planned('diverged', {})).toEqual([]); // Not deployed yet.
  for (const state of ['lost', 'empty', 'streaming']) expect(await planned(state)).toEqual([]);
});
