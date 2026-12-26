// A server with an existing Caddy and adopted Compose Apps: what moves, what
// blocks, and what the VM scripts do. The old VM is a description; the real one
// is in adopted-move-runtime.test.ts.
import { afterEach, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { adoptedMoveUnit } from '../src/modules/apps/application/move';
import { appSchema } from '../src/modules/apps/domain/schema';
import { composeOperations, rollbackCompose } from '../src/modules/apps/infrastructure/compose';
import { savedComposeScript } from '../src/modules/apps/infrastructure/compose-move';
import { configSchema } from '../src/modules/config/application/config';
import type { VmContainer } from '../src/modules/domains/application/edge-move';
import { inventoryOperations, moveInventory } from '../src/modules/move/application/inventory';
import { setSessionState } from '../src/shared/infrastructure/operator-state';
import { run } from '../src/shared/infrastructure/process';

const digest = `ghcr.io/example/api@sha256:${'a'.repeat(64)}`;
const adopted = (name: string) => appSchema.parse({ name, image: digest, port: 3000, memoryMb: 128, cpus: 0.5,
  compose: { project: name, services: { blue: `${name}-blue`, green: `${name}-green` }, containers: { blue: `prod-${name}-blue`, green: `prod-${name}-green` },
    upstreamFile: `/opt/edge/upstreams/${name}.caddy`, upstreamName: `up_${name}` } });
const apps = [adopted('shop'), adopted('blog')];
const config = configSchema.parse({ version: 1, name: 'prod', ssh: { kind: 'ssh', host: '203.0.113.10', user: 'root' },
  edge: { mode: 'existing', container: 'caddy', network: 'web' }, apps,
  domains: [{ name: 'shop', zone: 'example.com', hosts: ['shop.example.com'], upstream: { kind: 'import', name: 'up_shop' } }] });
const to = { ...config, ssh: { ...config.ssh, host: '198.51.100.20' } as typeof config.ssh };

const labels = (service: string, more: Record<string, string> = {}) => ({ 'com.docker.compose.project': 'edge', 'com.docker.compose.service': service,
  'com.docker.compose.project.working_dir': '/opt/edge', 'com.docker.compose.project.config_files': '/opt/edge/compose.yml,/opt/2server/edge.override.json', ...more });
const container = (name: string, more: Partial<VmContainer> = {}): VmContainer => ({ name, running: true, labels: {}, mounts: [], binds: [], restart: 'unless-stopped', networks: ['web'], ...more });
const caddy = () => container('caddy', { labels: labels('caddy'), image: `sha256:${'c'.repeat(64)}`, networks: ['web', 'edge_default'],
  mounts: [{ name: 'edge_caddy_data', path: '/data' }],
  binds: [{ source: '/opt/edge/Caddyfile', path: '/etc/caddy/Caddyfile' }, { source: '/opt/edge/upstreams', path: '/etc/caddy/upstreams' }, { source: '/opt/2server/edge', path: '/etc/2server' }] });
const app = (name: string, color = 'blue') => container(`prod-${name}-${color}`, { labels: { 'com.docker.compose.project': name, 'com.docker.compose.service': `${name}-${color}` }, mounts: [{ name: `${name}-files`, path: '/files' }] });
const template = (name: string, more: object = {}) => ({ name, owner: 'prod', app: name, current: 'blue', sameImage: true, route: true,
  services: { [`${name}-blue`]: { image: digest }, [`${name}-green`]: { image: digest } }, volumes: { files: `${name}-files` }, networks: { web: 'web', old: `${name}_default` }, ...more });
const oldVm = () => ({
  paths: ['/opt/2server/apps/shop', '/opt/2server/apps/blog'], bundles: [], timers: {}, retired: [],
  containers: [caddy(), app('shop'), app('blog'), container('cron-runner')],
  volumes: ['edge_caddy_data', 'shop-files', 'blog-files'].map(name => ({ name, driver: 'local', options: false, labels: {} })),
  hosts: ['shop.example.com', 'legacy.example.com'], sites: ['shop'], override: '{"services":{}}',
  networks: [{ name: 'web', driver: 'bridge', project: '' }, { name: 'edge_default', driver: 'bridge', project: 'edge' }],
  composeChecks: [{ dir: '/opt/edge', envFiles: ['/opt/edge/caddy.env'] }], logFiles: [] as string[],
  apps: apps.map(a => ({ name: a.name, color: 'blue', release: '', app: a })),
  templates: apps.map(a => template(a.name)),
});
type Vm = ReturnType<typeof oldVm>;

const realRemote = inventoryOperations.remote;
afterEach(() => { inventoryOperations.remote = realRemote; });
let read = '';
async function inventoryOf(change: (vm: Vm) => void = () => {}, leaveBehind: string[] = ['container:cron-runner', 'host:legacy.example.com'], c = config) {
  const vm = oldVm();
  change(vm);
  inventoryOperations.remote = async (_c, script) => { read = script; return JSON.stringify(vm); };
  return moveInventory(c, to, leaveBehind);
}
const found = (inventory: Awaited<ReturnType<typeof inventoryOf>>) => inventory.blockers.map(b => `${b.code} ${b.subject}`);
const syntax = async (inventory: Awaited<ReturnType<typeof inventoryOf>>) => {
  for (const unit of inventory.units) for (const script of Object.values(unit.scripts)) if (script) await run(['bash', '-n'], script);
};

test('foreign containers and hand-written hosts are listed and block until they are named', async () => {
  const unnamed = await inventoryOf(undefined, []);
  expect(found(unnamed)).toEqual(['unmanaged-container container:cron-runner', 'unmanaged-host host:legacy.example.com']);
  expect(unnamed.blockers[0]!.fix).toContain('Adopt it');
  expect(unnamed.blockers[1]!.reason).toContain('no maintenance page');
  expect(unnamed.blockers[1]!.fix).toContain('adoptDns');
  await run(['bash', '-n'], read);

  const inventory = await inventoryOf();
  expect(found(inventory)).toEqual([]);
  expect(inventory.notes).toEqual([
    'existing Caddy (Compose project edge) moves with /opt/edge and volume edge_caddy_data',
    'container:cron-runner is left behind: it stays on the old VM until server move finish stops it',
    'host:legacy.example.com is left behind: it has no maintenance page, and its DNS record keeps pointing at the old VM, which server move finish empties',
  ]);
  await syntax(inventory);
});

test('the edge starts before the switch and keeps its page; adopted Apps move the colour they serve', async () => {
  const inventory = await inventoryOf();
  expect(inventory.units.map(u => [u.name, u.kind, u.start])).toEqual([['edge', 'service', 'before-open'], ['shop', 'app', 'after-open'], ['blog', 'app', 'after-open']]);
  const [edge, shop] = inventory.units;
  expect(edge).toMatchObject({ paths: ['/opt/edge'], volumes: ['edge_caddy_data'], images: [{ ref: `sha256:${'c'.repeat(64)}`, local: true }] });
  expect(edge!.scripts.stop).toStartWith(':');
  expect(edge!.scripts.start).toContain("docker network create 'web'");
  // Compose creates the networks of its own project.
  expect(edge!.scripts.start).not.toContain("network create 'edge_default'");
  expect(edge!.scripts.start).toContain("-f '/opt/edge/compose.yml' -f '/opt/2server/edge.override.json' up -d --no-deps --no-build --pull never --force-recreate 'caddy'");
  expect(edge!.scripts.start).toContain('> /opt/2server/edge.override.json');

  expect(shop).toMatchObject({ paths: ['/opt/2server/apps/shop'], volumes: ['shop-files'], images: [{ ref: digest, local: false }] });
  expect(shop!.scripts.start).toContain("docker network create 'shop_default'");
  expect(shop!.scripts.start).toContain("up -d --no-deps --pull never 'shop-blue'");
  expect(shop!.scripts.start).not.toContain("'shop-green'");
  expect(shop!.scripts.resume).toContain("docker update --restart='unless-stopped' 'prod-shop-blue'");
  expect(shop!.scripts.resume).toContain("docker start 'prod-shop-blue'");
});

test('other services of the Caddy project start once the move opens; a stopped one stays behind', async () => {
  const inventory = await inventoryOf(vm => {
    vm.containers.push(container('edge-imgproxy-1', { labels: labels('imgproxy'), image: 'ghcr.io/example/imgproxy:v3' }),
      container('edge-debug-1', { labels: labels('debug'), running: false }));
  });
  expect(found(inventory)).toEqual([]);
  const sidecars = inventory.units.find(u => u.name === 'edge-services')!;
  expect(sidecars).toMatchObject({ start: 'after-open', paths: [], images: [{ ref: 'ghcr.io/example/imgproxy:v3', local: true }] });
  expect(sidecars.scripts.stop).toContain("docker stop 'edge-imgproxy-1'");
  expect(sidecars.scripts.start).toContain("--force-recreate 'imgproxy'");
  expect(sidecars.scripts.start).not.toContain('debug');
  expect(inventory.units[0]!.scripts.start).not.toContain('imgproxy');
  expect(inventory.notes).toContain('container edge-debug-1 of the Caddy project is stopped; it is not started on the new VM');
  await syntax(inventory);
});

test('the edge read script tells an included file that leaves the project directory', async () => {
  const program = /const outsideInclude = String\.raw`([^`]*)`/.exec(await Bun.file(join(import.meta.dir, '../src/modules/domains/infrastructure/edge-move.ts')).text())![1]!;
  const dir = await mkdtemp(join(tmpdir(), 'bsz6-include-'));
  const outside = async (text: string) => {
    await Bun.write(join(dir, 'compose.yml'), text);
    return (await Bun.spawn(['awk', program, join(dir, 'compose.yml')]).exited) === 0;
  };
  try {
    for (const text of ['include:\n  - ../common/compose.yml\n', 'include:\n  - path: /opt/shared/x.yaml\n', 'services:\n  a:\n    extends:\n      file: ../base.yml\n      service: a\n', 'services:\n  a:\n    extends: {file: "/opt/base.yml", service: a}\n'])
      expect(await outside(text), text).toBe(true);
    for (const text of ['include:\n  - ./parts/db.yml\n  - more.yml\nservices: {}\n', 'services:\n  a:\n    command: [caddy, --config, /etc/caddy/x.yaml]\n    volumes:\n      - ./x.yml:/etc/x.yml\n'])
      expect(await outside(text), text).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a source outside the project directory, or a directory a move may not write, blocks', async () => {
  const outside = await inventoryOf(vm => { vm.containers[0]!.binds!.push({ source: '/etc/ssl/site.pem', path: '/certs/site.pem' }, { source: '/var/run/docker.sock', path: '/var/run/docker.sock' }); });
  expect(found(outside)).toEqual(['edge-path edge']);
  expect(outside.blockers[0]!.reason).toBe('caddy mounts /etc/ssl/site.pem is outside the Caddy project directory /opt/edge, so it does not move');

  expect(found(await inventoryOf(vm => { vm.composeChecks = [{ dir: '/opt/edge', envFiles: ['/srv/secrets/caddy.env'] }]; }))).toEqual(['edge-path edge']);
  expect(found(await inventoryOf(vm => { vm.composeChecks = [{ dir: '/opt/edge', unreadable: true } as never]; }))).toEqual(['edge-compose edge']);
  const lost = await inventoryOf(vm => { vm.override = undefined as never; });
  expect(found(lost)).toEqual(['edge-path edge']);
  // Bootstrap refuses a server that is in use; setup adopts its Caddy again.
  expect(lost.blockers[0]!.fix).toContain('2srv setup --apply');

  const inDirectory = (dir: string) => (vm: Vm) => {
    vm.containers[0] = { ...caddy(), labels: labels('caddy', { 'com.docker.compose.project.working_dir': dir, 'com.docker.compose.project.config_files': `${dir}/compose.yml` }),
      binds: [{ source: `${dir}/Caddyfile`, path: '/etc/caddy/Caddyfile' }] };
    vm.composeChecks = [{ dir, envFiles: [] }];
  };
  for (const [dir, code] of [['/home/deploy', 'edge-path'], ['/etc/caddy', 'unsafe-path'], ['/var', 'unsafe-path'], ['/srv', 'unsafe-path'], ['/root/edge', 'unsafe-path']]) {
    const inventory = await inventoryOf(inDirectory(dir!));
    expect(inventory.blockers.map(b => b.code), dir).toContain(code!);
    // Neither measured nor copied: the preview still lists every blocker.
    if (code === 'unsafe-path') expect(inventory.units.find(u => u.name === 'edge')!.paths).toEqual([]);
  }
});

test('a Caddy that is not a Compose project, a log in copied data or a foreign network driver blocks', async () => {
  const bare = await inventoryOf(vm => { vm.containers[0] = container('caddy'); });
  expect(found(bare)).toContain('edge-compose edge');
  expect(bare.units.map(u => u.name)).toEqual(['shop', 'blog']);

  for (const file of ['/data/access.log', '/etc/caddy/upstreams/access.log'])
    expect(found(await inventoryOf(vm => { vm.logFiles = [file]; })), file).toEqual(['edge-logs edge']);
  expect(found(await inventoryOf(vm => { vm.logFiles = ['/var/log/caddy/access.log']; }))).toEqual([]);
  expect(found(await inventoryOf(vm => { vm.networks[0]!.driver = 'macvlan'; }))).toEqual(['edge-network edge']);
});

test('an adopted App that serves something else than its saved template is not moved', async () => {
  const changes: [string, (vm: Vm) => void][] = [
    ['generation', vm => { vm.apps[0]!.color = 'green'; vm.containers.push(app('shop', 'green')); }],
    ['image', vm => { vm.templates[0]!.sameImage = false; }],
    ['route', vm => { vm.templates[0]!.route = false; }],
    ['stopped', vm => { vm.containers[1]!.running = false; }],
    ['owner', vm => { vm.templates[0]!.owner = 'other'; }],
    ['template', vm => { vm.templates.shift(); }],
  ];
  for (const [what, change] of changes) {
    const inventory = await inventoryOf(change);
    expect(found(inventory), what).toEqual(['app-release shop']);
    expect(inventory.units.map(u => u.name), what).toEqual(['edge', 'blog']);
  }
  const moved = configSchema.parse({ ...config, apps: [{ ...apps[0]!, compose: { ...apps[0]!.compose!, upstreamFile: '/opt/upstreams/shop.caddy' } }, apps[1]!] });
  expect(found(await inventoryOf(vm => { vm.apps[0]!.app = moved.apps[0]!; }, undefined, moved))).toEqual(['app-upstream shop']);
});

test('a sidecar that could not be started again, or an image that moved under its tag, blocks', async () => {
  const sidecar = (name: string, more: Partial<VmContainer> = {}, service = 'worker') => (vm: Vm) => { vm.containers.push(container(name, { labels: labels(service), image: 'worker:v1', ...more })); };
  expect(found(await inventoryOf(sidecar('edge-worker-1', { health: 'unhealthy' })))).toEqual(['edge-service edge']);
  expect(found(await inventoryOf(vm => { sidecar('edge-worker-1')(vm); sidecar('edge-worker-2')(vm); }))).toEqual(['edge-service edge']);
  expect(found(await inventoryOf(vm => { Object.assign(vm, { stale: ['caddy'] }); }))).toEqual(['edge-image edge']);
  expect(found(await inventoryOf(vm => { vm.composeChecks = [{ dir: '/opt/edge', outside: true } as never]; }))).toEqual(['edge-path edge']);
  // A one-off of `compose run` is not a service.
  const oneOff = await inventoryOf(vm => { vm.containers.push(container('edge-worker-run-1', { labels: { ...labels('worker'), 'com.docker.compose.oneoff': 'True' } })); });
  expect(found(oneOff)).toEqual([]);
  expect(oneOff.units.map(u => u.name)).toEqual(['edge', 'shop', 'blog']);
});

test('a configured Compose App that runs without an adoption record is not left to stop', async () => {
  const unadopted = await inventoryOf(vm => { vm.apps.shift(); });
  expect(found(unadopted)).toEqual(['app-release shop']);
  const absent = await inventoryOf(vm => { vm.apps.shift(); vm.containers.splice(1, 1); });
  expect(found(absent)).toEqual([]);
  expect(absent.notes).toContain('shop: not deployed on this VM; nothing of it moves');
});

test('a domain the existing Caddy serves by hand, not from a published site, blocks', async () => {
  expect(found(await inventoryOf(vm => { vm.sites = []; }))).toEqual(['unpublished-domain domain:shop']);
});

async function shell(dir: string, script: string): Promise<string> {
  const bin = join(dir, 'bin');
  await mkdir(bin, { recursive: true });
  // Records what it is asked; answers as a VM where the template's image runs.
  await Bun.write(join(bin, 'docker'), `#!/bin/sh
echo "$@" >> ${dir}/docker.log
case "$*" in
  "image inspect -f {{.Id}}"*) echo id1;;
  "inspect -f {{.Image}}"*) echo id1;;
  *com.docker.compose.project*) echo shop;;
  *com.docker.compose.service*) echo shop-blue;;
  "inspect -f {{.State.Running}}"*) echo false;;
