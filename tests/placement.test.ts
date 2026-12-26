// Placed Apps with fake VMs: which steps run where, in what order, and what a
// failure leaves behind. tests/placement-runtime.test.ts runs the scripts.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { bindWorkload } from '../src/modules/apps/application/bind-workload';
import { placedApps, placedLogs, placedOperations, relocateReplicas, retirePlaced, rollbackPlaced, rolloutPlaced, usesNodes } from '../src/modules/apps/application/placed';
import { appResource } from '../src/modules/apps/cli/resource';
import { appSchema, type App } from '../src/modules/apps/domain/schema';
import { allocatePortsScript } from '../src/modules/apps/infrastructure/placed-scripts';
import { upstreamSnippet } from '../src/modules/apps/infrastructure/runtime';
import { clusterSchema } from '../src/modules/cluster/domain/schema';
import { configSchema, type Config } from '../src/modules/config/application/config';
import { parseResource } from '../src/shared/cli/resource-request';

const image = `ghcr.io/example/api@sha256:${'a'.repeat(64)}`;
const app = (more: object = {}): App => appSchema.parse({ name: 'api', image, port: 8080, memoryMb: 64, cpus: 0.5,
  placement: { master: 1, 'worker-1': 1, 'worker-2': 2 }, ...more });
const key = `${'A'.repeat(43)}=`;
const node = (n: number) => ({ name: `worker-${n}`, ssh: { kind: 'ssh' as const, host: `w${n}.test`, user: 'root', port: 22 },
  address: `10.213.0.${n + 1}`, endpoint: `198.51.100.${n}`, publicKey: key });
const config = (apps: App[] = []): Config => ({ ...configSchema.parse({ version: 1, name: 'prod', edge: { mode: 'managed' },
  ssh: { kind: 'ssh', host: 'master.test', user: 'root' } }), apps,
  cluster: clusterSchema.parse({ cidr: '10.213.0.0/24', port: 51820, endpoint: '203.0.113.10', publicKey: key, nodes: [node(1), node(2)] }) });

interface Call { host: string; kind: string; script: string }
let calls: Call[], lines: string[];
// What the fake VMs answer; a test overrides one step on one host.
let state: ReturnType<typeof serving>, answers: (call: Call) => string | undefined;
const original = { ...placedOperations };
const generation = (saved: object | null = null, nodes: Record<string, number[]> = {}): { app: object | null; nodes: Record<string, number[]>; left?: Record<string, string[]> } => ({ app: saved, nodes });
const serving = (more: object = {}) => ({ current: 'blue', previous: '', green: generation(),
  blue: generation({ ...app(more), replicas: 1 }, { 'worker-1': [20000], 'worker-2': [20001, 20002] }) });

function kindOf(script: string): string {
  const has = (text: string) => script.includes(text);
  return has('echo committed') ? 'switch' : has('jq -cn --arg current') ? 'state' : has('echo ok; else echo foreign') ? 'reach'
    : has('2server-ports.lock') ? 'ports' : has('for target in') ? 'tunnel' : has('echo present') ? 'present'
      : has('docker run -d') || has('docker create') ? 'start' : has('two-predeploy') ? 'predeploy' : has('docker logs') && !has('echo ready') ? 'logs'
        : has('.nodes.json ] ||') ? 'uses' : has('cat "$root/current"') ? 'current' : has('sleep 70') ? 'drain'
          : has('echo held') ? 'held' : has('docker start') ? 'resume' : has('rm -rf "$root"') ? 'delete' : has('docker stop') ? 'stop'
            : has('docker rm -f "$n"') ? (has('ghcr.io') ? 'prepare' : 'remove') : has('.nodes.json') ? 'records' : 'other';
}
beforeEach(() => {
  calls = []; lines = [];
  state = { current: '', previous: '', blue: generation(), green: generation() };
  answers = () => undefined;
  placedOperations.remote = async (c, script) => {
    const call = { host: (c.ssh as { host: string }).host.split('.')[0]!, kind: kindOf(script), script };
    calls.push(call);
    // Not spawnSync: in Bun 1.3.0 it reports a rejection of this fake before its caller can handle it.
    const syntax = Bun.spawn(['bash', '-n'], { stdin: new Blob([script]), stderr: 'pipe' });
    expect(await new Response(syntax.stderr).text()).toBe('');
    const answer = answers(call);
    if (answer !== undefined) return answer;
    if (call.kind === 'state') return JSON.stringify(state);
    if (call.kind === 'ports') {
      const wanted = JSON.parse(script.match(/--argjson wanted '([^']*)'/)![1]!) as Record<string, number>;
      let port = 21000;
      return JSON.stringify(Object.fromEntries(Object.entries(wanted).map(([name, count]) => [name, Array.from({ length: count }, () => port++)])));
    }
    return ({ reach: 'ok\n', tunnel: 'ready\n', start: 'ready\n', resume: 'ready\n', switch: 'committed\n', present: 'absent\n', held: 'held\n' } as Record<string, string>)[call.kind] ?? '';
  };
  placedOperations.upload = async (c, files) => { calls.push({ host: (c.ssh as { host: string }).host.split('.')[0]!, kind: 'upload', script: JSON.stringify(files) }); };
  placedOperations.assertBindingsReady = async () => {};
  placedOperations.progress = line => { lines.push(line); };
});
afterEach(() => { Object.assign(placedOperations, original); });
const of = (kind: string) => calls.filter(c => c.kind === kind);
const hosts = (kind: string) => of(kind).map(c => c.host).sort();
const changing = () => calls.filter(c => !['state', 'reach', 'uses'].includes(c.kind));

