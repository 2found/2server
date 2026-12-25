// The whole script against a fake gcloud: bun test ./scripts/live
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import type { Cloud } from './fake-gcloud';
import { Gcp, type Image, images, newRun, REQUIRED_APIS } from './gcp';
import { spent } from './ledger';

let home: string, file: string;
const quota = (metric: string, limit: number) => ({ metric, limit, usage: 0 });
const production = { name: 'app-prod', zone: 'https://compute/zones/asia-southeast1-a', status: 'RUNNING' };
const empty = (): Cloud => ({
  apis: REQUIRED_APIS, metadata: 'abc', calls: [], fail: [],
  quotas: [quota('CPUS', 24), quota('E2_CPUS', 24), quota('INSTANCES', 24), quota('IN_USE_ADDRESSES', 8), quota('SSD_TOTAL_GB', 500)],
  globalQuotas: [quota('CPUS_ALL_REGIONS', 32), quota('NETWORKS', 5), quota('FIREWALLS', 100), quota('SUBNETWORKS', 100)],
  resources: { instances: [], disks: [], networks: [{ name: 'default' }] },
});
const cloud = () => JSON.parse(readFileSync(file, 'utf8')) as Cloud;
const set = (patch: Partial<Cloud>) => writeFile(file, JSON.stringify({ ...empty(), ...patch }));
const names = () => Object.values(cloud().resources).flat().map(r => r.name).sort();
const changes = () => cloud().calls.filter(c => / (create|delete|add-labels) /.test(c));

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'bs-k8cy-live-'));
  file = join(home, 'cloud.json');
  await mkdir(join(home, 'bin'));
  await writeFile(join(home, 'bin/gcloud'), `#!/bin/sh\nexec '${process.execPath}' '${resolve(import.meta.dir, 'fake-gcloud.ts')}' "$@"\n`);
  await chmod(join(home, 'bin/gcloud'), 0o755);
  await set({});
});
afterEach(() => rm(home, { recursive: true, force: true }));

const state = () => join(home, '.local/state/2server-live');
const ledger = () => JSON.parse(readFileSync(join(state(), 'ledger.json'), 'utf8'));
const evidence = () => JSON.parse(readFileSync(join(state(), 'runs', readdirSync(join(state(), 'runs')).sort().at(-1)!, 'evidence.json'), 'utf8'));
const smoke = ['--project', 'my-test-project', '--region', 'us-central1', '--cap-usd', '10', '--hours', '0.5', '--scenario', 'smoke'];
const shared = [...smoke, '--shared-project', 'my-test-project'];

function start(args: string[], env: Record<string, string> = {}) {
  const p = spawn(process.execPath, [resolve(import.meta.dir, 'run.ts'), ...args], {
    detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOME: home, PATH: `${join(home, 'bin')}${delimiter}${process.env.PATH}`, FAKE_GCLOUD: file,
      TWO_SERVER_SSH_MUX: '0', LIVE_TEST_DENY_PROJECTS: '', TWO_LIVE_ID: '', ...env },
  });
  let out = '';
  p.stdout.on('data', d => out += d);
  p.stderr.on('data', d => out += d);
  const done = new Promise<{ code: number | null; out: string }>(done => p.on('close', code => done({ code, out })));
  return { pid: p.pid!, done, out: () => out };
}
const run = (args: string[], env?: Record<string, string>) => start(args, env).done;

