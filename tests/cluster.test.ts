import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nodeCommand } from '../src/modules/cluster/cli/command';
import { moveOperations } from '../src/modules/move/application/operations';
import { clusterOperations } from '../src/modules/cluster/application/operations';
import { nodeConfig, nodeGuard } from '../src/modules/cluster/application/access';
import type { AppRecord } from '../src/modules/apps/application/placed';
import { cleanScript, startAppsScript, stopAppsScript } from '../src/modules/cluster/infrastructure/host';
import { nextAddress } from '../src/modules/cluster/domain/placement';
import { configSchema, type Config } from '../src/modules/config/application/config';
import { runtimeAlertRules, runtimeHealthFiles } from '../src/modules/extensions/infrastructure/templates/monitoring/runtime-health';
import { serverResource } from '../src/modules/server/cli/resource';
import type { Snapshot } from '../src/modules/control/application/snapshot';
import { commandLabel } from '../src/cli/main';
import { CliError } from '../src/shared/domain/errors';
import { CommandError, sshArgs } from '../src/shared/infrastructure/process';
import { cli as moveCli, fakes as moveFakes, journal, log as moveLog, move, moved, NEW, OLD, originalRevision, output, toFile, useMoveWorld, world } from './fixtures/move-world';

const master = '203.0.113.10', one = '198.51.100.31', two = '198.51.100.32', three = '198.51.100.40';
const image = `registry.example/app@sha256:${'a'.repeat(64)}`;
const key = (host: string) => Buffer.from(host.padEnd(32, '-')).toString('base64');
const ssh = (host: string) => ({ kind: 'ssh' as const, host, user: 'root', port: 22 });
const real = { ...clusterOperations };

interface Host { facts: Record<string, string>; down?: boolean; running: string[]; node?: string; cleaned?: boolean; logins?: string }
let hosts: Record<string, Host>, snapshot: Snapshot, log: string[], peers: Record<string, string[]>;
let lostFlags: boolean[];
let handshake: boolean, ages: Record<string, number | undefined>, failApp: string | undefined, dir: string;
let commits: Snapshot[], records: AppRecord[];
// History records of node changes that failed before their save.
let failed: { action: string; ok: boolean }[];

const hostOf = (c: Config) => /root@([0-9.]+)/.exec(sshArgs(c, 'true').join(' '))![1]!;
const freshHost = (): Host => ({ facts: { os: 'debian-13', osName: 'Debian 13', owner: '', node: '', control: '' }, running: [] });

function fakes() {
  Object.assign(clusterOperations, {
    remote: async (c: Config, script: string) => {
      const name = hostOf(c), host = hosts[name]!;
      if (host.down) throw new CommandError('ssh exited 255', 'ssh', 255);
      if (script.includes('echo "os=')) return Object.entries(host.facts).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
      if (script.includes("jq -c '{auths:")) return '{"auths":{"asia-docker.pkg.dev":{"auth":"c2VjcmV0"}}}\n';
      if (script.includes('TWO_NODE')) host.node = /\{"cluster".*\}/.exec(script)![0];
      if (script.includes('TWO_LOGINS')) host.logins = script;
      if (script.includes('rm -rf /opt/2server/apps')) { host.cleaned = true; log.push(`clean ${name}`); }
      if (script.includes('rm -f /opt/2server/node.json')) log.push(`forget ${name}`);
      if (script.includes('docker ps -a --format')) return host.running.join('\n');
      return '';
    },
    setupHost: async (c: Config) => { log.push(`setup ${hostOf(c)}`); },
    ensureLinkHost: async (c: Config, self: { address: string }) => {
      log.push(`link ${hostOf(c)} ${self.address}`);
      return { publicKey: key(hostOf(c)) };
    },
    setLinkPeers: async (c: Config, list: { address: string }[]) => { peers[hostOf(c)] = list.map(p => p.address); },
    waitForHandshake: async () => {
      if (!handshake) throw new CliError('E_LINK_DOWN', `no answer between ${master} and ${one} on UDP 51820 after 30s`, { hint: 'Allow outbound UDP 51820 on both VMs.' });
    },
    linkStatus: async () => Object.entries(ages).map(([address, secondsAgo]) => ({ address, publicKey: key(address), secondsAgo })),
    removeLink: async (c: Config) => { log.push(`unlink ${hostOf(c)}`); },
    acquire: async () => { log.push('lock'); return ''; },
    appendHistory: async (_c: Config, _token: string, record: { action: string; ok: boolean }) => { failed.push(record); },
    release: async () => { log.push('unlock'); },
    fetchSnapshot: async () => structuredClone(snapshot),
    commitSnapshot: async (_c: Config, _base: Snapshot, next: Snapshot) => {
      // What is committed must be a configuration this version accepts.
      configSchema.parse({ ...next.config, apps: next.config.apps.map(a => ({ ...a, placement: undefined })) });
      commits.push(structuredClone(next));
      snapshot = structuredClone(next);
      log.push('commit');
    },
    resolveOrigin: async (c: Config) => { c.originIp ??= (c.ssh as { host: string }).host; },
    appRecords: async () => records,
    sleep: async (ms: number) => { log.push(`drain ${ms / 1000}s`); },
    relocateReplicas: async (c: Config, a: { name: string }, from: { name: string; endpoint: string }, to?: { endpoint: string }, o?: { lost?: boolean }) => {
      lostFlags.push(!!o?.lost);
      if (failApp === a.name) throw new Error('did not pass /health');
      log.push(`relocate ${a.name} ${from.endpoint}->${to?.endpoint ?? '-'} among ${c.cluster!.nodes.map(n => n.endpoint).join(',')}`);
    },
  });
}

