// Per-App network isolation without Docker: the field, the generated scripts and
// the VM program against a fake Docker. tests/isolation-runtime.test.ts proves it
// on real hosts.
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deployApp } from '../src/modules/apps/application/deploy';
import { assertNetworkProgram, linkRecord } from '../src/modules/apps/application/isolation';
import { appSchema } from '../src/modules/apps/domain/schema';
import { appNetwork } from '../src/modules/apps/infrastructure/isolation';
import { deployScript, rollbackScript } from '../src/modules/apps/infrastructure/runtime';
import { configSchema } from '../src/modules/config/application/config';
import { runtimeHealthFiles } from '../src/modules/extensions/infrastructure/templates/monitoring/runtime-health';
import { existingEdge } from '../src/modules/domains/application/edge-move';
import { networkLinkCheck } from '../src/modules/server/infrastructure/doctor-network';
import { doctorSource } from '../src/modules/server/infrastructure/doctor-probe';
import { metadataPolicyFiles } from '../src/modules/server/infrastructure/security';
import { parseDocument } from '../src/modules/source/application/documents';
import * as processModule from '../src/shared/infrastructure/process';

const release = '00000000-0000-0000-0000-000000000001';
const base = { name: 'api', image: `busybox@sha256:${'a'.repeat(64)}`, port: 8080, memoryMb: 64, cpus: 0.5 };
const config = (more: object = {}) => configSchema.parse({ version: 1, name: 'srv', originIp: '192.0.2.1',
  ssh: { kind: 'ssh', host: '192.0.2.1', user: 'root' }, edge: { mode: 'managed' }, ...more });

describe('the isolated field', () => {
  test('is kept only when true, so an older CLI is not asked to read it', () => {
    expect(appSchema.parse({ ...base, isolated: true }).isolated).toBe(true);
    expect('isolated' in appSchema.parse({ ...base, isolated: false })).toBe(false);
    expect('isolated' in appSchema.parse(base)).toBe(false);
  });
  test('is refused for adopted Compose Apps and Apps with worker replicas', () => {
    const compose = { project: 'a', upstreamFile: '/opt/a/up.caddy', upstreamName: 'up_a', services: { blue: 'a', green: 'b' }, containers: { blue: 'a1', green: 'b1' } };
    expect(() => appSchema.parse({ ...base, isolated: true, compose })).toThrow('isolated does not apply to an adopted Compose App');
    expect(() => appSchema.parse({ ...base, isolated: true, placement: { master: 1, 'worker-1': 1 } })).toThrow('isolated Apps run on the master only');
    expect(appSchema.parse({ ...base, isolated: true, placement: { master: 2 } }).isolated).toBe(true);
  });
  test('is refused for template Apps and Services with a clear message', () => {
    for (const source of [
      'apiVersion: 2server.app/v1\nkind: Extension\nmetadata: {name: cache}\nspec: {template: redis, passwordEnv: P, isolated: true}',
      'apiVersion: 2server.app/v1\nkind: Service\nmetadata: {name: cache}\nspec: {passwordEnv: P, isolated: true}',
    ]) expect(() => parseDocument(Bun.YAML.parse(source))).toThrow('isolated applies to Apps from an image');
  });
  test('names one network per server and App', () => {
    expect(appNetwork(config(), appSchema.parse({ ...base, isolated: true }))).toBe('two-srv-api-net');
    expect(appNetwork(config(), appSchema.parse(base))).toBe('edge');
  });
});

describe('what a generation connects to', () => {
  const c = () => config({ extensions: { redis: { passwordEnv: 'P' } } });
  const app = appSchema.parse({ ...base, isolated: true, bindings: { CACHE: { extension: 'redis', output: 'url' } } });
  test('a service App: the edge and the containers of what it binds to', () => {
    expect(JSON.parse(linkRecord(c(), app)!)).toEqual({ app: 'api', server: 'srv', network: 'two-srv-api-net',
      edge: c().edge.container, services: ['two-srv-redis'], allow: [] });
  });
  test('a binding to a token alone still joins its service', () => {
    const nats = config({ extensions: { nats: { tokenEnv: 'T' } } });
    const bound = appSchema.parse({ ...base, isolated: true, bindings: { TOKEN: { extension: 'nats', output: 'token' } } });
    expect(JSON.parse(linkRecord(nats, bound)!).services).toEqual(['two-srv-nats']);
  });
  test('a worker App: no edge; a shared App: no record', () => {
    const worker = appSchema.parse({ name: 'jobs', image: base.image, kind: 'worker', port: 8080, memoryMb: 64, cpus: 0.5, isolated: true });
    expect(JSON.parse(linkRecord(c(), worker)!)).toMatchObject({ edge: null, services: [] });
    expect(linkRecord(c(), appSchema.parse(base))).toBeUndefined();
  });
});

