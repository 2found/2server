// Doctor on what a server keeps and holds: directories that are not cleaned up
// and a lock nobody gave back. ctime cannot be set, so the probe's clock is moved.
import { afterEach, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { extensionDoctorChecks } from '../src/modules/extensions/application/contributions';
import { doctorVm, type DoctorVm, secret, snapshot } from './fixtures/doctor';

let vms: DoctorVm[] = [];
afterEach(async () => { for (const vm of vms.splice(0)) await vm.close(); });
async function machine() { const vm = await doctorVm(); vms.push(vm); return vm; }

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const later = () => Math.floor(Date.now() / 1000) + 7200;
// Every template's part: monitoring says where its releases are.
const checks = extensionDoctorChecks();
const only = ['retention', 'lock'];
async function releases(vm: DoctorVm, path: string, count: number, from = 0) {
  for (let n = from; n < from + count; n++) await mkdir(join(vm.srv, path, id(n)), { recursive: true });
}

test('directories far above what a cleanup keeps are named; fresh and foreign ones are not counted', async () => {
  const vm = await machine();
  await releases(vm, 'control/revisions', 60);
  await releases(vm, 'apps/web/releases', 15);
  await releases(vm, 'edge/releases', 15);
  expect((await vm.run({ now: later(), only, checks })).report).toMatchObject({ findings: [], checked: ['retention', 'lock'] });

  await releases(vm, 'control/revisions', 141, 60);
  await releases(vm, 'apps/web/releases', 1, 15);
  await mkdir(join(vm.srv, 'edge/releases/.merge.Ab3xQ9'));
  await releases(vm, 'extensions/db/releases', 16);
  // A template with releases of its own has no extension.json: not this cleanup's.
  await releases(vm, 'extensions/soot/releases', 40);
  await releases(vm, 'monitoring/releases', 16);
  const { report } = await vm.run({ now: later(), only, checks });
  expect(report.findings.map(f => `${f.severity} ${f.subject}: ${f.summary.replace(vm.srv, '')}`)).toEqual([
    'warning control: /control/revisions holds 201 old entries; a cleanup keeps about 20',
    'info db: /extensions/db/releases holds 16 old entries; a cleanup keeps about 5',
    'info edge: /edge/releases holds 16 old entries; a cleanup keeps about 5',
    'info monitoring: /monitoring/releases holds 16 old entries; a cleanup keeps about 5',
    'info web: /apps/web/releases holds 16 old entries; a cleanup keeps about 5',
  ]);
  expect(report.findings[0]!.fix).toBe('https://2found.dev/docs/2server/doctor/#retention');
  // Young ones are not counted: a busy hour is not a fault.
  expect((await vm.run({ now: Math.floor(Date.now() / 1000), only, checks })).report.findings).toEqual([]);
  // While a move is open nothing is removed, so there is nothing to report.
  await writeFile(join(vm.srv, 'control/move.json'), '{"id":"x"}');
  expect((await vm.run({ now: later(), only, checks })).report).toMatchObject({ findings: [], checked: ['lock'] });
}, 60000);

test('a named monitoring App is counted in its own directory', async () => {
  const vm = await machine();
  await vm.setServer({ ...vm.server, extensions: { webhooks: [], services: {} }, extensionApps: { metrics: { template: 'monitoring', spec: {} } } });
  await releases(vm, 'extensions/metrics/releases', 16);
  const { report } = await vm.run({ now: later(), only, checks });
  expect(report.findings.map(f => f.subject)).toEqual(['metrics']);
}, 60000);

async function lock(vm: DoctorVm, path: string, metadata: object, resources?: string[]) {
  await mkdir(join(vm.srv, path), { recursive: true });
  await writeFile(join(vm.srv, path, 'token'), secret);
  await writeFile(join(vm.srv, path, 'metadata.json'), JSON.stringify(metadata));
  if (resources) await writeFile(join(vm.srv, path, 'resources.json'), JSON.stringify(resources));
}
const at = (seconds: number) => new Date(seconds * 1000).toISOString();

test('a lock older than an hour is named with its owner and the command to inspect it', async () => {
  const vm = await machine();
  const now = Math.floor(Date.now() / 1000);
  await mkdir(join(vm.srv, 'control/lock'), { recursive: true });
  await writeFile(join(vm.srv, 'control/lock/scoped'), 'true');
  await lock(vm, 'control/lock/old', { operation: 'deploy', operator: 'lan', host: 'laptop', createdAt: at(now - 3601) }, ['app:web']);
  await lock(vm, 'control/lock/new', { operation: 'deploy', operator: 'lan', host: 'laptop', createdAt: at(now - 3500) }, ['app:api']);
  const before = await snapshot(vm.srv);
  const { report, opened, stdout } = await vm.run({ now, only, checks });
  expect(report.findings).toEqual([{ id: 'lock-held', severity: 'warning', subject: 'app:web',
    summary: `locked since ${at(now - 3601).replace(/\.\d+Z$/, 'Z')} by lan@laptop (deploy); other changes to it are refused`,
    fix: '2srv server lock' }]);
  expect(report.healthy).toBe(false);
  expect(stdout).not.toContain(secret);
  expect(opened.filter(path => path.endsWith('/token'))).toEqual([]);
  expect(await snapshot(vm.srv)).toBe(before);
}, 60000);

test('a whole-server lock, one without records, and the lock of an open move', async () => {
  const vm = await machine();
  await mkdir(join(vm.srv, 'control/lock'), { recursive: true });
  const bare = await vm.run({ now: later(), only, checks });
  expect(bare.report.findings.map(f => [f.subject, f.fix])).toEqual([['server', '2srv server lock']]);
  expect(bare.report.findings[0]!.summary).toContain('by ?@? (an unknown command)');

  await lock(vm, 'control/lock', { operation: 'server move', operator: 'lan', host: 'laptop' });
  await symlink('nowhere', join(vm.srv, 'control/unrelated'));
  await writeFile(join(vm.srv, 'control/move.json'), '{"id":"x"}');
  expect((await vm.run({ now: later(), only, checks })).report.findings.map(f => f.fix)).toEqual(['2srv server move status']);
}, 60000);