const node = (name: string, host: string, address: string) => ({ name, ssh: ssh(host), address, endpoint: host, publicKey: key(host) });
const app = (name: string, placement?: Record<string, number>) =>
  ({ ...configSchema.parse(base([{ name, image, port: 8080, healthPath: '/', memoryMb: 64, cpus: 0.5 }])).apps[0]!, ...(placement ? { placement } : {}) });
function base(apps: object[] = []) {
  return { version: 1, name: 'prod', ssh: ssh(master), originIp: master, edge: { mode: 'managed' }, apps };
}
function withNodes(nodes: ReturnType<typeof node>[], apps: ReturnType<typeof app>[] = []) {
  snapshot.config = { ...configSchema.parse(base()), apps,
    cluster: { cidr: '10.213.0.0/24', port: 51820, endpoint: master, publicKey: key(master), nodes } };
  ages = Object.fromEntries(nodes.map(n => [n.address, 12]));
}

const container = (name: string, color = 'blue', state = 'running') => `prod|${name}|${color}|two-prod-${name}-${color}|${state}`;
const cli = (...args: string[]) => nodeCommand([...args, '--ssh', `root@${master}`]);
async function failure(promise: Promise<unknown>): Promise<CliError> {
  try { await promise; } catch (error) { return error as CliError; }
  throw new Error('expected a failure');
}
const hostFile = async (host: string) => {
  const file = join(dir, `${host}.json`);
  await writeFile(file, JSON.stringify({ ssh: ssh(host), originIp: host }));
  return file;
};