describe('placement in the App file', () => {
  test('replaces replicas, stays off other nodes with volumes and adopted Apps', () => {
    expect(appSchema.safeParse({ ...app(), replicas: 3 }).error!.issues[0]!.message).toContain('placement replaces replicas');
    // The master records its own count.
    expect(app({ replicas: 1 }).placement).toEqual({ master: 1, 'worker-1': 1, 'worker-2': 2 });
    expect(app({ placement: { master: 3 }, replicas: 3 }).replicas).toBe(3);
    const volumeMounts = [{ name: 'data', mountPath: '/data' }];
    expect(() => app({ volumeMounts })).toThrow('volumeMounts stay on the master');
    expect(app({ volumeMounts, placement: { master: 1 } }).volumeMounts).toHaveLength(1);
    expect(() => app({ compose: { project: 'x', services: { blue: 'b', green: 'g' }, containers: { blue: 'b', green: 'g' }, upstreamFile: '/u', upstreamName: 'up_x' } }))
      .toThrow('adopted Compose App');
  });
  test('an unknown node or an unexposed binding fails the plan', async () => {
    await expect(bindWorkload(config(), app({ placement: { 'worker-9': 1 } }))).rejects.toMatchObject({ code: 'E_UNKNOWN_NODE', options: { exit: 2 } });
    await expect(rolloutPlaced(config(), app({ placement: { 'worker-9': 1 } }))).rejects.toMatchObject({ code: 'E_UNKNOWN_NODE' });
    await expect(bindWorkload(config(), app({ bindings: { DATABASE_URL: { extension: 'postgres', output: 'url' } } })))
      .rejects.toMatchObject({ code: 'E_NOT_EXPOSED' });
    expect(calls).toEqual([]);
  });
  test('placedApps names the Apps with replicas on a node', () => {
    const c = config([app(), app({ name: 'web', placement: { 'worker-2': 1 } }), app({ name: 'job', placement: undefined })]);
    expect(placedApps(c, 'worker-1').map(a => a.name)).toEqual(['api']);
    expect(placedApps(c, 'worker-2').map(a => a.name)).toEqual(['api', 'web']);
    expect(placedApps(c, 'master').map(a => a.name)).toEqual(['api', 'job']);
  });
  test('only remote upstreams change the Caddy timeouts', () => {
    const local = upstreamSnippet(app(), ['a', 'b']);
    expect(local).toContain('dial_timeout 1s');
    expect(local).toContain('lb_try_duration 3s');
    const mixed = upstreamSnippet(app(), ['a'], ['10.213.0.2:20000']);
    expect(mixed).toContain('reverse_proxy a:8080 10.213.0.2:20000 {');
    expect(mixed).toContain('dial_timeout 2s');
    expect(mixed).toContain('lb_try_duration 5s');
  });
});