test('a server set up before this release is refused with the command to run', async () => {
  const remote = spyOn(processModule, 'remote').mockResolvedValue('');
  const log = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(deployApp(config(), appSchema.parse({ ...base, isolated: true }))).rejects.toThrow('cannot isolate Apps yet; nothing was changed');
    expect(remote).toHaveBeenCalledTimes(1);
    remote.mockResolvedValue('ready\nold-monitoring\n');
    await assertNetworkProgram(config());
    expect(log.mock.calls.flat().join()).toContain('deploy the monitoring App again');
  } finally { remote.mockRestore(); log.mockRestore(); }
});

test('only the metrics script that a running timer uses asks for a new monitoring deploy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'two-old-monitoring-'));
  let script = '';
  const remote = spyOn(processModule, 'remote').mockImplementation(async (_c, text) => { script = String(text); return 'ready\n'; });
  try {
    await assertNetworkProgram(config());
    await mkdir(join(root, 'units')); await mkdir(join(root, 'bin'));
    await writeFile(join(root, 'bin/systemctl'), '#!/bin/bash\n[ "$3" = "$ACTIVE" ]\n', { mode: 0o755 });
    for (const [unit, text] of [['old', 'nothing'], ['new', 'own_network']] as const) {
      await writeFile(join(root, `${unit}.sh`), text);
      await writeFile(join(root, `units/${unit}-runtime-metrics.service`), `[Service]\nExecStart=/bin/bash ${root}/${unit}.sh\n`);
    }
    const ask = async (ACTIVE: string) => await new Response(Bun.spawn(['bash', '-c', script.replaceAll('/etc/systemd/system', join(root, 'units'))],
      { env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, ACTIVE }, stdout: 'pipe' }).stdout).text();
    expect(await ask('new-runtime-metrics.timer')).not.toContain('old-monitoring');
    expect(await ask('old-runtime-metrics.timer')).toContain('old-monitoring');
    expect(await ask('none')).not.toContain('old-monitoring');
  } finally { remote.mockRestore(); await rm(root, { recursive: true, force: true }); }
});

describe('rollout scripts', () => {
  const app = appSchema.parse({ ...base, isolated: true, preDeploy: { command: ['true'] } });
  const record = linkRecord(config(), app)!;
  test('an isolated App runs only on its own network, linked before anything runs there', () => {
    const script = deployScript(config(), app, release, record);
    expect(script).not.toContain("--network 'edge'");
    expect(script.match(/--network 'two-srv-api-net'/g)!.length).toBeGreaterThanOrEqual(3); // preDeploy, probe, replica
    const linked = script.indexOf('app-networks.py --app api');
    expect(linked).toBeGreaterThan(script.indexOf("trap 'restore' ERR"));
    expect(linked).toBeLessThan(script.indexOf('io.2server.task=preDeploy'));
    expect(script.indexOf('rm -f "$root/pending" "$root/"$color.net.json')).toBeLessThan(linked); // abandoned in restore
    expect(script).toContain('printf \'%s\\n\' "$color" > "$root/pending"');
  });
  test('a shared App has no network step, and a missing record is refused', () => {
    expect(deployScript(config(), appSchema.parse(base), release)).not.toContain('app-networks');
    expect(() => deployScript(config(), app, release)).toThrow('links of an isolated App are missing');
  });
  test('rollback links the parked generation before it starts, in both directions', () => {
    const shared = appSchema.parse(base);
    const back = rollbackScript(config(), shared, app, JSON.stringify(app), record);
    expect(back.indexOf('app-networks.py --app api')).toBeLessThan(back.indexOf('start_generation "$color"\n'));
    const forward = rollbackScript(config(), app, shared, JSON.stringify(shared));
    expect(forward).not.toContain('--app api');
    expect(forward).toContain('python3 /opt/2server/security/app-networks.py'); // detaches after the drain
  });
});