beforeEach(async () => {
  dir ??= await mkdtemp(join(tmpdir(), '2server-cluster-test-'));
  hosts = { [master]: freshHost(), [one]: freshHost(), [two]: freshHost(), [three]: freshHost() };
  snapshot = { version: 1, revision: crypto.randomUUID(), config: configSchema.parse(base()), env: {}, state: {} };
  [log, peers, ages, handshake, failApp, commits, records, lostFlags, failed] = [[], {}, {}, true, undefined, [], [], [], []];
  fakes();
});
afterAll(async () => {
  Object.assign(clusterOperations, real);
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('node add', () => {
  test('previews without changing anything', async () => {
    const result = await cli('add', 'worker-1', '--to', await hostFile(one));
    expect(result.lines).toEqual([
      `Add worker-1 (${one}, Debian 13) to prod`,
      '  Installs Docker, wireguard-tools and the 2server host baseline on worker-1',
      '  One of its services keeps running: 2server-metadata-events, which keeps containers off the cloud metadata API',
      '  Opens an encrypted link: master 10.213.0.1, worker-1 10.213.0.2 (UDP 51820, outbound only)',
      '  Copies registry logins for: asia-docker.pkg.dev',
      '  First worker: also installs wireguard-tools on the master. Running Apps are not restarted.',
      'Nothing changed. Pass --apply to run it.',
    ]);
    expect(log).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('c2VjcmV0');
  });

  test('the change and a failure after it began each have one history record', async () => {
    handshake = false;
    await failure(cli('add', 'worker-1', '--to', await hostFile(one), '--apply'));
    expect(failed).toEqual([expect.objectContaining({ action: 'node add', resource: 'node/worker-1', ok: false, code: 'E_LINK_DOWN' })]);
    handshake = true;
    await cli('add', 'worker-1', '--to', await hostFile(one), '--apply');
    expect(Object.values(commits[0]!.state).map(text => JSON.parse(text))).toEqual([expect.objectContaining({ action: 'node add', resource: 'node/worker-1', ok: true })]);
    expect(failed).toHaveLength(1);
  });

  test('links the host and commits the cluster last', async () => {
    const result = await cli('add', 'worker-1', '--to', await hostFile(one), '--apply');
    expect(log).toEqual(['lock', `setup ${one}`, `link ${one} 10.213.0.2`, `link ${master} 10.213.0.1`, 'commit', 'unlock']);
    expect(peers).toEqual({ [master]: ['10.213.0.2'], [one]: ['10.213.0.1'] });
    expect(JSON.parse(hosts[one]!.node!)).toEqual({ cluster: 'prod', node: 'worker-1', address: '10.213.0.2' });
    expect(snapshot.config.cluster).toEqual({ cidr: '10.213.0.0/24', port: 51820, endpoint: master, publicKey: key(master),
      nodes: [node('worker-1', one, '10.213.0.2')] });
    expect(result.data).toMatchObject({ node: { name: 'worker-1', address: '10.213.0.2', endpoint: one }, registries: ['asia-docker.pkg.dev'] });
    expect(result.lines[0]).toBe('Added worker-1. No App runs there yet. In an App file:');
  });

  test('a link that does not come up commits nothing and says so', async () => {
    handshake = false;
    const error = await failure(cli('add', 'worker-1', '--to', await hostFile(one), '--apply'));
    expect(error.code).toBe('E_LINK_DOWN');
    expect(error.options.hint).toContain('worker-1 is not part of prod yet');
    expect(commits).toEqual([]);
    expect(log.at(-1)).toBe('unlock');
  });

  test('a second run keeps the address and repairs; another target under that name is refused', async () => {
    withNodes([node('worker-1', one, '10.213.0.2')]);
    const again = await cli('add', 'worker-1', '--to', await hostFile(one), '--apply');
    expect(again.lines).toEqual(['Linked worker-1 again.']);
    expect(snapshot.config.cluster!.nodes).toHaveLength(1);
    const other = await failure(cli('add', 'worker-1', '--to', await hostFile(two), '--apply'));
    expect([other.code, other.options.exit]).toEqual(['E_NODE_IN_USE', 3]);
  });

  test.each([
    ['the master itself', master, {}, 'E_NODE_IN_USE'],
    ['a 2server server', one, { owner: 'other' }, 'E_NODE_IN_USE'],
    ['a node of another cluster', one, { node: '{"cluster":"other","node":"worker-1","address":"10.213.0.2"}' }, 'E_NODE_IN_USE'],
    ['an unsupported OS', one, { os: 'debian-11' }, 'E_FAILED'],
  ])('refuses %s before any change', async (_label, host, facts, code) => {
    hosts[host]!.facts = { ...hosts[host]!.facts, ...facts };
    expect((await failure(cli('add', 'worker-1', '--to', await hostFile(host), '--apply'))).code).toBe(code);
    expect(log.filter(l => l.startsWith('setup') || l === 'commit')).toEqual([]);
  });

  test('an unreachable host exits 4', async () => {
    hosts[one]!.down = true;
    const error = await failure(cli('add', 'worker-1', '--to', await hostFile(one)));
    expect([error.code, error.options.exit]).toEqual(['E_NODE_UNREACHABLE', 4]);
  });

  test('usage errors exit 2', async () => {
    for (const args of [['add', 'master', '--to', await hostFile(one)], ['add', 'worker-1'], ['add'], ['frob'], ['list', 'x']]) {
      const error = await failure(cli(...args));
      expect([args[0], error.code, error.options.exit]).toEqual([args[0], 'E_USAGE', 2]);
    }
    expect(commandLabel(['node', 'add', 'worker-1', '--to', 'f', '--json'])).toBe('node add');
  });
});

describe('node status and list', () => {
  beforeEach(() => {
    withNodes([node('worker-1', one, '10.213.0.2'), node('worker-2', two, '10.213.0.3')],
      [app('api', { master: 1, 'worker-1': 1, 'worker-2': 1 })]);
    hosts[master]!.running = [container('api')];
    hosts[one]!.running = [container('api')];
  });

  test('templates are not Apps with replicas, and a sick node shows no healthy link', async () => {
    hosts[master]!.running.push('prod|redis||two-prod-redis|running');
    hosts[two]!.down = true;
    const result = await cli('status');
    expect(result.lines[1]).toBe('master     10.213.0.1   -             api 1/1');
    expect(result.lines[3]).toBe('worker-2   10.213.0.3   ?, 12s ago    api 0/1');
  });

  test('names the dead node and the Apps it affects', async () => {
    hosts[two]!.down = true;
    ages['10.213.0.3'] = 361;
    const result = await cli('status');
    expect(result.lines).toEqual([
      'NODE       ADDRESS      LINK          APPS',
      'master     10.213.0.1   -             api 1/1',
      'worker-1   10.213.0.2   ok, 12s ago   api 1/1',
      'worker-2   10.213.0.3   DOWN, 6m ago  api 0/1',
      '',
      'worker-2 does not answer over SSH either. api keeps serving from master, worker-1.',
      'Remove it: 2srv node remove worker-2 --lost --apply',
    ]);
    expect(result.warnings).toEqual(['worker-2 is unreachable']);
    expect((result.data as { nodes: unknown[] }).nodes[2]).toEqual({ name: 'worker-2', address: '10.213.0.3', reachable: false,
      handshakeSecondsAgo: 361, apps: [{ name: 'api', running: 0, wanted: 1 }], problem: 'unreachable' });
    expect(log).toEqual([]);
  });

  test('a silent link to a host that answers is a problem too, and NAME narrows the rows', async () => {
    ages['10.213.0.3'] = undefined;
    const result = await cli('status', 'worker-2');
    expect((result.data as { nodes: { problem: string }[] }).nodes.map(n => n.problem)).toEqual(['link down']);
    expect(result.lines.join('\n')).toContain('DOWN, never');
    expect((await failure(cli('status', 'worker-9'))).code).toBe('E_UNKNOWN_NODE');
  });

  test('shows what a failed release left, also on a node that does not answer', async () => {
    records = [{ app: 'api', current: 'blue', nodes: [], left: [{ node: 'worker-1', containers: ['two-prod-api-green'] }, { node: 'worker-2', containers: ['two-prod-api-green'] }] }];
    snapshot.config.apps[0]!.kind = 'worker';
    hosts[two]!.down = true;
    // Already removed by hand on worker-1.
    const result = await cli('status');
    const rows = () => (result.data as { nodes: { apps: object[] }[] }).nodes.map(n => n.apps[0]);
    expect(rows()[1]).toEqual({ name: 'api', running: 1, wanted: 1 });
    expect(rows()[2]).toEqual({ name: 'api', running: 0, wanted: 1, leftovers: [{ container: 'two-prod-api-green', recorded: true }] });
    expect(result.warnings).toContain('worker-2: two-prod-api-green was left by a release of api that did not finish');
    expect(result.lines.slice(-2)).toEqual(['two-prod-api-green of api may still be on worker-2 without traffic: a release that did not finish left it. It does the same work as the serving one.',
      '  Remove it on worker-2: docker rm -f two-prod-api-green']);
    // The node is back, and Docker started the candidate again beside nothing recorded on worker-1.
    hosts[two] = { ...freshHost(), running: [container('api'), container('api', 'green')] };
    hosts[one]!.running.push(container('api', 'green'));
    records[0]!.left.shift();
    const back = (await cli('status')).data as { nodes: { apps: object[] }[] };
    expect(back.nodes.slice(1).map(n => n.apps[0])).toEqual([
      { name: 'api', running: 1, wanted: 1, leftovers: [{ container: 'two-prod-api-green', recorded: false, state: 'running' }] },
      { name: 'api', running: 1, wanted: 1, leftovers: [{ container: 'two-prod-api-green', recorded: true, state: 'running' }] }]);
    // What drains is what `app rollback` needs: only the recorded one comes with a command.
    const text = (await cli('status')).lines.join('\n');
    expect(text).toContain('two-prod-api-green of api still runs on worker-1 without traffic: normally the previous release');
    expect(text.match(/docker rm -f/g)).toHaveLength(1);
  });

  test('an adopted App counts by its container names', async () => {
    const adopted = app('shop');
    adopted.compose = { project: 'shop', services: { blue: 'b', green: 'g' }, containers: { blue: 'shop-b', green: 'shop-g' }, upstreamFile: '/u', upstreamName: 'up_x' } as never;
    snapshot.config.apps = [adopted];
    records = [{ app: 'shop', current: 'green', nodes: [], left: [] }];
    hosts[master]!.running = ['|||shop-g|running', '|||shop-b|exited', '|||someone-else|running'];
    expect(((await cli('status')).data as { nodes: { apps: object[] }[] }).nodes[0]!.apps).toEqual([{ name: 'shop', running: 1, wanted: 1 }]);
  });

  test('list reads the master only', async () => {
    hosts[one]!.down = hosts[two]!.down = true;
    const result = await cli('list');
    expect(result.lines[1]).toBe(`master     10.213.0.1   ${master}`);
    expect(result.lines).toHaveLength(4);
  });
});

describe('node remove', () => {
  beforeEach(() => {
    withNodes([node('worker-1', one, '10.213.0.2'), node('worker-2', two, '10.213.0.3')],
      [app('api', { master: 1, 'worker-1': 1 }), app('reports', { 'worker-1': 1 })]);
    hosts[master]!.running = [container('api')];
  });

  test('a node that is dead, unlinked or runs no replica is not one that keeps serving', async () => {
    snapshot.config.apps = [app('api', { 'worker-1': 1, 'worker-2': 1 })];
    records = [{ app: 'api', current: 'blue', nodes: ['worker-1', 'worker-2'], left: [] }];
    hosts[master]!.running = [];
    const refused = async () => {
      const error = await failure(cli('remove', 'worker-1', '--apply'));
      expect([error.code, error.message]).toEqual(['E_LAST_REPLICA', 'api has no running replica outside worker-1; worker-2 should run one but does not']);
      expect(log.filter(l => l !== 'lock' && l !== 'unlock')).toEqual([]);
    };
    await refused();                                                       // answers, runs nothing
    hosts[two]!.running = [container('api', 'green'), container('api', 'blue', 'exited')];
    await refused();                                                       // only a candidate or a stopped one
    hosts[two]!.running = [container('api')];
    ages['10.213.0.3'] = 400;
    await refused();                                                       // no traffic can reach it
    ages['10.213.0.3'] = 12;
    hosts[two]!.down = true;
    await refused();
    expect((await cli('remove', 'worker-1', '--allow-outage', 'api')).lines[1]).toContain('it stops serving');
    hosts[two]!.down = false;
    expect((await cli('remove', 'worker-1')).lines[1]).toContain('worker-2 keeps serving');
  });

  test('refuses to remove the last replica unless exactly those Apps are named', async () => {
    for (const extra of [[], ['--allow-outage', 'api'], ['--allow-outage', 'reports,api']]) {
      const error = await failure(cli('remove', 'worker-1', ...extra, '--apply'));
      expect([error.code, error.options.exit, error.options.details]).toEqual(['E_LAST_REPLICA', 3, { apps: ['reports'] }]);
    }
    expect((await failure(cli('remove', 'worker-1'))).options.hint).toContain('2srv node remove worker-1 --allow-outage reports --apply');
    expect(log.filter(l => l !== 'lock' && l !== 'unlock')).toEqual([]);
    expect((await failure(cli('remove', 'worker-2', '--allow-outage', 'reports'))).code).toBe('E_USAGE');
  });

  test('previews, then drains the node, unlinks, cleans and commits', async () => {
    const preview = await cli('remove', 'worker-1', '--allow-outage', 'reports');
    expect(preview.lines[1]).toBe('  api      1 of 2 replicas runs there; master keeps serving');
    expect(preview.lines[2]).toBe('  reports  1 of 1 replica runs there; it stops serving');
    expect(log).toEqual([]);
    const result = await cli('remove', 'worker-1', '--allow-outage', 'reports', '--apply');
    expect(log).toEqual(['lock', `relocate api ${one}->- among ${one},${two}`, `relocate reports ${one}->- among ${one},${two}`, 'drain 70s',
      `clean ${one}`, `unlink ${one}`, 'commit', `forget ${one}`, 'unlock']);
    expect(peers[master]).toEqual(['10.213.0.3']);
    expect(snapshot.config.cluster!.nodes.map(n => n.name)).toEqual(['worker-2']);
    expect(result.lines[0]).toContain('Take it out of placement in: api, reports.');
    expect(log).not.toContain(`unlink ${master}`);
  });

  test('an unreachable node needs --lost, which never touches the host and says what stays', async () => {
    hosts[one]!.down = true;
    const error = await failure(cli('remove', 'worker-1', '--allow-outage', 'reports', '--apply'));
    expect([error.code, error.options.exit]).toEqual(['E_NODE_UNREACHABLE', 4]);
    const result = await cli('remove', 'worker-1', '--lost', '--allow-outage', 'reports', '--apply');
    expect(result.warnings![0]).toContain('registry logins');
    expect(lostFlags).toEqual([true, true]);
    expect(log.some(l => l.startsWith('clean') || l.startsWith('unlink'))).toBe(false);
    expect(snapshot.config.cluster!.nodes.map(n => n.name)).toEqual(['worker-2']);
  });

  test('a run that stops half way reports what moved and keeps the node', async () => {
    failApp = 'reports';
    const error = await failure(cli('remove', 'worker-1', '--allow-outage', 'reports', '--apply'));
    expect([error.code, error.options.exit, error.options.details]).toEqual(['E_PARTIAL', 5, { moved: ['api'], left: ['reports'] }]);
    expect(commits).toEqual([]);
  });
});

describe('node replace', () => {
  beforeEach(() => withNodes([node('worker-1', one, '10.213.0.2'), node('worker-2', two, '10.213.0.3')],
    [app('api', { master: 1, 'worker-1': 1 })]));

  test('sets up the new host, moves Apps, then cleans the old one', async () => {
    const file = await hostFile(three);
    const preview = await cli('replace', 'worker-1', '--to', file);
    expect(preview.lines.join('\n')).toContain('at 10.213.0.4');
    expect(log).toEqual([]);
    const result = await cli('replace', 'worker-1', '--to', file, '--apply');
    expect(log).toEqual(['lock', `setup ${three}`, `link ${three} 10.213.0.4`, `link ${master} 10.213.0.1`,
      `relocate api ${one}->${three} among ${three},${two}`, 'drain 70s', `clean ${one}`, `unlink ${one}`, 'commit', `forget ${one}`, 'unlock']);
    expect(peers[master]).toEqual(['10.213.0.4', '10.213.0.3']);
    expect(snapshot.config.cluster!.nodes[0]).toEqual(node('worker-1', three, '10.213.0.4'));
    expect(result.lines).toEqual(['Replaced worker-1. App files do not change.']);
  });

  test('an App that only keeps its previous release there is moved for rollback, and removal says it is lost', async () => {
    snapshot.config.apps.push(app('old', { master: 1 }));
    hosts[master]!.running = [container('api')];
    records = [{ app: 'old', current: 'blue', nodes: ['worker-1'], left: [] }];
    const file = await hostFile(three);
    expect((await cli('replace', 'worker-1', '--to', file)).lines.join('\n')).toContain('old      its previous release is prepared there for app rollback');
    expect((await cli('remove', 'worker-1')).lines.join('\n')).toContain('old      only its previous release is there; app rollback loses those replicas');
    await cli('replace', 'worker-1', '--to', file, '--apply');
    expect(log.filter(l => l.startsWith('relocate')).map(l => l.split(' ')[1])).toEqual(['api', 'old']);
  });

  test('a dead old host does not stop it', async () => {
    hosts[one]!.down = true;
    const result = await cli('replace', 'worker-1', '--to', await hostFile(three), '--apply');
    expect(result.warnings![0]).toContain('could not be cleaned');
    expect(snapshot.config.cluster!.nodes[0]!.endpoint).toBe(three);
  });

  test('refuses the node itself and leaves the old node committed when an App does not start', async () => {
    expect((await failure(cli('replace', 'worker-1', '--to', await hostFile(one), '--apply'))).code).toBe('E_NODE_IN_USE');
    failApp = 'api';
    await failure(cli('replace', 'worker-1', '--to', await hostFile(three), '--apply'));
    expect(commits).toEqual([]);
    // The refusal changed nothing and has no record; the failed App start has one.
    expect(failed).toEqual([expect.objectContaining({ action: 'node replace', ok: false })]);
  });
});

test('node changes are refused while a server move is open', async () => {
  const before = clusterOperations.remote;
  clusterOperations.remote = async (c, script) => script.includes('move.json') ? 'moving\n' : before(c, script);
  const error = await failure(cli('add', 'worker-1', '--to', await hostFile(one), '--apply'));
  expect([error.code, error.options.exit]).toEqual(['E_MOVE_INCOMPLETE', 3]);
  expect(log).toEqual(['lock', 'unlock']);
});

test('addresses and the worker guard', () => {
  expect(nextAddress('10.213.0.0/24')).toBe('10.213.0.2');
  const c = { name: 'prod', cluster: { nodes: [{ address: '10.213.0.2' }, { address: '10.213.0.4' }] } } as unknown as Config;
  expect(nextAddress('10.213.0.0/24', c.cluster)).toBe('10.213.0.3');
  const guard = nodeGuard(c, node('worker-1', one, '10.213.0.2'));
  expect(guard).toContain('/opt/2server/node.json');
  expect(guard).toContain('exit 1');
});

describe('node commands: what a rerun, a second machine and a half-removed App meet', () => {
  test('a replica on a node already removed does not count', async () => {
    withNodes([node('worker-1', one, '10.213.0.2'), node('worker-2', two, '10.213.0.3')], [app('api', { 'worker-1': 1, 'worker-2': 1 })]);
    hosts[two]!.running = [container('api')];
    await cli('remove', 'worker-1', '--apply');
    const error = await failure(cli('remove', 'worker-2', '--apply'));
    expect([error.code, error.options.details]).toEqual(['E_LAST_REPLICA', { apps: ['api'] }]);
  });

  test('the node keeps its identity until the commit, so a failed one can be rerun', async () => {
    withNodes([node('worker-1', one, '10.213.0.2')]);
    const commit = clusterOperations.commitSnapshot;
    clusterOperations.commitSnapshot = async () => { throw new Error('lost the master'); };
    await failure(cli('remove', 'worker-1', '--apply'));
    expect(log).not.toContain(`forget ${one}`);
    clusterOperations.commitSnapshot = commit;
    log = [];
    await cli('remove', 'worker-1', '--apply');
    expect(log.indexOf('commit')).toBeLessThan(log.indexOf(`forget ${one}`));
  });

  test('repairing a link keeps the endpoint the node was added with', async () => {
    withNodes([{ ...node('worker-1', one, '10.213.0.2'), endpoint: '10.0.0.7' }]);
    const file = await hostFile(one);
    expect((await cli('add', 'worker-1', '--to', file)).lines.join('\n')).toContain('Keeps the endpoint 10.0.0.7');
    await cli('add', 'worker-1', '--to', file, '--apply');
    expect(snapshot.config.cluster!.nodes[0]!.endpoint).toBe('10.0.0.7');
    await cli('add', 'worker-1', '--to', file, '--endpoint', one, '--apply');
    expect(snapshot.config.cluster!.nodes[0]!.endpoint).toBe(one);
  });

  test('a key path is not saved, and a node without one gets the connection key', async () => {
    const file = join(dir, 'keyed.json');
    await writeFile(file, JSON.stringify({ ssh: { ...ssh(one), identityFile: '/keys/worker' }, originIp: one }));
    expect((await cli('add', 'worker-1', '--to', file)).lines.join('\n')).toContain('The key path for worker-1 is not saved');
    await cli('add', 'worker-1', '--to', file, '--apply');
    expect(JSON.stringify(snapshot.config)).not.toContain('/keys/worker');
    const connected: Config = { ...snapshot.config, ssh: { ...ssh(master), identityFile: '/keys/operator' } };
    expect(sshArgs(nodeConfig(connected, 'worker-1'), 'true').join(' ')).toContain('-i /keys/operator');
  });
});

// A drain that began before is removing the container: Docker refuses a second
// removal and still lists it for a moment.
test('cleaning a worker waits for a drain that is removing the same container', async () => {
  const root = await mkdtemp(join(tmpdir(), 'two-clean-'));
  try {
    for (const d of ['bin', 'apps/api']) await mkdir(join(root, d), { recursive: true });
    await writeFile(join(root, 'apps/api/app.env'), 'TOKEN=x\n');
    await writeFile(join(root, 'left'), 'x\nx\nx\n');
    await writeFile(join(root, 'bin/docker'), `#!/bin/bash
case "$1" in
  ps) [ -s '${root}/left' ] || exit 0; echo c1; sed '1d' '${root}/left' > '${root}/next'; mv '${root}/next' '${root}/left';;
  rm) echo 'removal of container c1 is already in progress' >&2; exit 1;;
esac
`);
    await chmod(join(root, 'bin/docker'), 0o755);
    const p = Bun.spawn(['bash', '-se'], { env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` },
      stdin: new Blob([cleanScript('prod', '').replaceAll('/opt/2server', root).replaceAll('/root/.docker', join(root, 'docker'))]), stdout: 'pipe', stderr: 'pipe' });
    const err = await new Response(p.stderr).text();
    expect(await p.exited, err).toBe(0);
    expect(await Bun.file(join(root, 'apps/api/app.env')).exists()).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

// The real stop and start scripts against a fake Docker: one file per container.
test('a move restarts only what it stopped, never a generation that was deployed over', async () => {
  const root = await mkdtemp(join(tmpdir(), 'two-stopped-'));
  try {
    for (const d of ['bin', 'all', 'up']) await mkdir(join(root, d));
    await writeFile(join(root, 'bin/docker'), `#!/bin/bash
cd '${root}'
case "$1" in
  ps) app=; for a in "$@"; do case "$a" in label=io.2server.app=*) app="\${a##*=}";; esac; done
      for n in $(ls up); do read -r a g id < "all/$n"; if [ -z "$app" ]; then case "$*" in *Label*app*) echo "$n|$id|$a|$g";; *) echo "$n";; esac; elif [ "$a" = "$app" ]; then echo "$g"; fi; done;;
  inspect) n="\${@: -1}"; [ -f "all/$n" ] || exit 1; read -r a g id < "all/$n"; case "$*" in *.Id*) echo "$id";; *-f*) echo "$a $g";; esac;;
  stop) rm -f "up/$2";;
  start) touch "up/$2";;