describe('rollout', () => {
  test('migrates once, starts everywhere, then switches Caddy once', async () => {
    const log = spyOn(console, 'log').mockImplementation(() => {});
    await rolloutPlaced(config(), app({ env: { MODE: 'live' }, preDeploy: { command: ['migrate'] } }));
    expect(of('predeploy').map(c => c.host)).toEqual(['master']);
    expect(calls.findIndex(c => c.kind === 'predeploy')).toBeLessThan(calls.findIndex(c => c.kind === 'start'));
    expect(hosts('start')).toEqual(['master', 'w1', 'w2']);
    expect(hosts('tunnel')).toEqual(['master', 'master']);
    expect(of('switch')).toHaveLength(1);
    expect(of('switch')[0]!.script).toContain('two-prod-api-blue:8080 10.213.0.2:21000 10.213.0.3:21001 10.213.0.3:21002');
    expect(of('switch')[0]!.script).toContain('{"worker-1":[21000],"worker-2":[21001,21002]}');
    expect(JSON.parse(JSON.parse(of('upload')[0]!.script)['app.json']).replicas).toBe(1);
    const worker = of('start').find(c => c.host === 'w2')!.script;
    expect(worker).toContain('.node == $node');
    expect(worker).toContain('env_file=/run/2server/');
    expect(worker).toContain(`trap 'rm -f "$env_file"' EXIT`);
    expect(worker).toContain("-p '10.213.0.3:21002:8080'");
    expect(worker).toContain('two-prod-api-blue-2');
    expect(lines).toContain('worker-1  candidate ready, reachable from the master');
    expect(log.mock.calls.at(-1)![0]).toBe('App deployed: api (4 replicas: master 1, worker-1 1, worker-2 2)');
    log.mockRestore();
  });
  test('a release without worker replicas gives back the ports its colour held', async () => {
    state = serving();
    const log = spyOn(console, 'log').mockImplementation(() => {});
    await rolloutPlaced(config(), app({ placement: { master: 1 } }));
    log.mockRestore();
    expect(of('ports')).toHaveLength(1);
    // The same filter on a real file: only this colour goes, then the App with its last one.
    const held = { api: { blue: { 'worker-1': [21000] }, green: { 'worker-1': [21001] } }, web: { blue: { 'worker-2': [21002] } } };
    const after = async (file: object, color: 'blue' | 'green') => {
      const filter = allocatePortsScript(app(), color, {}).match(/--argjson nodes "\$nodes" '([^']*)'/)![1]!;
      const p = Bun.spawn(['jq', '-c', '--arg', 'app', 'api', '--arg', 'color', color, '--argjson', 'nodes', '{}', filter], { stdin: new Blob([JSON.stringify(file)]), stdout: 'pipe' });
      return JSON.parse(await new Response(p.stdout).text());
    };
    const once = await after(held, 'green');
    expect(once).toEqual({ api: { blue: held.api.blue }, web: held.web });
    expect(await after(once, 'blue')).toEqual({ web: held.web });
    expect(await after({}, 'blue')).toEqual({});
  });
  test('a node that does not answer changes nothing', async () => {
    answers = call => { if (call.host === 'w2') throw new Error('ssh failed (exit 255)'); return undefined; };
    await expect(rolloutPlaced(config(), app())).rejects.toMatchObject({ code: 'E_NODE_UNREACHABLE', message: 'worker-2 does not answer; nothing was changed',
      options: { exit: 4, hint: expect.stringContaining('node remove worker-2 --lost') } });
    expect(changing().filter(c => c.host !== 'w2')).toEqual([]);
  });
  test('an unhealthy candidate is reported with its state and last lines, redacted', async () => {
    answers = call => call.host === 'w1' && call.kind === 'start' ? '| container exited, exit code 1, restarts 3\n| chown failed at postgres://u:hunter22@db/x\nunhealthy\n' : undefined;
    const error = await rolloutPlaced(config(), app()).catch(e => e);
    expect(error.code).toBe('E_ROLLOUT_UNHEALTHY');
    expect(error.message).toContain('worker-1:\ncontainer exited, exit code 1, restarts 3\nchown failed');
    expect(error.message).not.toContain('hunter22');
    expect(error.options.hint).toContain('health path');
  });
  test('a host that is not the named node is refused before any change', async () => {
    answers = call => call.host === 'w1' && call.kind === 'reach' ? 'foreign\n' : undefined;
    await expect(rolloutPlaced(config(), app())).rejects.toThrow('is not node worker-1 of prod');
    expect(changing()).toEqual([]);
  });
  for (const [label, host, kind, answer, message] of [
    ['an unhealthy candidate on one node', 'w1', 'start', 'unhealthy\n', 'api on worker-1 did not pass /healthz'],
    ['a replica the tunnel cannot reach', 'master', 'tunnel', 'unreachable\n', 'is not reachable from the master through the tunnel'],
  ] as const) test(`${label} removes the candidates everywhere and keeps the route`, async () => {
    state = serving();
    answers = call => call.host === host && call.kind === kind ? answer : undefined;
    await expect(rolloutPlaced(config(), app())).rejects.toMatchObject({ code: 'E_ROLLOUT_UNHEALTHY', message: expect.stringContaining(message) });
    expect(of('switch')).toEqual([]);
    expect(hosts('remove')).toEqual(['master', 'w1', 'w2']);
    for (const c of of('remove')) expect(c.script).toContain('two-prod-api-green');
    expect(of('drain')).toEqual([]);
  });
  test('a worker App stops the old version on every node first and restarts it after a failure', async () => {
    const worker = { kind: 'worker' as const, healthCheck: { command: ['true'] } };
    state = serving(worker);
    answers = call => call.host === 'w2' && call.kind === 'start' ? 'unhealthy\n' : undefined;
    await expect(rolloutPlaced(config(), app(worker))).rejects.toThrow('the previous version is started again');
    expect(calls.findIndex(c => c.kind === 'start')).toBeGreaterThan(calls.map(c => c.kind).lastIndexOf('stop'));
    expect(hosts('stop')).toEqual(['master', 'w1', 'w2']);
    expect(hosts('resume')).toEqual(['master', 'w1', 'w2']);
    for (const c of of('start')) expect(c.script).not.toContain("-p '10.");
  });
  test('a lost answer at the switch keeps candidates that were committed', async () => {
    const log = spyOn(console, 'log').mockImplementation(() => {});
    state = serving();
    answers = call => { if (call.kind === 'switch') throw new Error('ssh failed (exit 255)'); return call.kind === 'current' ? 'green\n' : undefined; };
    await rolloutPlaced(config(), app());
    expect(of('remove')).toEqual([]);
    expect(hosts('drain')).toEqual(['w1', 'w2']);
    log.mockRestore();
  });
  test('a failed switch removes the candidates; an unreadable master keeps them', async () => {
    answers = call => { if (call.kind === 'switch') throw new Error('rejected'); return call.kind === 'current' ? '\n' : undefined; };
    await expect(rolloutPlaced(config(), app())).rejects.toThrow('the traffic switch failed (rejected); candidates removed');
    expect(hosts('remove')).toEqual(['master', 'w1', 'w2']);
    calls = [];
    answers = call => { if (call.kind === 'switch' || call.kind === 'current') throw new Error('ssh failed (exit 255)'); return undefined; };
    await expect(rolloutPlaced(config(), app())).rejects.toMatchObject({ code: 'E_PARTIAL', options: { exit: 5 } });
    expect(of('remove')).toEqual([]);
  });
});