test('a moved server does not make the network of an isolated App without its labels', () => {
  const c = config();
  const containers = [{ name: c.edge.container, running: true, restart: 'always', mounts: [], networks: ['edge', 'two-srv-api-net'],
    labels: { 'com.docker.compose.project': 'web', 'com.docker.compose.service': 'caddy', 'com.docker.compose.project.working_dir': '/srv/web',
      'com.docker.compose.project.config_files': '/srv/web/compose.yaml' } }];
  const networks = [{ name: 'edge', driver: 'bridge', project: '' }, { name: 'two-srv-api-net', driver: 'bridge', project: '', app: 'api' }];
  const moved = (facts: object) => existingEdge(c, containers, facts, { shared: [], apps: [] }).parts.map(p => p.unit.scripts.start).join('\n');
  expect(moved({ networks })).toContain("'edge'");
  expect(moved({ networks })).not.toContain('two-srv-api-net');
  expect(moved({})).toContain('two-srv-api-net'); // what the labels of the network prevent
});

test('the program is installed with the metadata policy and run by its hooks', async () => {
  const files = await metadataPolicyFiles();
  expect(files['app-networks.py']).toContain('TWO-ISOLATE');
  expect(files['metadata-events.sh']).toContain('app-networks.py');
  expect(files['2server-metadata.service']).toContain('ExecStart=-/usr/bin/python3 /opt/2server/security/app-networks.py');
  expect(files['20-2server-metadata.conf']).toContain('ExecStartPre=-/usr/bin/python3 /opt/2server/security/app-networks.py --initialize');
});