esac
`);
    await chmod(join(root, 'bin/docker'), 0o755);
    const container = async (name: string, generation: string, id = name) => {
      await writeFile(join(root, 'all', name), `api ${generation} id-${id}\n`);
      await writeFile(join(root, 'up', name), '');
    };
    const bash = async (text: string) => {
      const p = Bun.spawn(['bash', '-se'], { env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` },
        stdin: new Blob([text.replaceAll('/opt/2server', root)]), stdout: 'pipe', stderr: 'pipe' });
      const err = await new Response(p.stderr).text();
      expect(await p.exited, err).toBe(0);
      return (await new Response(p.stdout).text()).trim();
    };
    const up = async () => [...new Bun.Glob('*').scanSync(join(root, 'up'))].sort();
    await container('blue', 'blue');
    // Left by a failed release: stopped with the rest, never started in place of what served.
    await container('a-candidate', 'green');
    await bash(stopAppsScript('prod', '', 'first', { api: 'blue' }));
    expect(await up()).toEqual([]);
    expect(await Bun.file(join(root, 'move-stopped')).text()).toBe('blue id-blue\n');
    await rm(join(root, 'all/a-candidate'));
    // The worker was lost at the end of that move, and the App was deployed again.
    await container('green', 'green');
    await bash(startAppsScript(''));
    expect(await up()).toEqual(['green']);
    await writeFile(join(root, 'move-stopped'), 'blue id-blue\n');
    await writeFile(join(root, 'move-stopped.move'), 'first\n');
    await bash(stopAppsScript('prod', '', 'second', { api: 'green' }));
    expect(await up()).toEqual([]);
    expect(await bash(startAppsScript(''))).toBe('');
    expect(await up()).toEqual(['green']);
    // Two deploys on the new master made another container under the recorded name.
    await bash(stopAppsScript('prod', '', 'third', { api: 'green' }));
    await container('green', 'green', 'newer');
    await rm(join(root, 'up/green'));
    expect(await bash(startAppsScript(''))).toBe('api');
    expect(await up()).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