describe('live test run', () => {
  test('smoke: temporary VMs that only this run owns, then nothing left', async () => {
    await set({ resources: { instances: [production], disks: [], networks: [{ name: 'default' }] } });
    const result = await run(shared);
    expect({ code: result.code, out: result.code ? result.out : '' }).toEqual({ code: 0, out: '' });
    // The plan and the estimate are printed before the first create.
    expect(result.out.indexOf('Cost: at most 2 VMs x 0.5 h')).toBeGreaterThan(0);
    expect(result.out.indexOf('Cost: at most 2 VMs x 0.5 h')).toBeLessThan(result.out.indexOf('> smoke: network'));
    expect(names()).toEqual(['app-prod', 'default']);

    const calls = cloud().calls;
    const created = calls.filter(c => c.startsWith('compute instances create '));
    expect(created.length).toBe(2);
    for (const call of created) for (const part of ['two-live-', '--labels=purpose=2server-live-test,', '--max-run-duration=1800s',
      '--instance-termination-action=DELETE', '--no-scopes', '--metadata=enable-oslogin=FALSE,block-project-ssh-keys=TRUE',
      '--metadata-from-file=ssh-keys=', '--zone=us-central1-a', '--service-account=two-live-']) expect(call).toContain(part);
    expect(calls.filter(c => c.startsWith('compute disks add-labels two-live-')).length).toBe(2);
    expect(calls.filter(c => c.startsWith('compute firewall-rules create '))).toEqual([expect.stringContaining('--allow=tcp:22 --source-ranges=35.235.240.0/20')]);
    // Nothing is deleted that this run did not make, and no project setting is written.
    for (const call of changes()) expect(call).toContain('two-live-');
    expect(calls.filter(c => /project-info (add|set|update)|add-iam-policy|services (enable|disable)/.test(c))).toEqual([]);

    const report = evidence();
    expect(report).toMatchObject({ result: 'passed', finished: ['smoke'], leftover: { found: [] },
      foreign: { before: { 'instance asia-southeast1-a/app-prod': 'RUNNING', 'network default': '', 'project metadata': 'abc' }, changed: [] } });
    expect(report.proven.join(' ')).toContain('WireGuard handshake');
    expect(report.notProven).toContain('server move on real VMs (--scenario move)');
    expect(ledger()[0]).toMatchObject({ clean: true, reservedUsd: 0.041 });
    expect(ledger()[0].actualUsd).toBeGreaterThan(0);
    // The key and the connection files are gone with the VMs.
    expect(readdirSync(join(state(), 'runs')).every(id => !existsSync(join(state(), 'runs', id, 'home')))).toBe(true);
  }, 60_000);

  test('refuses before any change', async () => {
    const refused = async (patch: Partial<Cloud>, args: string[], message: string, env?: Record<string, string>) => {
      await set(patch);
      const result = await run(args, env);
      expect({ code: result.code, out: result.out }).toEqual({ code: 2, out: expect.stringContaining(message) });
      expect(changes()).toEqual([]);
    };
    await refused({}, smoke, 'LIVE_TEST_DENY_PROJECTS', { LIVE_TEST_DENY_PROJECTS: 'other,my-test-project' });
    await refused({ resources: { instances: [production], disks: [] } }, smoke, 'Pass --shared-project my-test-project');
    await refused({ resources: { instances: [production], disks: [] } }, [...smoke, '--shared-project', 'other-project'], 'takes the --project id again');
    await refused({ resources: { instances: [{ ...production, zone: 'https://compute/zones/us-central1-b' }], disks: [] } }, shared, 'holds no other VM');
    await refused({ apis: ['compute.googleapis.com'] }, smoke, 'iap.googleapis.com');
    await refused({ quotas: [{ metric: 'IN_USE_ADDRESSES', limit: 8, usage: 7 }] }, smoke, 'IN_USE_ADDRESSES: 7 of 8 used, 2 needed');
    await refused({}, smoke.map(a => a === '10' ? '0.01' : a), 'Over the cap');
    await refused({}, smoke.map(a => a === 'us-central1' ? 'europe-west1' : a), 'No VM price');
    await refused({}, [...smoke, '--dns', 'example.com'], '--dns is not built');
    await refused({}, ['--region', 'us-central1', '--cap-usd', '10', '--hours', '1'], '--project is required');
    await refused({}, ['--project', 'my-test-project', '--region', 'us-central1', '--hours', '1'], '--cap-usd');
  }, 60_000);

  test('earlier runs count against the cap', async () => {
    await mkdir(state(), { recursive: true });
    const old = { id: 'old', pid: 1, project: 'p', region: 'us-central1', scenario: 'all', startedAt: '', runs: [], resources: [] };
    await writeFile(join(state(), 'ledger.json'), JSON.stringify([{ ...old, reservedUsd: 9.97, clean: false, actualUsd: 0.01 }]));
    const result = await run(smoke);
    expect(result.out).toContain('Over the cap');
    expect(changes()).toEqual([]);
    // A run that cleaned up counts what it used, not what it could have.
    expect(spent([{ ...old, reservedUsd: 9.97, clean: true, actualUsd: 0.01 }])).toBe(0.01);
  });

  test('a failed step still deletes everything', async () => {
    await set({ linkDown: true });
    const result = await run(smoke);
    expect(result.code).toBe(1);
    expect(result.out).toContain('UDP 51820');
    expect(names()).toEqual(['default']);
    expect(evidence()).toMatchObject({ result: 'failed', finished: [], leftover: { found: [] } });
  }, 60_000);

  test('a VM that cannot be created takes the others with it', async () => {
    await set({ fail: ['-b --zone='] });
    const result = await run(smoke);
    expect(result.code).toBe(1);
    expect(names()).toEqual(['default']);
  }, 60_000);

  test('what cannot be deleted is named, kept in the ledger and left to a person', async () => {
    await set({ fail: ['networks delete'] });
    const result = await run(smoke);
    expect(result.code).toBe(1);
    expect(result.out).toContain('LEFT BEHIND');
    const [left] = evidence().leftover.found;
    expect(left).toMatch(/^network two-live-[a-f0-9]{6}$/);
    expect(ledger()[0].clean).toBe(false);
    expect(ledger()[0].actualUsd).toBeUndefined();
    expect(ledger()[0].resources.map((r: { name: string }) => r.name)).toContain(left.split(' ')[1]);

    // --sweep lists the command and deletes nothing.
    await set({ resources: cloud().resources });
    const listed = await run(['--project', 'my-test-project', '--sweep']);
    expect(listed.code).toBe(1);
    expect(listed.out).toContain(`gcloud compute networks delete ${left.split(' ')[1]} --project=my-test-project`);
    expect(changes()).toEqual([]);

    // The next run says what is there and leaves it.
    const next = await run(smoke);
    expect({ code: next.code, out: next.code ? next.out : '' }).toEqual({ code: 0, out: '' });
    expect(next.out).toContain(`not touched (see --sweep):\n  ${left}`);
    expect(names()).toEqual(['default', left.split(' ')[1]]);
  }, 90_000);

  test('teardown deletes only the names the run recorded, and of VMs only labelled ones', async () => {
    const ours = { purpose: '2server-live-test', 'two-live-run': 'abc123' };
    const vm = (name: string, labels: Record<string, string>) => ({ name, zone: 'https://compute/zones/us-central1-a', labels });
    await set({ resources: { instances: [vm('two-live-abc123-a', ours), vm('two-live-abc123-b', {}), vm('two-live-abc123-z', ours),
      vm('two-live-ffffff-a', { purpose: '2server-live-test' }), vm('app-prod', ours)], disks: [] } });
    const code = `import { Gcp, planned } from ${JSON.stringify(resolve(import.meta.dir, 'gcp.ts'))};
const gcp = new Gcp('my-test-project', () => {}, 0);
console.log(JSON.stringify(await gcp.teardown('abc123', planned('my-test-project', 'abc123', ['a', 'b'], 'us-central1', 'us-central1-a'))));`;
    const p = Bun.spawn([process.execPath, '-e', code], { stdout: 'pipe', stderr: 'inherit',
      env: { ...process.env, PATH: `${join(home, 'bin')}${delimiter}${process.env.PATH}`, FAKE_GCLOUD: file } });
    const left = JSON.parse(await new Response(p.stdout).text()) as string[];
    // What carries this run's label but was never recorded is reported, not deleted.
    expect(left.sort()).toEqual(['instance app-prod', 'instance two-live-abc123-b', 'instance two-live-abc123-z']);
    expect(names()).toEqual(['app-prod', 'two-live-abc123-b', 'two-live-abc123-z', 'two-live-ffffff-a']);
    for (const call of changes()) expect(call).toContain('abc123');
    expect(changes().filter(c => /two-live-abc123-[bz] /.test(c) && c.startsWith('compute instances'))).toEqual([]);
  }, 60_000);

  test('a list that fails does not stop the deletes, and fails the run', async () => {
    // Preflight lists too, so these fail only once something exists.
    await set({ failAfterCreate: true, fail: ['snapshots list', 'networks list'] });
    const result = await run(smoke);
    expect(result.code).toBe(1);
    expect(names()).toEqual(['default']);
    expect(evidence().leftover.found.sort()).toEqual(['network: could not be listed', 'snapshot: could not be listed']);
  }, 60_000);

  test('every image is looked up before anything is made', async () => {
    const gcp = new Gcp('my-test-project', () => {});
    const before = { path: process.env.PATH, file: process.env.FAKE_GCLOUD };
    process.env.PATH = `${join(home, 'bin')}${delimiter}${before.path}`; process.env.FAKE_GCLOUD = file;
    try { expect(await gcp.missingImages(Object.keys(images) as Image[])).toEqual([]); }
    finally { process.env.PATH = before.path; if (before.file === undefined) delete process.env.FAKE_GCLOUD; }
    await set({ fail: ['describe-from-family debian-13'] });
    const refused = await run(smoke);
    expect(refused.code).toBe(2);
    expect(refused.out).toContain('No such VM image:\n  debian-13');
    await set({ fail: ['machine-types describe'] });
    const size = await run(smoke);
    expect([size.code, size.out.includes('is not offered in us-central1-a')]).toEqual([2, true]);
    expect(changes()).toEqual([]);
  }, 30_000);

  test('a run never takes an id that a resource already carries', () => {
    const ids = ['aaaaaa', 'bbbbbb', 'cccccc'];
    expect(newRun(['bbbbbb', 'aaaaaa'], () => ids.shift()!)).toBe('cccccc');
  });

  test('a change to what is not ours fails only when this account made it', async () => {
    const foreign = { resources: { instances: [production], disks: [] } };
    await set({ stopForeignOnCreate: true, ...foreign });
    const own = await run(shared);
    expect({ code: own.code, out: own.code ? own.out : '' }).toEqual({ code: 0, out: '' });
    expect(own.out).toContain('Changed on their own');
    expect(evidence().foreign).toMatchObject({ causedByThisRun: [],
      changed: [{ key: 'instance asia-southeast1-a/app-prod', before: 'RUNNING', after: 'TERMINATED' }] });

    await set({ stopForeignOnCreate: true, ...foreign, operations: [
      { user: 'me@example.test', insertTime: new Date(Date.now() + 60_000).toISOString(), targetLink: 'https://compute/zones/asia-southeast1-a/instances/app-prod' }] });
    const caused = await run(shared);
    expect(caused.code).toBe(1);
    expect(caused.out).toContain("this run's account changed what it did not make");
    expect(evidence().result).toBe('failed');
  }, 90_000);

  test('Ctrl-C during a create waits for it, then deletes everything', async () => {
    await set({ createSeconds: 2 });
    const child = start(smoke);
    while (!cloud().calls.some(c => c.startsWith('compute instances create '))) await Bun.sleep(50);
    process.kill(-child.pid, 'SIGINT');
    const result = await child.done;
    expect({ code: result.code, out: result.code === 130 ? '' : result.out }).toEqual({ code: 130, out: '' });
    expect(names()).toEqual(['default']);
    expect(cloud().calls.filter(c => c.startsWith('compute instances delete ')).length).toBe(2);
  }, 60_000);
});
