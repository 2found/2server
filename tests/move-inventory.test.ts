import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appSchema } from '../src/modules/apps/domain/schema';
import { deployScript } from '../src/modules/apps/infrastructure/runtime';
import { configSchema, type Config } from '../src/modules/config/application/config';
import { extensionMove } from '../src/modules/extensions/application/move';
import { extensionFor, extensionRegistry, withExtensionDomains } from '../src/modules/extensions/application/registry';
import type { Extension } from '../src/modules/extensions/domain/types';
import { compileDefinition } from '../src/modules/extensions/infrastructure/definition';
import { inventoryOperations, moveInventory } from '../src/modules/move/application/inventory';
import { run } from '../src/shared/infrastructure/process';

const digest = `ghcr.io/example/api@sha256:${'a'.repeat(64)}`;
const config = configSchema.parse({ version: 1, name: 'prod', ssh: { kind: 'ssh', host: '203.0.113.10', user: 'root' }, edge: { mode: 'managed' } });
// Every branch of deployScript's `docker run`: replicas, volumes, a health
// command, capabilities, labels, a command and a pre-deploy step; then a worker.
const deployApps = [
  { name: 'api', image: digest, port: 3000, replicas: 2, memoryMb: 256, cpus: 0.5, command: ['node', 'server.js'],
    capabilities: ['NET_BIND_SERVICE'], labels: { 'com.example.team': "it's", 'cloud-metadata': 'allow' },
    healthCheck: { command: ['wget', '-qO-', 'http://127.0.0.1:3000/healthz'] },
    volumeMounts: [{ name: 'uploads', mountPath: '/uploads' }, { name: 'assets', mountPath: '/assets', readOnly: true }],
    instanceEnv: { INSTANCE: 'api-${generation}' }, preDeploy: { command: ['node', 'migrate.js'] } },
  { name: 'jobs', kind: 'worker', image: digest, port: 3000, memoryMb: 128, cpus: 0.25 },
].map(a => appSchema.parse(a));
const savedPath = join(import.meta.dir, 'fixtures/deploy-script.sh');
const deployText = () => deployApps.map(a => deployScript(config, a, '00000000-0000-0000-0000-000000000000')).join('\n')
  .replace(/two-predeploy-([a-z]+)-[0-9a-f-]{36}/g, 'two-predeploy-$1-ID'); // random per render

test('deployScript text is unchanged', async () => {
  expect(deployText()).toBe(await Bun.file(savedPath).text());
});

// Every VM workload needs an author's decision: a hook of its own, a `move` entry
// for the stateful engine (even empty), or living outside the VM. A YAML-only
// service recipe has no code and is always a plain copy.
const answered = (e: Extension) => !!(e.source || e.move || e.stateful?.move || e.runtimeEngine === 'service');

test('every definition in the catalog has a move answer, and a new one without fails', () => {
  expect(extensionRegistry.filter(e => !answered(e)).map(e => e.name)).toEqual([]);
  const stateful = compileDefinition({ apiVersion: '2server.app/v1', kind: 'ExtensionDefinition', metadata: { name: 'queue' }, hook: 'queue', schema: { type: 'object' } },
    { queue: { stateful: { files() {} } } });
  const external = compileDefinition({ apiVersion: '2server.app/v1', kind: 'ExtensionDefinition', metadata: { name: 'proxy' }, hook: 'proxy', schema: { type: 'object' } },
    { proxy: { async deploy() {} } });
  expect([stateful, external].filter(answered)).toEqual([]);
  // At run time a workload with no answer stops the move instead of being skipped.
  const answer = extensionMove(config, config, { ...external, name: 'proxy' }, external);
  expect(answer.unit).toBeUndefined();
  expect(answer.blockers).toMatchObject([{ code: 'no-move-answer', subject: 'proxy' }]);
});

test('a named instance keeps the move declaration of its template', () => {
  const named = { ...config, extensionApps: { db: { template: 'postgres', spec: { passwordEnv: 'P', adminPasswordEnv: 'A', migrationPasswordEnv: 'M' }, secrets: {}, webhooks: [] } } } as unknown as Config;
  const bound = extensionFor(named, 'db')!.stateful!;
  expect(bound.move).toBe(extensionRegistry.find(e => e.name === 'postgres')!.stateful!.move);
  expect(typeof bound.files).toBe('function');
});