describe('server move with workers', () => {
  const w1 = '198.51.100.31', w2 = '198.51.100.32';
  interface Worker { down?: boolean; master?: { publicKey: string; endpoint: string }; peers?: unknown }
  let workers: Record<string, Worker>, masters: Record<string, string[]>, lose: { host: string; at: string } | undefined;
  const saved = { ...moveFakes };
  const masterKey = (host: string) => key(`master ${host}`);
  const address = (c: Config) => /@([a-z0-9.-]+) /.exec(sshArgs(c, 'true').join(' ') + ' ')![1]!;
  const lostError = () => new CommandError('ssh exited 255', 'ssh', 255);

  Object.assign(moveFakes, {
    appRecords: () => [],
    workerScript: (c: Config, text: string) => {
      const host = address(c), worker = workers[host]!;
      const what = text.includes('move-stopped.new') ? 'stop' : text.includes('mv /opt/2server/move-started /opt/2server/move-stopped') ? 'reopen'
        : text.includes('mv /opt/2server/move-stopped /opt/2server/move-started') ? 'start' : text.includes('rm -f /opt/2server/move-started') ? 'forget' : 'probe';
      if (lose?.host === host && lose.at === what) worker.down = true;
      if (worker.down) throw lostError();
      if (!text.includes('/opt/2server/node.json')) throw new Error('a worker script without its guard');
      if (what !== 'probe') moveLog.push(`worker ${what} ${host}`);
      return '';
    },
    ensureLinkHost: (c: Config, self: { address: string }) => {
      const host = address(c);
      (host === 'old.example' ? world.old : world.new).link = self.address;
      return { publicKey: masterKey(host) };
    },
    setLinkPeers: (c: Config, list: { address: string; publicKey: string; endpoint: string }[]) => {
      const host = address(c);
      if (workers[host]) {
        if (workers[host].down) throw lostError();
        workers[host].master = { publicKey: list[0]!.publicKey, endpoint: list[0]!.endpoint };
        moveLog.push(`worker link ${host}`);
      } else masters[host] = list.map(p => p.address);
    },
  });
  useMoveWorld();
  afterAll(() => { Object.assign(moveFakes, saved); });

  beforeEach(() => {
    workers = { [w1]: { master: { publicKey: key(OLD), endpoint: OLD } }, [w2]: { master: { publicKey: key(OLD), endpoint: OLD } } };
    [masters, lose] = [{}, undefined];
    const snapshot = world.old.snapshots[originalRevision]!;
    snapshot.config = { ...snapshot.config, cluster: { cidr: '10.213.0.0/24', port: 51820, endpoint: OLD, publicKey: key(OLD),
      nodes: [node('worker-1', w1, '10.213.0.2'), node('worker-2', w2, '10.213.0.3')] } };
  });
  const published = () => world.new.snapshots[world.new.revision!]!.config.cluster!;
  const workerLog = () => moveLog.filter(l => l.startsWith('worker '));

  test('workers stop with the freeze, keep their address and learn the new master at open', async () => {
    const preview = await moveCli('--to', toFile);
    expect(preview.data.workers).toEqual(['worker-1', 'worker-2']);
    expect((await moveCli(...move())).exit).toBe(0);
    moved();
    expect(published()).toMatchObject({ endpoint: NEW, publicKey: masterKey('new.example'), nodes: [{ address: '10.213.0.2' }, { address: '10.213.0.3' }] });
    for (const host of [w1, w2]) expect(workers[host]!.master).toEqual({ publicKey: masterKey('new.example'), endpoint: NEW });
    // The old master kept its workers beside the new VM; the new one ends with the workers only.
    expect(masters['old.example']).toEqual(['10.213.0.254', '10.213.0.2', '10.213.0.3']);
    expect(masters['new.example']).toEqual(['10.213.0.2', '10.213.0.3']);
    expect(world.new.link).toBe('10.213.0.1');
    expect(moveLog.indexOf(`worker stop ${w1}`)).toBeLessThan(moveLog.indexOf('fence'));
    expect(moveLog.indexOf('storeSnapshot')).toBeLessThan(moveLog.indexOf(`worker link ${w1}`));
    expect(moveLog.indexOf(`worker link ${w1}`)).toBeLessThan(moveLog.indexOf(`worker start ${w1}`));

    expect((await moveCli('finish', '--apply')).exit).toBe(0);
    expect(world.new.link).toBe('10.213.0.1');
    expect(world.old.link).toBeUndefined();
    expect(workerLog()).toContain(`worker forget ${w1}`);
  });

  test('a worker of another server is not an empty target', async () => {
    const readHost = moveOperations.readHost;
    moveOperations.readHost = async (c: Config) => ({ ...await readHost(c), ...(address(c) === 'new.example' ? { worker: true } : {}) });
    try {
      const { exit, error } = await moveCli(...move());
      expect([exit, error!.code]).toEqual([3, 'E_MOVE_BLOCKED']);
      expect(JSON.stringify(error!.options.details)).toContain('worker node of a server');
    } finally { moveOperations.readHost = readHost; }
  });

  test('a worker that does not answer before the link is up blocks the move', async () => {
    workers[w2]!.down = true;
    for (const args of [['--to', toFile], move()]) {
      const { exit, error } = await moveCli(...args);
      expect([exit, error!.code]).toEqual([3, 'E_MOVE_BLOCKED']);
      expect(error!.options.details).toMatchObject({ blockers: [{ code: 'node', subject: 'node:worker-2' }] });
    }
    expect(world.old.journal).toBeUndefined();
    expect(masters).toEqual({});
  });

  test('a worker lost after that is reported and does not stop the move', async () => {
    lose = { host: w2, at: 'stop' };
    const { exit, result } = await moveCli(...move());
    expect(exit).toBe(0);
    moved();
    expect(result!.warnings!.join('\n')).toContain('worker-2 did not stop its Apps; when it answers: 2srv node add worker-2 --to FILE --apply');
    expect(workers[w1]!.master!.endpoint).toBe(NEW);
    expect(workers[w2]!.master!.endpoint).toBe(OLD);
  });

  test('rollback before the freeze keeps the master link for the workers', async () => {
    expect((await moveCli('--to', toFile, '--copy-only', '--apply')).exit).toBe(0);
    expect((await moveCli('rollback', '--apply')).exit).toBe(0);
    expect(masters['old.example']).toEqual(['10.213.0.2', '10.213.0.3']);
    expect(world.old.link).toBe('10.213.0.1');
    expect(world.new.link).toBeUndefined();
  });

  test('rollback after a failed switch starts the workers again on the old master', async () => {
    world.dnsStuck = true;
    expect((await moveCli(...move())).exit).toBe(5);
    expect(journal().frozenAt).toBeDefined();
    moveLog.length = 0;
    expect((await moveCli('rollback', '--apply')).exit).toBe(0);
    expect(masters['old.example']).toEqual(['10.213.0.2', '10.213.0.3']);
    expect(world.old.link).toBe('10.213.0.1');
    for (const host of [w1, w2]) expect(workers[host]!.master).toEqual({ publicKey: key(OLD), endpoint: OLD });
    expect(workerLog().filter(l => l.endsWith(w1))).toEqual([`worker reopen ${w1}`, `worker link ${w1}`, `worker start ${w1}`]);
  });

  test('rollback after open stops what the workers run, repoints them and starts the old set', async () => {
    expect((await moveCli(...move())).exit).toBe(0);
    const since = journal().openedAt!;
    moveLog.length = 0;
    world.discardConfirmed = true;
    expect((await moveCli('rollback', '--discard-since', since, '--apply')).exit).toBe(0);
    for (const host of [w1, w2]) expect(workers[host]!.master).toEqual({ publicKey: key(OLD), endpoint: OLD });
    expect(workerLog().filter(l => l.endsWith(w1))).toEqual([`worker reopen ${w1}`, `worker link ${w1}`, `worker start ${w1}`]);
    expect(world.old.link).toBe('10.213.0.1');
    expect(output()).toContain('Back on');
  });
});