esac
`);
  await chmod(join(bin, 'docker'), 0o700);
  return run(['env', `PATH=${bin}${delimiter}${process.env.PATH}`, 'bash', '-se'], `set -euo pipefail\n${script.replaceAll('/opt/2server', `${dir}/srv`).replaceAll('/opt/edge', `${dir}/edge`)}`);
}

test('the old VM answers names only; the new VM writes the template from its own snapshot, privately', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bsz6-adopted-'));
  try {
    const secret = 'pa$word-that-stays-on-the-vm';
    // Blue as adoption captured it: `compose config` wrote its command escaped.
    // Green as a rollout rendered it: plain text.
    const service = (color: string) => ({ image: digest, environment: { TOKEN: secret }, container_name: `prod-shop-${color}`,
      ...(color === 'blue' ? { command: ['sh', '-c', 'echo $$HOME'] } : { command: ['sh', '-c', 'echo $HOME'], labels: { 'io.2server.runtime': 'compose' } }) });
    const saved = (name: string, current = 'blue') => ({ name, services: { [`${name}-blue`]: service('blue'), [`${name}-green`]: service('green') },
      volumes: { files: { name: `${name}-files`, external: true } }, networks: { web: { name: 'web', external: true } },
      'x-2server': { owner: 'prod', app: name, current, previous: '', specs: {} } });
    const snapshot = (current?: string) => Bun.write(join(dir, 'srv/control/current/snapshot.json'),
      JSON.stringify({ state: Object.fromEntries(apps.map(a => [`compose/${a.name}/template.json`, JSON.stringify(saved(a.name, current))])) }));
    const root = join(dir, 'srv/apps/shop');
    await mkdir(join(dir, 'srv/control/current'), { recursive: true });
    await mkdir(join(dir, 'edge/upstreams'), { recursive: true });
    await snapshot();
    for (const a of apps) {
      await mkdir(join(dir, 'srv/apps', a.name), { recursive: true });
      await Bun.write(join(dir, 'srv/apps', a.name, 'current'), 'blue\n');
      await Bun.write(join(dir, 'srv/apps', a.name, 'owner'), 'prod');
      await Bun.write(join(dir, 'srv/apps', a.name, 'blue.json'), JSON.stringify(a));
      await Bun.write(join(dir, 'edge/upstreams', `${a.name}.caddy`), `(up_${a.name}) {\n reverse_proxy prod-${a.name}-blue:3000\n}\n`);
    }

    const answer = await shell(dir, savedComposeScript(apps));
    expect(answer).not.toContain('word-that-stays');
    const names = (name: string) => ({ name, owner: 'prod', app: name, current: 'blue', sameImage: true, route: true,
      services: { [`${name}-blue`]: { image: digest }, [`${name}-green`]: { image: digest } }, volumes: { files: `${name}-files` }, networks: { web: 'web' } });
    // Every App, as one object: the caller merges the lines of the read script.
    expect(JSON.parse(answer)).toEqual({ templates: [names('shop'), names('blog')] });

    const unit = adoptedMoveUnit(config, { app: apps[0]!, color: 'blue', image: digest, volumes: ['shop-files'], networks: ['web'], restart: {} });
    expect(JSON.stringify(unit)).not.toContain('word-that-stays');
    await Bun.write(join(root, 'previous'), 'green');
    await shell(dir, unit.scripts.start);
    // Its container is not on this VM, so a rollback must not look for it.
    expect(await Bun.file(join(root, 'previous')).exists()).toBe(false);
    const written = join(root, 'move-compose.json');
    expect((await stat(written)).mode & 0o777).toBe(0o600);
    const { services } = await Bun.file(written).json();
    // Compose reads $$ as $, so each service says what its container said before.
    expect(services['shop-blue'].command[2]).toBe('echo $$HOME');
    expect(services['shop-green'].command[2]).toBe('echo $$HOME');
    for (const color of ['blue', 'green']) expect(services[`shop-${color}`].environment.TOKEN).toBe('pa$$word-that-stays-on-the-vm');
    expect(await Bun.file(join(dir, 'docker.log')).text()).toContain(`compose -p shop -f ${written} up -d --no-deps --pull never shop-blue`);

    // A snapshot that serves the other colour is not what this move froze.
    await snapshot('green');
    await expect(shell(dir, unit.scripts.start)).rejects.toThrow();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('rollback of an adopted App after a move says why the previous generation is gone', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bsz6-rollback-'));
  const original = { ...composeOperations };
  setSessionState(dir);
  try {
    const a = apps[0]!;
    await mkdir(join(dir, 'compose/shop'), { recursive: true });
    await Bun.write(join(dir, 'compose/shop/template.json'), JSON.stringify({ name: 'shop', services: {}, 'x-2server': { owner: 'prod', app: 'shop', current: 'blue', previous: 'green', specs: { blue: a, green: a } } }));
    let uploads = 0;
    composeOperations.upload = async () => { uploads++; };
    composeOperations.remote = async () => JSON.stringify({ current: 'blue', spec: a, moved: true });
    await expect(rollbackCompose(config, a)).rejects.toThrow('a server move starts rollback history again');
    expect(uploads).toBe(0);
  } finally {
    Object.assign(composeOperations, original);
    setSessionState();
    await rm(dir, { recursive: true, force: true });
  }
});