test('monitoring asks an isolated App at its address on its own network', async () => {
  const root = await mkdtemp(join(tmpdir(), 'two-m8-metrics-'));
  try {
    await Bun.write(join(root, 'apps/api/current'), 'blue');
    await Bun.write(join(root, 'apps/api/blue.json'), JSON.stringify({ replicas: 1, port: 8080, healthPath: '/' }));
    await mkdir(join(root, 'bin'));
    for (const [name, body] of Object.entries({
      docker: `echo '{"name":"/two-srv-api-blue","owner":"srv","state":{"Running":true},"restarts":0,"networks":{"two-srv-api-net":{"IPAddress":"172.30.0.2"}}}'`,
      curl: 'case "$*" in *172.30.0.2*) echo 200;; *) echo 000;; esac', timeout: 'shift\nexec "$@"',
    })) await writeFile(join(root, 'bin', name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    const script = runtimeHealthFiles(config())['runtime-metrics.sh']!.replaceAll('/opt/2server', root);
    const p = Bun.spawn(['bash', '-se'], { env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` }, stdin: new Blob([script]), stdout: 'ignore', stderr: 'pipe' });
    expect(await p.exited, await new Response(p.stderr).text()).toBe(0);
    expect(await readFile(join(root, 'metrics/runtime.prom'), 'utf8')).toContain('two_app_ready{container="two-srv-api-blue"} 1');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the network-link finding is in doctor and so in the weekly message', () => {
  expect(doctorSource([])).toContain(networkLinkCheck);
});

// The VM program with its folders in a temporary directory and `run` answered by
// a fake Docker and iptables kept in a JSON file.
describe('app-networks.py', () => {
  const program = fileURLToPath(new URL('../scripts/app-networks.py', import.meta.url));
  const dirs: string[] = [];
  afterAll(async () => { await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))); });
  interface Box { labels: Record<string, string>; running?: boolean; networks: string[] }
  interface World { containers: Record<string, Box>; networks: Record<string, Record<string, string>>; chain: string[]; jumps: string[][]; forwarding: string[]; full?: boolean; left?: string[] }
  const harness = `
import fcntl, importlib.util, json, sys, types, pathlib
spec = importlib.util.spec_from_file_location('networks', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
root = pathlib.Path(sys.argv[2]); state = root / 'world.json'
m.ROOT, m.LOCK, m.APP_LOCKS = root, root / 'lock', root
def ok(out=''): return types.SimpleNamespace(returncode=0, stdout=out, stderr='')
def no(err=''): return types.SimpleNamespace(returncode=1, stdout='', stderr=err)
def answer(w, a, data):
    if a[0] == 'nsenter': w['forwarding'].append(a[2]); return ok()
    if a[0] == 'iptables-restore': w['chain'] = [l for l in data.split('\\n') if l.startswith('-A')]; return ok()
    if a[0] == 'iptables':
        op, rest = a[3], a[4:]
        if op == '-C': return ok() if rest in w['jumps'] else no()
        if op == '-I': w['jumps'].append([rest[0], *rest[2:]]); return ok()
        return ok() if rest == ['DOCKER-USER'] or w['chain'] else no()
    boxes, nets, args = w['containers'], w['networks'], a[1:]
    if args[0] == 'ps':
        if '--filter' in args and args[args.index('--filter') + 1].startswith('network='):
            n = args[args.index('--filter') + 1][8:]
            return ok(''.join(k + '\\n' for k, v in boxes.items() if n in v['networks']))
        return ok(''.join('\\t'.join([v['labels'].get('io.2server.owner', ''), v['labels']['io.2server.app'], v['labels'].get('io.2server.generation', ''),
                   'running' if v.get('running', True) else 'exited', ','.join(v['networks']), k]) + '\\n' for k, v in boxes.items() if 'io.2server.app' in v['labels']))
    if args[:2] == ['network', 'ls']:
        return ok(''.join((k if '-q' in args else k + '\\t' + v['io.2server.app-network']) + '\\n' for k, v in nets.items()))
    if args[:2] == ['network', 'inspect']: return ok(json.dumps(nets[args[-1]])) if args[-1] in nets else no('No such network')
    if args[:2] == ['network', 'create']:
        if w.get('full'): return no('Error response from daemon: all predefined address pools have been fully subnetted')
        nets[args[-1]] = dict(args[i + 1].split('=', 1) for i, x in enumerate(args) if x == '--label'); return ok()
    if args[:2] == ['network', 'connect']:
        if args[-1] == '--help': return ok('--gw-priority int')
        boxes[args[-1]]['networks'].append(args[-2]); return ok()
    if args[:2] == ['network', 'disconnect']: boxes[args[-1]]['networks'].remove(args[-2]); w.setdefault('left', []).append(args[-1]); return ok()
    if args[:2] == ['network', 'rm']: del nets[args[-1]]; return ok()
    if args[0] == 'inspect':
        box = boxes.get(args[-1])
        if box is None: return no('No such object')
        if 'Labels' in args[2] : return ok(json.dumps(box['labels']))
        joined = json.dumps({n: {} for n in box['networks']})
        return ok(('%d ' % (100 + list(boxes).index(args[-1])) if 'Pid' in args[2] else '') + joined)
    raise AssertionError(a)
def run(args, input=None, check=True):
    w = json.loads(state.read_text()); done = answer(w, args, input); state.write_text(json.dumps(w))
    if check and done.returncode: raise m.Failed(done.stderr)
    return done
m.run = run
held = None
if '--locked' in sys.argv:
    held = open(root / '2server-app-api.lock', 'a'); fcntl.flock(held, fcntl.LOCK_EX)
sys.exit(m.main([a for a in sys.argv[3:] if a != '--locked']))
`;
  const record = (more: object = {}) => ({ app: 'api', server: 'srv', network: 'two-srv-api-net', edge: 'edge', services: ['cache'], allow: [], ...more });
  const replica = (color: string, running = true): Box => ({ running, networks: ['two-srv-api-net'],
    labels: { 'io.2server.owner': 'srv', 'io.2server.app': 'api', 'io.2server.generation': color } });
  const world = (containers: Record<string, Box> = {}): World => ({ networks: {}, chain: [], jumps: [], forwarding: [],
    containers: { edge: { labels: {}, networks: ['edge'] }, cache: { labels: { 'io.2server.owner': 'srv', 'io.2server.extension': 'redis' }, networks: ['edge'] }, ...containers } });

  async function server(w: World, files: Record<string, unknown>) {
    const dir = await mkdtemp(join(tmpdir(), 'two-m8-'));
    dirs.push(dir);
    await mkdir(join(dir, 'apps/api'), { recursive: true });
    await mkdir(join(dir, 'security'));
    await writeFile(join(dir, 'world.json'), JSON.stringify(w));
    const put = async (name: string, value: unknown) => writeFile(join(dir, 'apps/api', name), typeof value === 'string' ? value + '\n' : JSON.stringify(value));
    for (const [name, value] of Object.entries(files)) await put(name, value);
    const run = async (...args: string[]) => {
      const p = Bun.spawn(['python3', '-I', '-c', harness, program, dir, ...args], { stdout: 'pipe', stderr: 'pipe' });
      const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
      return { code, err };
    };
    const read = async () => JSON.parse(await readFile(join(dir, 'world.json'), 'utf8')) as World;
    const state = async () => JSON.parse(await readFile(join(dir, 'security/networks.json'), 'utf8'));
    const set = (w: World) => writeFile(join(dir, 'world.json'), JSON.stringify(w));
    return { dir, put, run, read, set, state };
  }
  const serving = { 'current': 'blue', 'blue.net.json': record(), 'blue.json': { isolated: true } };

  test('the serving generation: network, links, no routing through them, firewall', async () => {
    const vm = await server(world({ 'api-1': replica('blue') }), serving);
    expect(await vm.run()).toEqual({ code: 0, err: '' });
    const w = await vm.read();
    expect(w.networks['two-srv-api-net']).toEqual({ 'io.2server.owner': 'srv', 'io.2server.app-network': 'api' });
    expect(w.containers.edge!.networks).toEqual(['edge', 'two-srv-api-net']);
    expect(w.containers.cache!.networks).toEqual(['edge', 'two-srv-api-net']);
    expect(w.forwarding).toEqual(['100', '101']);
    expect(w.jumps).toEqual([['DOCKER-USER', '-i', 'twi+', '-j', 'TWO-ISOLATE']]);
    expect(w.chain.at(-1)).toBe('-A TWO-ISOLATE -i twi+ -m conntrack --ctstate DNAT --ctdir ORIGINAL -j DROP');
    expect((await vm.state())['two-srv-api-net']).toMatchObject({ app: 'api', containers: ['edge', 'cache'] });
    expect(await vm.run()).toEqual({ code: 0, err: '' });
    expect((await vm.read()).containers.edge!.networks).toEqual(['edge', 'two-srv-api-net']);
  });

  test('a pending record counts while the rollout holds the App lock, not after it died', async () => {
    const vm = await server(world(), { pending: 'green', 'green.net.json': record() });
    expect((await vm.run('--app', 'api', '--locked')).code).toBe(0);
    expect((await vm.read()).containers.cache!.networks).toContain('two-srv-api-net');
    expect((await vm.run()).code).toBe(0);
    const w = await vm.read();
    expect(w.containers.cache!.networks).toEqual(['edge']);
    expect(w.networks).toEqual({});
  });

  test('the mark of a killed rollout goes with its containers, and a shared release of that colour is not linked', async () => {
    const shared: Box = { networks: ['edge'], labels: replica('green').labels };
    const vm = await server(world({ 'api-2': shared }), { current: 'green', pending: 'green', 'green.net.json': record(), 'green.json': {} });
    expect((await vm.run()).code).toBe(0);
    expect((await vm.read()).containers.cache!.networks).toEqual(['edge']);
    expect((await vm.read()).networks).toEqual({});
    await expect(readFile(join(vm.dir, 'apps/api/pending'))).rejects.toThrow();
  });

  test('a parked stopped generation keeps its network but no link; a running one keeps both', async () => {
    const parked = { current: 'green', 'blue.net.json': record(), 'blue.json': { isolated: true }, 'green.json': {} };
    const vm = await server(world({ 'api-1': replica('blue') }), parked);
    expect((await vm.run()).code).toBe(0);
    expect((await vm.read()).containers.cache!.networks).toContain('two-srv-api-net'); // still draining
    const w = await vm.read();
    w.containers['api-1']!.running = false;
    await vm.set(w);
    expect((await vm.run()).code).toBe(0);
    const after = await vm.read();
    expect(after.containers.cache!.networks).toEqual(['edge']);
    expect(after.containers.edge!.networks).toEqual(['edge']);
    expect(Object.keys(after.networks)).toEqual(['two-srv-api-net']);
    // Two releases later: the colour is recreated as a shared one and nothing holds the network.
    delete after.containers['api-1'];
    await vm.set(after);
    expect((await vm.run()).code).toBe(0);
    expect((await vm.read()).networks).toEqual({});
    expect(await vm.state()).toEqual({});
  });

  test('a parked container whose network was removed joins the new one, so it can start', async () => {
    const vm = await server(world({ 'api-1': replica('blue', false) }), { current: 'green', 'blue.net.json': record(), 'blue.json': { isolated: true } });
    expect((await vm.run()).code).toBe(0);
    const w = await vm.read();
    expect(w.left).toEqual(['api-1']);
    expect(w.containers['api-1']!.networks).toEqual(['two-srv-api-net']);
  });

  test('a required service that is missing fails that App only', async () => {
    const vm = await server(world(), { pending: 'blue', 'blue.net.json': record({ services: ['gone'] }) });
    const failed = await vm.run('--app', 'api', '--locked');
    expect(failed.code).toBe(1);
    expect(failed.err).toContain('the container gone does not exist');
    expect((await vm.run('--app', 'other', '--locked')).code).toBe(0);
  });

  test('a full address pool is named, and nothing is attached', async () => {
    const vm = await server({ ...world(), full: true }, { pending: 'blue', 'blue.net.json': record() });
    const failed = await vm.run('--app', 'api', '--locked');
    expect(failed.err).toContain('Docker has no free address range for the network two-srv-api-net');
    expect((await vm.read()).containers.edge!.networks).toEqual(['edge']);
  });

  test('a network of the same name that it did not make is left alone', async () => {
    const w = world();
    w.networks['two-srv-api-net'] = { 'io.2server.app-network': 'api', 'io.2server.owner': 'someone-else' };
    const vm = await server(w, { pending: 'blue', 'blue.net.json': record() });
    expect((await vm.run('--app', 'api', '--locked')).err).toContain('is not the network of this App');
  });

  test('a copy on another node is allowed through the tunnel rule; a bad record is refused', async () => {
    const vm = await server(world({ 'api-1': replica('blue') }), { ...serving, 'blue.net.json': record({ allow: [{ host: '10.0.0.2', port: 6379 }] }) });
    await mkdir(join(vm.dir, 'control/current'), { recursive: true });
    await writeFile(join(vm.dir, 'control/current/server.json'), JSON.stringify({ cluster: { cidr: '10.0.0.0/24' } }));
    expect((await vm.run()).code).toBe(0);
    const chain = (await vm.read()).chain;
    const allowed = chain.findIndex(rule => rule.includes('-d 10.0.0.2/32 -p tcp -m tcp --dport 6379 -j RETURN'));
    expect(allowed).toBeGreaterThan(0);
    expect(allowed).toBeLessThan(chain.findIndex(rule => rule.endsWith('-d 10.0.0.0/24 -j DROP')));
    await vm.put('blue.net.json', record({ services: ['x y'] }));
    expect((await vm.run('--app', 'api')).err).toContain('unreadable network record');
  });

  test('an unreadable file of the serving release takes nothing away from it', async () => {
    for (const file of ['blue.net.json', 'blue.json']) {
      const vm = await server(world({ 'api-1': replica('blue') }), { ...serving, 'blue.net.json': record({ allow: [{ host: '10.0.0.2', port: 6379 }] }) });
      expect((await vm.run()).code).toBe(0);
      const before = { world: await vm.read(), state: await vm.state() };
      await vm.put(file, '{"isolated": tr');
      const failed = await vm.run();
      expect(failed.code).toBe(1);
      expect(failed.err).toContain(`unreadable ${file === 'blue.json' ? 'saved App' : 'network record'}`);
      const after = await vm.read();
      expect(after.containers).toEqual(before.world.containers);
      expect(after.networks).toEqual(before.world.networks);
      expect(after.chain).toEqual(before.world.chain);
      expect(await vm.state()).toEqual(before.state);
    }
  });

  test('a server without isolated Apps is left as it is', async () => {
    const vm = await server(world(), { current: 'blue', 'blue.json': {} });
    expect((await vm.run()).code).toBe(0);
    expect((await vm.read())).toEqual(world());
    await expect(vm.state()).rejects.toThrow();
  });
});