test('get vm prints a line per node on a server reached by plain SSH', async () => {
  const base = { version: 1, name: 'prod', ssh: ssh(master), originIp: master, edge: { mode: 'managed' } };
  const cluster = { cidr: '10.213.0.0/24', port: 51820, endpoint: master, publicKey: key(master), nodes: [node('worker-1', one, '10.213.0.2')] };
  const printed: string[] = [], write = console.log;
  console.log = (line: string) => { printed.push(line); };
  try { await serverResource({ verb: 'get', resource: 'vm', options: {}, apply: false } as never, configSchema.parse({ ...base, cluster }), '', ''); }
  finally { console.log = write; }
  expect(JSON.parse(printed[0]!)).toEqual({ name: 'prod', nodes: [
    { name: 'master', address: '10.213.0.1', endpoint: master }, { name: 'worker-1', address: '10.213.0.2', endpoint: one },
  ] });
});

test('the collector reports the handshake age of every node, including one never seen', async () => {
  const root = await mkdtemp(join(tmpdir(), 'two-node-age-'));
  try {
    for (const d of ['bin', 'control/current']) await mkdir(join(root, d), { recursive: true });
    const nodes = [node('worker-1', one, '10.213.0.2'), node('worker-2', two, '10.213.0.3')];
    await writeFile(join(root, 'control/current/snapshot.json'), JSON.stringify({ config: { cluster: { nodes } } }));
    const stubs = { docker: 'exit 1', timeout: 'shift; exec "$@"', wg: `printf '%s\\t%s\\n' '${nodes[0]!.publicKey}' "$(( $(date +%s) - 7 ))"` };
    for (const [name, body] of Object.entries(stubs)) {
      await writeFile(join(root, 'bin', name), `#!/bin/bash\n${body}\n`);
      await chmod(join(root, 'bin', name), 0o755);
    }
    const c = configSchema.parse({ version: 1, name: 'prod', ssh: ssh(master), edge: { mode: 'managed' } });
    const run = Bun.spawn(['bash', '-se'], { env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` },
      stdin: new Blob([runtimeHealthFiles(c)['runtime-metrics.sh']!.replaceAll('/opt/2server', root)]), stdout: 'pipe', stderr: 'pipe' });
    const err = await new Response(run.stderr).text();
    expect(await run.exited, err).toBe(0);
    const metrics = await Bun.file(join(root, 'metrics/runtime.prom')).text();
    const age = (name: string) => Number(new RegExp(`two_node_handshake_age_seconds\\{node="${name}"\\} (\\d+)`).exec(metrics)![1]);
    expect(age('worker-1')).toBeLessThan(60);
    expect(age('worker-2')).toBeGreaterThan(180);
    expect(runtimeAlertRules).toContain('two_node_handshake_age_seconds > 180');
  } finally { await rm(root, { recursive: true, force: true }); }
});