const realRemote = inventoryOperations.remote;
afterEach(() => { inventoryOperations.remote = realRemote; });

interface Vm { paths?: string[]; bundles?: unknown[]; timers?: Record<string, string>; containers?: unknown[]; volumes?: unknown[]; hosts?: string[] | 'stopped' | 'unreadable'; retired?: string[]; apps?: unknown[] }
// Answers the read script from a description of the old VM: every path asked
// about exists and every unit root holds a bundle unless the test says otherwise.
function fakeHosts(vm: Vm, onNew = 'ok') {
  const scripts: { host: 'old' | 'new'; script: string }[] = [];
  const to = { ...config, ssh: { kind: 'ssh' as const, host: '198.51.100.20', user: 'root', port: 22 } };
  inventoryOperations.remote = async (c: Config, script: string) => {
    const host = c.ssh.kind === 'ssh' && c.ssh.host === to.ssh.host ? 'new' : 'old';
    scripts.push({ host, script });
    if (host === 'new') return onNew + '\n';
    const list = (start: string) => [...(script.split(`\n${start} in `)[1]?.split(';')[0].matchAll(/'([^']*)'/g) ?? [])].map(m => m[1]);
    const roots = [...(script.split('names its images.\nfor p in ')[1]?.split(';')[0].matchAll(/'([^']*)'/g) ?? [])].map(m => m[1]);
    return JSON.stringify({
      paths: vm.paths ?? list('for p'), bundles: vm.bundles ?? roots.map(path => ({ path, images: [{ ref: 'example/image:1', local: false }] })),
      timers: vm.timers ?? {}, containers: vm.containers ?? [], volumes: vm.volumes ?? [], hosts: vm.hosts ?? [], retired: vm.retired ?? [], apps: vm.apps ?? [],
    });
  };
  return { to, scripts };
}

const serverWith = (extra: Record<string, unknown>) => configSchema.parse({ version: 1, name: 'prod', ssh: { kind: 'ssh', host: '203.0.113.10', user: 'root' }, edge: { mode: 'managed' }, ...extra });

test('every shipped template yields a unit or a note saying it runs elsewhere', async () => {
  const c = serverWith({
    extensionApps: Object.fromEntries(extensionRegistry.map(e => [`t-${e.cliName}`, { template: e.cliName, spec: e.template ?? {} }])),
    extensions: { services: { search: { image: 'example/search:1', dataPath: '/opt/2server/data/search' } } },
  });
  const { to } = fakeHosts({ hosts: withExtensionDomains(c).domains.flatMap(d => d.hosts) });
  const inventory = await moveInventory(c, to, []);
  expect(inventory.blockers).toEqual([]);
  const external = extensionRegistry.filter(e => e.source).map(e => `t-${e.cliName}`);
  expect(external.length).toBeGreaterThan(0);
  expect(inventory.notes.sort()).toEqual(external.map(n => `${n}: runs at the provider, not on this VM`).sort());
  expect(inventory.units.map(u => u.name).sort()).toEqual([...extensionRegistry.filter(e => !e.source).map(e => `t-${e.cliName}`), 'search'].sort());
  const beforeOpen = inventory.units.filter(u => u.start === 'before-open').map(u => u.name).sort();
  expect(beforeOpen).toEqual(['t-meilisearch', 't-nats', 't-postgres', 't-redis']);
  for (const unit of inventory.units) {
    expect(unit.paths.length, unit.name).toBeGreaterThan(0);
    expect(unit.images, unit.name).toEqual([{ ref: 'example/image:1', local: false }]);
    for (const script of Object.values(unit.scripts)) if (script) await run(['bash', '-n'], script);
  }
  // Instances never share data: each keeps its own root and data directory.
  expect(inventory.units.find(u => u.name === 't-postgres')!.paths).toEqual(['/opt/2server/extensions/t-postgres', '/opt/2server/data/t-postgres', '/opt/2server/backups/t-postgres']);
  expect(inventory.units.find(u => u.name === 'search')!.kind).toBe('service');
});

test('a domain without a site, or a stopped edge, blocks before anything stops', async () => {
  const c = serverWith({ domains: [{ name: 'web', zone: 'example.com', hosts: ['example.com', 'www.example.com'], upstream: { kind: 'proxy', target: 'web:80' } }] });
  const blockers = async (hosts: Vm['hosts']) => (await moveInventory(c, fakeHosts({ hosts }).to, [])).blockers.map(b => [b.code, b.subject]);
  expect(await blockers(['example.com', 'www.example.com'])).toEqual([]);
  expect(await blockers(['example.com'])).toEqual([['unpublished-domain', 'domain:web']]);
  expect(await blockers('stopped')).toEqual([['edge-stopped', 'edge']]);
});

const database = { passwordEnv: 'PG', adminPasswordEnv: 'PG_ADMIN', migrationPasswordEnv: 'PG_MIGRATION' };
const bucketServer = () => serverWith({
  ssh: { kind: 'gcp', project: 'acme', zone: 'asia-southeast1-b', instance: 'old' }, backupStorage: { kind: 'gcs' },
  extensions: { postgres: { ...database, backup: {} } },
});
const unitFile = (name: string) => `[Unit]\nDescription=${name}\n`;

test('postgres waits as a standby, opens by promotion and brings only the timers the old VM has', async () => {
  const c = bucketServer();
  const metrics = 'two-prod-postgres-metrics', backup = 'two-prod-postgres-backup';
  const { to, scripts } = fakeHosts({
    bundles: [{ path: '/opt/2server/extensions/postgres', images: [{ ref: '2server/postgres:abc', local: true }] }],
    timers: { [`${metrics}.timer`]: unitFile('m'), [`${metrics}.service`]: unitFile('ms'), [`${backup}.timer`]: unitFile('b'), [`${backup}.service`]: unitFile('bs') },
  });
  const inventoryTarget = { ...c, ssh: to.ssh, backupStorage: undefined, extensions: { ...c.extensions, postgres: { ...c.extensions.postgres!, backup: { ...c.extensions.postgres!.backup!, destination: 'gs://acme-asia-southeast1-prod-2server-backup/pgbackrest/prod' } } } };
  const inventory = await moveInventory(c, inventoryTarget, []);
  const [unit] = inventory.units;
  expect(unit).toMatchObject({ name: 'postgres', kind: 'template', start: 'before-open', images: [{ ref: '2server/postgres:abc', local: true }] });
  expect(unit.timers).toEqual([`${metrics}.timer`, `${backup}.timer`]);
  expect(unit.scripts.settle).toContain('CHECKPOINT');
  expect(unit.scripts.start).toContain('standby.signal');
  expect(unit.scripts.start).toContain('recovery_target_timeline=current');
  expect(unit.scripts.start).toContain('archive-get %f');
  // Timers are installed before the switch and only start once the move opens.
  expect(unit.scripts.start).toContain(`> '/etc/systemd/system/${backup}.service'`);
  expect(unit.scripts.start).not.toContain('systemctl enable');
  expect(unit.scripts.open).toContain('pg_promote');
  expect(unit.scripts.open).toContain(`systemctl enable --now '${metrics}.timer' '${backup}.timer'`);
  expect(unit.scripts.stop).toContain('systemctl disable --now');
  expect(unit.scripts.resume).toContain('systemctl enable --now');
  expect(unit.scripts.facts).toContain('system_identifier');
  expect(inventory.blockers).toEqual([]);
  expect(scripts.at(-1)).toMatchObject({ host: 'new' });
  expect(scripts.at(-1)!.script).toContain('repo-ls');
  // It runs a container there, so a preview only announces it. Nothing is built.
  expect(scripts.at(-1)!.script).not.toContain('docker build');
  const count = scripts.length;
  const preview = await moveInventory(c, inventoryTarget, [], false);
  expect(scripts.slice(count).map(s => s.host)).toEqual(['old']);
  expect(preview.notes.join()).toContain('backup-repository is checked when the move runs');
  for (const { script } of scripts) await run(['bash', '-n'], script);
});

test('postgres blocks a changed backup bucket and a repository the new VM cannot read', async () => {
  const c = bucketServer();
  const { to } = fakeHosts({}, 'failed');
  const moved = { ...c, ssh: { ...c.ssh, zone: 'us-central1-a', instance: 'new' } as Config['ssh'] };
  inventoryOperations.remote = (remote => async (at: Config, script: string) => remote(at === moved ? to : at, script))(inventoryOperations.remote);
  const inventory = await moveInventory(c, moved, ['backup-destination', 'postgres']);
  expect(inventory.blockers.map(b => [b.code, b.subject])).toEqual([['backup-destination', 'postgres'], ['backup-repository', 'postgres']]);
  expect(inventory.blockers[0].fix).toContain('gs://acme-asia-southeast1-prod-2server-backup/pgbackrest/prod');
  expect((await moveInventory(c, fakeHosts({}).to, [])).checked).toEqual(['postgres backup-repository']);
  const fresh = fakeHosts({}, 'waiting');
  const early = await moveInventory(c, fresh.to, []);
  expect(early.blockers.map(b => b.code)).toEqual(['backup-destination']); // ssh is no longer GCP
  expect(early.notes).toContain('postgres: backup-repository is checked once its image is on the new VM');
});

test('native Apps move the colour they serve, with the volumes that exist', async () => {
  const running = appSchema.parse({ name: 'api', image: digest, port: 3000, replicas: 2, memoryMb: 128, cpus: 0.5, volumeMounts: [{ name: 'uploads', mountPath: '/uploads' }] });
  const c = serverWith({ apps: [{ ...running, replicas: 3 }, { ...running, name: 'later' }] });
  const volume = (name: string, app = 'api') => ({ name, driver: 'local', options: false, labels: { 'io.2server.owner': 'prod', 'io.2server.app': app } });
  const { to } = fakeHosts({
    apps: [{ name: 'api', color: 'green', release: 'r1', app: running }],
    volumes: [volume('two-prod-api-uploads-green'), volume('two-prod-api-uploads-green-2'), volume('two-prod-api-uploads-blue'), volume('two-prod-gone-data-blue', 'gone')],
    retired: ['old-cache'],
  });
  const inventory = await moveInventory(c, to, []);
  expect(inventory.units).toHaveLength(1);
  const [unit] = inventory.units;
  expect(unit).toMatchObject({ name: 'api', kind: 'app', start: 'after-open', paths: ['/opt/2server/apps/api'], images: [{ ref: digest, local: false }] });
  expect(unit.volumes).toEqual(['two-prod-api-uploads-green', 'two-prod-api-uploads-green-2', 'two-prod-api-uploads-blue']);
  // The serving release, two replicas, not the three the config now asks for.
  expect(unit.scripts.start).toContain("--name 'two-prod-api-green-2'");
  expect(unit.scripts.start).not.toContain('two-prod-api-green-3');
  expect(unit.scripts.start).toContain("src=two-prod-api-uploads-green-2,dst=/uploads");
  expect(unit.scripts.start).toContain('/releases/r1/app.env');
  expect(unit.scripts.start).toContain("rm -f '/opt/2server/apps/api/previous'");
  for (const script of Object.values(unit.scripts)) if (script) await run(['bash', '-n'], script);
  expect(inventory.notes).toEqual([
    'later: not deployed on this VM; nothing of it moves',
    'volume two-prod-gone-data-blue belongs to no configured App or template; it does not move',
    'old-cache was removed; its kept data does not move',
  ]);
});

test('what cannot move is reported, and only unmanaged things can be left behind', async () => {
  const adopted = appSchema.parse({ name: 'shop', image: digest, port: 3000, memoryMb: 128, cpus: 0.5, compose: { project: 'shop', services: { blue: 'blue', green: 'green' }, containers: { blue: 'shop-blue', green: 'shop-green' }, upstreamFile: '/srv/shop.caddy', upstreamName: 'up_shop' } });
  const c = serverWith({ apps: [adopted, { name: 'api', image: digest, port: 3000, memoryMb: 128, cpus: 0.5 }], extensions: { redis: { passwordEnv: 'REDIS' } },
    domains: [{ name: 'web', zone: 'example.com', hosts: ['example.com'], upstream: { kind: 'import', name: 'up_two_api' } }] });
  const container = (name: string, labels: Record<string, string> = {}, mounts: unknown[] = []) => ({ name, running: true, labels, mounts });
  const vm: Vm = {
    apps: [{ name: 'api', color: 'blue', release: '', app: {} }],
    containers: [
      container('caddy', { 'com.docker.compose.project': 'two-server-edge' }),
      container('shop-blue'), container('stray'), container('two-prod-recovery-x', { 'io.2server.owner': 'prod' }),
      container('two-prod-redis', { 'io.2server.owner': 'prod', 'com.docker.compose.project': 'two-prod-redis', 'com.docker.compose.project.working_dir': '/opt/2server/extensions/redis/releases/1' },
        [{ name: 'redis-nfs', path: '/extra' }, { name: 'f'.repeat(64), path: '/tmp/x' }]),
    ],
    volumes: [{ name: 'redis-nfs', driver: 'local', options: true, labels: {} }],
    hosts: ['example.com', 'old.example.com'],
  };
  const { to } = fakeHosts(vm);
  const inventory = await moveInventory(c, to, ['container:stray', 'host:old.example.com']);
  expect(inventory.blockers.map(b => `${b.code} ${b.subject}`)).toEqual(['adopted shop', 'app-release api', 'volume-driver redis-nfs']);
  expect(inventory.notes).toContain('container two-prod-recovery-x is not part of the config; it does not move');
  expect(inventory.notes).toContain('redis: data in the unnamed volume two-prod-redis has at /tmp/x does not move');
  const unnamed = await moveInventory(c, to, []);
  expect(unnamed.blockers.map(b => b.subject)).toContain('container:stray');
  expect(unnamed.blockers.map(b => b.subject)).toContain('host:old.example.com');
  fakeHosts({ ...vm, hosts: 'unreadable', containers: [], volumes: [], apps: [], bundles: [] });
  const blind = await moveInventory({ ...c, edge: { ...c.edge, mode: 'existing' } }, to, []);
  expect(blind.blockers.map(b => `${b.code} ${b.subject}`)).toEqual(['adopted edge', 'adopted shop', 'edge-unreadable edge']);
  expect(blind.units).toEqual([]);
  expect(blind.notes).toContain('redis: not deployed on this VM; nothing of it moves');
});

test('Soot moves through host.py, which starts the copied release without a control snapshot', async () => {
  const host = fileURLToPath(new URL('../src/modules/extensions/infrastructure/templates/soot/host.py', import.meta.url));
  const program = String.raw`
import builtins, importlib.util, os, tempfile
from pathlib import Path
spec = importlib.util.spec_from_file_location('soot_host', ${JSON.stringify(host)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
with tempfile.TemporaryDirectory() as root:
    root = str(Path(root).resolve())
    os.symlink('releases/11111111-1111-4111-8111-111111111111', Path(root) / 'current')
    q = {'root': root, 'instance': 'alpha', 'container': 'two-server-alpha-soot', 'action': 'move-start'}
    original_open = builtins.open
    builtins.open = lambda path, *a, **kw: original_open(Path(root) / 'lock' if str(path).startswith('/var/lock/') else path, *a, **kw)
    calls = []
    m.owner = lambda q: None
    m.inspect = lambda q: (_ for _ in ()).throw(AssertionError('inspect needs a control snapshot'))
    m.command = lambda argv, timeout=180: calls.append(argv[1]) or ''
    m.start = lambda q, release, initialize=False: calls.append(['start', release.name])
    m.stop_join = lambda q: calls.append('stop_join')
    m.container = lambda q: None
    assert m.mutate(q) == {'started': True}
    assert calls == [['start', '11111111-1111-4111-8111-111111111111'], 'update']
    calls.clear()
    assert m.mutate({**q, 'action': 'move-stop'}) == {'stopped': True} and calls == []
    m.container = lambda q: {'State': {'Running': True}}
    assert m.mutate(q) == {'started': True} and calls == ['update']
    calls.clear()
    m.mutate({**q, 'action': 'move-stop'})
    assert calls == ['stop_join']
    def foreign(q): raise RuntimeError('foreign_container')
    m.container = foreign
    for action in ['move-start', 'move-stop']:
        try:
            m.mutate({**q, 'action': action}); raise AssertionError('foreign container accepted')
        except RuntimeError as e:
            assert str(e) == 'foreign_container'
    builtins.open = original_open
print('move actions verified')
`;
  expect((await run(['python3', '-B', '-c', program])).trim()).toBe('move actions verified');
});