describe('afterwards', () => {
  const both = () => ({ current: 'green', previous: 'blue', blue: serving().blue,
    green: generation({ ...app(), replicas: 1 }, { 'worker-1': [20003], 'worker-2': [20004, 20005] }) });
  test('rollback starts the parked generation on every node and returns the App as its file says', async () => {
    const log = spyOn(console, 'log').mockImplementation(() => {});
    state = both();
    const prior = await rollbackPlaced(config(), app());
    expect(prior.replicas).toBe(1);
    expect(prior.placement).toEqual({ master: 1, 'worker-1': 1, 'worker-2': 2 });
    expect(hosts('resume')).toEqual(['master', 'w1', 'w2']);
    expect(of('switch')[0]!.script).toContain('two-prod-api-blue:8080 10.213.0.2:20000 10.213.0.3:20001 10.213.0.3:20002');
    expect(log.mock.calls.at(-1)![0]).toBe('api: traffic on the previous version (blue) on master, worker-1, worker-2');
    log.mockRestore();
  });
  test('rollback names the nodes where the previous version has fewer replicas', async () => {
    state = { ...both(), blue: generation({ ...app(), replicas: 1 }, { 'worker-1': [20000] }) };
    await rollbackPlaced(config(), app());
    expect(lines.join('\n')).toContain('Warning: api: the previous version has fewer replicas on worker-2; deploy it to fill them');
  });
  test('rollback without a saved previous generation changes nothing', async () => {
    state = serving();
    await expect(rollbackPlaced(config(), app())).rejects.toMatchObject({ code: 'E_FAILED', message: 'api has no previous release to roll back to; nothing was changed' });
    expect(changing()).toEqual([]);
  });
  test('rollback after a failed release, which removed the kept one, changes nothing', async () => {
    state = both();
    answers = call => call.kind === 'held' && call.host === 'w2' ? 'gone\n' : undefined;
    await expect(rollbackPlaced(config(), app())).rejects.toMatchObject({ message: expect.stringContaining('no previous release'), options: { hint: expect.stringContaining('--image IMAGE') } });
    expect(changing().filter(c => c.kind !== 'held')).toEqual([]);
  });
  test('dropping a dead node takes its upstreams out and only warns about its containers', async () => {
    state = serving();
    answers = call => { if (call.host === 'w2') throw new Error('ssh failed (exit 255)'); return undefined; };
    await relocateReplicas(config(), app(), node(2));
    const route = of('switch')[0]!.script;
    expect(route).toContain('two-prod-api-blue:8080 10.213.0.2:20000 {');
    expect(route).not.toContain('10.213.0.3');
    expect(lines.join('\n')).toContain('old containers stay on worker-2');
  });
  test('a node declared lost is never contacted', async () => {
    for (const more of [{}, { kind: 'worker' as const, healthCheck: { command: ['true'] } }]) {
      state = serving(more); calls = [];
      await relocateReplicas(config(), app(more), node(2), undefined, { lost: true });
      expect(of('switch')).toHaveLength(1);
      expect(calls.filter(c => c.host === 'w2')).toEqual([]);
    }
  });
  test('a candidate that could not be removed is recorded until a deploy on that node removes it', async () => {
    state = serving();
    let gone = false;
    answers = call => {
      if (call.host === 'w2' && call.kind === 'start') { gone = true; return 'unhealthy\n'; }
      if (gone && call.host === 'w2') throw new Error('ssh failed (exit 255)');
      return undefined;
    };
    await expect(rolloutPlaced(config(), app())).rejects.toThrow('candidates on worker-2 could not be removed and may still run');
    const names = ['two-prod-api-green', 'two-prod-api-green-2'];
    const record = calls.filter(c => c.kind !== 'state' && c.host === 'master' && c.script.includes('green.left.json'));
    // Once before anything starts, so a killed run is known; once with what stayed.
    expect(record).toHaveLength(2);
    expect(record[0]!.script).toContain(JSON.stringify({ master: names.slice(0, 1), 'worker-1': names.slice(0, 1), 'worker-2': names }));
    expect(calls.indexOf(record[0]!)).toBeLessThan(calls.findIndex(c => c.kind === 'start'));
    expect(record[1]!.script).toContain(JSON.stringify({ 'worker-2': names }));

    // worker-2 is back and gets fewer replicas; worker-9 is not part of this rollout.
    answers = () => undefined; calls = [];
    state = { ...serving(), green: { ...generation(), left: { 'worker-2': names, 'worker-9': ['two-prod-api-green'] } } };
    await rolloutPlaced(config(), app({ placement: { master: 1, 'worker-1': 1, 'worker-2': 1 } }));
    for (const name of names) expect(of('prepare').find(c => c.host === 'w2')!.script).toContain(`'${name}'`);
    expect(of('switch')[0]!.script).toContain(JSON.stringify({ 'worker-9': ['two-prod-api-green'] }));
    expect(of('switch')[0]!.script).not.toContain('"worker-2":["two-');
  });
  test('a relocation whose answer is lost after the switch goes on; before the switch it fails and undoes the copy', async () => {
    for (const switched of [true, false]) {
      state = serving(); calls = [];
      answers = call => {
        if (call.kind !== 'switch') return undefined;
        if (switched) state = { ...state, blue: { ...state.blue, nodes: { 'worker-1': [20000] } } };
        throw new Error('ssh failed (exit 255)');
      };
      const done = relocateReplicas(config(), app(), node(2));
      if (switched) await done; else await expect(done).rejects.toThrow('ssh failed');
      expect(calls.some(c => c.host === 'w2')).toBe(switched);
    }
  });
  test('open requests on the old node get the drain time before its containers go', async () => {
    state = serving({ drainSeconds: 45 });
    await relocateReplicas(config(), app(), node(2));
    const last = calls.filter(c => c.host === 'w2').at(-1)!.script;
    expect(last.indexOf('sleep 45')).toBeGreaterThan(0);
    expect(last.indexOf('sleep 45')).toBeLessThan(last.indexOf('docker rm'));
  });
  test('replacing a node starts there first, then switches to its address', async () => {
    state = serving();
    const replacement = { ...node(1), address: '10.213.0.4', ssh: { kind: 'ssh' as const, host: 'w1b.test', user: 'root', port: 22 } };
    await relocateReplicas(config(), app(), node(1), replacement);
    expect(hosts('start')).toEqual(['w1b']);
    expect(of('switch')[0]!.script).toContain('10.213.0.4:21000');
    expect(of('switch')[0]!.script).not.toContain('10.213.0.2:');
    expect(calls.findIndex(c => c.kind === 'switch')).toBeLessThan(calls.findIndex(c => c.kind === 'remove' || c.script.includes('docker ps -aq') && c.host === 'w1'));
    calls = [];
    answers = call => call.kind === 'start' ? 'unhealthy\n' : undefined;
    await expect(relocateReplicas(config(), app(), node(1), replacement)).rejects.toThrow('worker-1 keeps serving');
    expect(of('switch')).toEqual([]);
  });
  test('delete needs every holding node before it touches the route', async () => {
    state = serving();
    answers = call => { if (call.host === 'w1' && call.kind === 'reach') throw new Error('gone'); return undefined; };
    await expect(retirePlaced(config(), app())).rejects.toMatchObject({ code: 'E_NODE_UNREACHABLE' });
    expect(changing()).toEqual([]);
  });
  test('an unreachable node is left out of the logs unless it was asked for', async () => {
    state = serving();
    answers = call => { if (call.kind !== 'logs') return undefined; if (call.host === 'w2') throw new Error('gone'); return `from ${call.host}\n`; };
    const all = await placedLogs(config(), app(), 10);
    expect(all).toContain('from master\nfrom w1\n== worker-2 ==\nno logs');
    await placedLogs(config(), app(), 10, undefined, ' --since 60s');
    expect(of('logs').at(-1)!.script).toContain('docker logs --tail 10 --since 60s ');
    await expect(placedLogs(config(), app(), 10, 'worker-2')).rejects.toMatchObject({ code: 'E_NODE_UNREACHABLE' });
    await expect(placedLogs(config(), app(), 10, 'worker-9')).rejects.toMatchObject({ code: 'E_UNKNOWN_NODE' });
  });
  test('a server without nodes never looks for worker records', async () => {
    const plain = { ...config(), cluster: undefined };
    expect(await usesNodes(plain, app({ placement: undefined }))).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe('commands', () => {
  test('logs takes --node for an App only', () => {
    expect(parseResource(['logs', 'app', 'api', '--node', 'worker-1', '-f', 's.json'])!.options.node).toBe('worker-1');
    expect(() => parseResource(['logs', 'pod', 'x', '--node', 'worker-1', '-f', 's.json'])).toThrow('--node is not valid');
  });
  for (const args of [['scale', 'app', 'api', '--replicas', '2'], ['create', 'pod', 'api'], ['delete', 'pod', 'two-prod-api-blue-2']])
    test(`${args.slice(0, 2).join(' ')} refuses a placed App`, async () => {
      const c = config([app()]);
      await expect(appResource(parseResource([...args, '-f', 's.json', '--apply'])!, c, '/unused', '{}'))
        .rejects.toMatchObject({ code: 'E_USAGE', options: { exit: 2 } });
      expect(calls).toEqual([]);
    });
});
