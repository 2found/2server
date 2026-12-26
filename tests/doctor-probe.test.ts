import { afterEach, expect, test } from 'bun:test';
import { chmod, utimes } from 'node:fs/promises';
import { configSchema } from '../src/modules/config/application/config';
import { linkDownAfterSeconds } from '../src/modules/cluster/application/nodes';
import { extensionDoctorChecks } from '../src/modules/extensions/application/contributions';
import { runtimeAlertRules, runtimeHealthFiles } from '../src/modules/extensions/infrastructure/templates/monitoring/runtime-health';
import { securityAlertRules } from '../src/modules/extensions/infrastructure/templates/monitoring/security-posture';
import { postgresAlertRules, postgresDoctorCheck } from '../src/modules/extensions/infrastructure/templates/postgres/health';
import { catalogDefinition } from '../src/modules/extensions/infrastructure/catalog';
import { type DoctorReport, reportSchema, withFindings } from '../src/modules/server/domain/doctor';
import { doctorScript, doctorSource, parseDoctor } from '../src/modules/server/infrastructure/doctor-probe';
import { parseAudit, securityAuditScript } from '../src/modules/server/infrastructure/hardening';
import { doctorVm, type DoctorVm, enddate, metrics, NOW, nodeKey, secret, snapshot, sshdAnswer } from './fixtures/doctor';

// A probe starts a few dozen stub processes; macOS runners need more than 5s.
const slow = 60000;
const day = 86400;
let vms: DoctorVm[] = [];
afterEach(async () => { for (const vm of vms.splice(0)) await vm.close(); });
async function machine() { const vm = await doctorVm(); vms.push(vm); return vm; }

const found = (report: DoctorReport) => report.findings.map(f => `${f.severity} ${f.id} ${f.subject}`);
const ids = (report: DoctorReport) => report.findings.map(f => f.id);
const unchecked = (report: DoctorReport) => report.unchecked.map(u => `${u.id}: ${u.reason}`);
const one = (report: DoctorReport, id: string) => {
  const matches = report.findings.filter(f => f.id === id);
  expect(matches.length, `${id} in ${JSON.stringify(found(report))}`).toBe(1);
  return matches[0]!;
};

test('a healthy server has no finding, nothing unchecked and names every check', async () => {
  const vm = await machine();
  const { report, stdout } = await vm.run();
  expect(unchecked(report)).toEqual([]);
  expect(found(report)).toEqual([]);
  expect(report).toMatchObject({ server: 'prod', healthy: true, checkedAt: '2026-12-26T00:00:00Z' });
  expect(report.checked).toEqual(['host-baseline', 'updates', 'reboot', 'os-support', 'disk', 'certificates', 'apps', 'workers', 'retention', 'lock', 'backup']);
  expect(parseDoctor(`some noise\n${stdout}`)).toEqual(report);
}, slow);

test('absent parts are not checks', async () => {
  const vm = await machine();
  await vm.setServer({ version: 1, name: 'prod', edge: { container: 'caddy', network: 'edge' }, extensions: { monitoring: false, webhooks: [], services: {} }, extensionApps: {} });
  await vm.remove('vm/srv/edge/current/sites/web.caddy');
  await vm.remove('vm/srv/extensions');
  const { report } = await vm.run();
  expect(unchecked(report)).toEqual([]);
  expect(report.checked).toEqual(['host-baseline', 'updates', 'reboot', 'os-support', 'disk', 'apps', 'retention', 'lock']);
}, slow);

test('the baseline names each failing check with a fix that would change it', async () => {
  const vm = await machine();
  await vm.write('state/sshd', sshdAnswer.replace('passwordauthentication no', 'passwordauthentication yes'));
  await vm.write('state/no-metadata-rule', '');
  await vm.write('state/ss', 'tcp LISTEN 0 4096 0.0.0.0:22 0.0.0.0:*\ntcp LISTEN 0 4096 0.0.0.0:5432 0.0.0.0:* users:(("postgres",pid=40,fd=5))\n');
  await vm.setContainers([...vm.containers, { name: 'agent', extra: { HostConfig: { Privileged: true, NetworkMode: 'edge' } } }]);
  const { report } = await vm.run();
  expect(found(report)).toEqual([
    'critical container-risk agent',
    'critical host-baseline metadata:isolation',
    'critical host-baseline ssh:PasswordAuthentication',
    'critical public-listener 5432/tcp (postgres)',
  ]);
  expect(report.findings.map(f => f.fix)).toEqual(['https://2found.dev/docs/2server/reliability/#host-security-audit', 'https://2found.dev/docs/2server/operator-guide/#host-security-baseline',
    '2srv server harden --apply', 'https://2found.dev/docs/2server/reliability/#host-security-audit']);
  expect(report.healthy).toBe(false);
  expect(unchecked(report)).toEqual([]);
}, slow);

test('the probe and server harden read one audit the same way', async () => {
  const vm = await machine();
  await vm.write('state/sshd', sshdAnswer.replace('maxauthtries 3', 'maxauthtries 6'));
  await vm.write('state/sysctl', 'kernel.kptr_restrict=0\n');
  await vm.write('state/no-metadata-rule', '');
  await vm.write('state/ss', 'tcp LISTEN 0 4096 0.0.0.0:6379 0.0.0.0:*\n');
  const child = Bun.spawn(['bash', '-se'], { env: { ...process.env, PATH: `${vm.bin}:${process.env.PATH}`, SECURITY_AUDIT_ROOT: `${vm.root}/fs` },
    stdin: new Blob([securityAuditScript()]), stdout: 'pipe', stderr: 'pipe' });
  const text = await new Response(child.stdout).text();
  const expected = parseAudit(text);
  await vm.write('audit.txt', text);
  const { stdout } = await vm.python(`lines = parse_audit(open(${JSON.stringify(`${vm.base}/audit.txt`)}).read())
print(json.dumps({'failing': [k for k, passed in audit_checks(lines).items() if not passed], 'listeners': [l['port'] + '/' + l['proto'] + ' (' + l['process'] + ')' for n, l, v in lines if n == 'two_security_public_listener']}))`);
  expect(expected.failing.length).toBeGreaterThan(2);
  expect(expected.publicListeners.length).toBe(1);
  expect(JSON.parse(stdout)).toEqual({ failing: expected.failing, listeners: expected.publicListeners });
}, slow);

test('pending updates, a stalled updater and a pending reboot', async () => {
  const vm = await machine();
  await vm.write('state/stamp', `${NOW - 259200}\n`);
  expect(found((await vm.run()).report)).toEqual([]);

  await vm.write('state/stamp', `${NOW - 259201}\n`);
  await vm.write('state/apt', 'Inst libssl3 [1] (2 Debian-Security:13/stable-security [amd64])\nInst containerd.io [1] (2 Docker CE:trixie [amd64])\n');
  await vm.write('vm/fs/boot/vmlinuz-6.1.0-31-cloud-amd64', '');
  const { report } = await vm.run();
  expect(found(report)).toEqual(['warning reboot-required host', 'warning updates-container-runtime docker',
    'warning updates-security os', 'warning updates-stalled unattended-upgrades']);
  expect(one(report, 'updates-security').summary).toBe('1 OS security update(s) pending');
  // On hold it is still an update nobody installs, and doctor must say so.
  await vm.write('state/held', 'containerd.io\nlibssl\n');
  const held = (await vm.run()).report;
  expect(one(held, 'updates-container-runtime').summary).toBe('1 container runtime update(s) pending (1 on hold, never installed by itself)');
  expect(one(held, 'updates-security').summary).toBe('1 OS security update(s) pending');
  expect(securityAlertRules).toContain('two_security_unattended_upgrades_last_run_timestamp_seconds > 259200');
}, slow);

test('a missing updater stamp is a note while unattended upgrades are configured, else unchecked', async () => {
  const vm = await machine();
  await vm.write('state/fail-stat', '');
  await utimes(`${vm.srv}/edge/owner`, NOW, NOW);
  const fresh = (await vm.run()).report;
  expect(found(fresh)).toEqual(['info updates-stalled unattended-upgrades']);
  expect(fresh.findings[0]!.summary).toBe('automatic security updates have not run yet');
  expect(fresh).toMatchObject({ healthy: true, unchecked: [] });
  expect(fresh.checked).toContain('updates');
  // Managed for longer than the rule allows and still no run: the updater does not work.
  await utimes(`${vm.srv}/edge/owner`, NOW - 259201, NOW - 259201);
  expect(found((await vm.run()).report)).toEqual(['warning updates-stalled unattended-upgrades']);
  await utimes(`${vm.srv}/edge/owner`, NOW, NOW);

  await vm.write('state/fail-apt-config', '');
  const off = (await vm.run()).report;
  expect(unchecked(off)).toEqual(['updates: no unattended-upgrades run is recorded yet']);
  expect(found(off)).toEqual(['critical host-baseline apt:unattended_upgrades']);
}, slow);

test('what the audit cannot look at is unchecked, and the other checks still report', async () => {
  const vm = await machine();
  await vm.write('vm/mounts', '/dev/sda1 / ext4 rw 0 0\n');
  vm.statvfs['/'] = [1000, 40, 1000, 900];
  for (const name of ['sshd', 'apt-get', 'stat', 'ss', 'sysctl']) await vm.write(`state/fail-${name}`, '');
  const { report } = await vm.run();
  expect(unchecked(report)).toEqual([
    'host-baseline: the effective SSH configuration could not be read (sshd -T)',
    'host-baseline: kernel settings could not be read (sysctl)',
    'host-baseline: listening ports could not be listed (ss)',
    'updates: pending updates could not be listed (apt-get)',
  ]);
  expect(report.healthy).toBe(false);
  expect(report.checked).toEqual(['reboot', 'os-support', 'disk', 'certificates', 'apps', 'workers', 'retention', 'lock', 'backup']);
  expect(found(report)).toEqual(['critical disk-space /', 'info updates-stalled unattended-upgrades']);
}, slow);

test('without docker, wg, openssl or metrics each check says so and none looks healthy', async () => {
  const vm = await machine();
  for (const name of ['docker', 'wg', 'openssl']) await vm.write(`state/fail-${name}`, '');
  await vm.remove('vm/srv/metrics/db.prom');
  const { report } = await vm.run();
  expect(unchecked(report)).toEqual([
    'host-baseline: containers could not be inspected (docker)',
    'certificates: could not read the certificate of web',
    'apps: docker failed',
    'workers: wg failed',
    'backup: no backup metrics for db',
  ]);
  expect(report).toMatchObject({ healthy: false, findings: [] });
  expect(report.checked).toEqual(['updates', 'reboot', 'os-support', 'disk', 'retention', 'lock']);
}, slow);

test('a container that cannot be inspected is unchecked, not reported as down', async () => {
  const vm = await machine();
  await vm.write('state/containers.json', JSON.stringify([{ Id: 'caddy' }, ...vm.containers.slice(1).map(c => ({ Id: c.name }))]));
  await vm.write('bin/docker', `#!/bin/bash\ncase "$1" in ps) jq -r '.[].Id' ${vm.state}/containers.json;; *) exit 1;; esac\n`);
  await chmod(`${vm.bin}/docker`, 0o755);
  const { report } = await vm.run();
  expect(ids(report)).toEqual([]);
  expect(unchecked(report)).toContain('apps: could not inspect two-prod-web-blue');
  expect(report.checked).not.toContain('apps');
}, slow);

test('an audit that does not run leaves baseline, updates and reboot unchecked', async () => {
  const vm = await machine();
  await vm.write('bin/bash', '#!/bin/sh\nexit 1\n');
  await chmod(`${vm.bin}/bash`, 0o755);
  const { report } = await vm.run();
  expect(report.unchecked.map(u => u.id)).toEqual(expect.arrayContaining(['host-baseline', 'updates', 'reboot']));
  for (const id of ['host-baseline', 'updates', 'reboot']) expect(report.checked).not.toContain(id);
}, slow);

test('OS support: info before standard support ends, warning before free updates end, critical after', async () => {
  const vm = await machine();
  const at = async (release: string, date: string) => {
    const [name, version] = release.split(' ');
    await vm.write('vm/os-release', `ID=${name}\nVERSION_ID="${version}"\n`);
    const { report } = await vm.run({ only: ['os-support'], now: Date.parse(`${date}T12:00:00Z`) / 1000 });
    return report.findings.map(f => [f.severity, f.summary] as const);
  };
  const severity = async (release: string, date: string): Promise<string> => (await at(release, date))[0]?.[0] ?? 'none';
  // Debian 13: standard 2028-08-09, free 2030-06-30; 180 days before them 2028-02-11 and 2030-01-01.
  expect(await severity('debian 13', '2028-02-10')).toBe('none');
  expect(await severity('debian 13', '2028-02-11')).toBe('info');
  expect(await severity('debian 13', '2029-12-31')).toBe('info');
  expect(await severity('debian 13', '2030-01-01')).toBe('warning');
  expect(await severity('debian 13', '2030-06-30')).toBe('warning');
  expect(await severity('debian 13', '2030-07-01')).toBe('critical');
  expect(await at('debian 12', '2026-12-26')).toEqual([['info', 'standard support for debian 12 ended on 2026-07-11; free updates continue until 2028-06-30']]);
  expect(await severity('ubuntu 22.04', '2026-12-26')).toBe('warning');
  expect(await severity('ubuntu 24.04', '2026-12-26')).toBe('none');

  await vm.write('vm/os-release', 'ID=debian\nVERSION_ID="11"\n');
  const { report } = await vm.run();
  expect(unchecked(report)).toEqual(['os-support: this OS release is not in the support table']);
  expect(report.healthy).toBe(false);
}, slow);

test('disk space and inodes at their thresholds', async () => {
  const vm = await machine();
  vm.statvfs['/'] = [1000, 100, 1000, 100];
  vm.statvfs['/mnt/data disk'] = [1000, 50, 0, 0];
  expect(found((await vm.run({ only: ['disk'] })).report)).toEqual(['warning disk-space /mnt/data disk']);

  vm.statvfs['/'] = [1000, 99, 1000, 99];
  vm.statvfs['/mnt/data disk'] = [1000, 49, 1000, 900];
  const { report } = await vm.run({ only: ['disk'] });
  // One finding per device: /var/lib/docker is the same one, and read-only media are skipped.
  expect(found(report)).toEqual(['critical disk-space /mnt/data disk', 'warning disk-inodes /', 'warning disk-space /']);
  expect(one(report, 'disk-inodes')).toMatchObject({ summary: 'only 9% of the inodes of / are free', fix: 'https://2found.dev/docs/2server/doctor/#disk-inodes' });
  const rules = JSON.stringify(catalogDefinition('monitoring').settings.alerts);
  expect(rules).toContain('node_filesystem_avail_bytes{fstype!~\\"tmpfs|overlay\\"} / node_filesystem_size_bytes < 0.1');
  expect(runtimeAlertRules).toContain('node_filesystem_files_free{fstype!~"tmpfs|overlay"} / node_filesystem_files < 0.1');

  delete vm.statvfs['/'];
  const gone = (await vm.run({ only: ['disk'] })).report;
  expect(unchecked(gone)).toEqual(['disk: could not read the free space of /']);
  expect(found(gone)).toEqual(['critical disk-space /mnt/data disk']);
}, slow);

test('certificates of published domains warn under 30 days and are critical under 7', async () => {
  const vm = await machine();
  const at = async (end: number) => { await vm.write('state/cert-web', enddate(end)); return found((await vm.run({ only: ['certificates'] })).report); };
  expect(await at(NOW + 30 * day)).toEqual([]);
  expect(await at(NOW + 30 * day - 1)).toEqual(['warning certificate-expiry web']);
  expect(await at(NOW + 7 * day)).toEqual(['warning certificate-expiry web']);
  expect(await at(NOW + 7 * day - 1)).toEqual(['critical certificate-expiry web']);
  expect(await at(NOW - 1)).toEqual(['critical certificate-expiry web']);
  // What an archive made on macOS leaves beside a site is not a site.
  await vm.write('vm/srv/edge/current/sites/._web.caddy', 'x');
  expect((await vm.run({ only: ['certificates'] })).report.unchecked).toEqual([]);
  await vm.remove('vm/srv/edge/current');
  expect(unchecked((await vm.run({ only: ['certificates'] })).report)).toEqual(['certificates: the published sites could not be listed']);
}, slow);

test('an App container that is missing, stopped, unhealthy, foreign or stuck starting is down', async () => {
  const vm = await machine();
  const web = (change: object | null) => vm.setContainers(vm.containers.flatMap(c => c.name !== 'two-prod-web-blue' ? [c] : change ? [{ ...c, ...change }] : []));
  const summary = async (change: object | null) => {
    await web(change);
    const { report } = await vm.run({ only: ['apps'] });
    return report.findings.map(f => `${f.id}: ${f.summary}`);
  };
  expect(await summary(null)).toEqual(['app-down: two-prod-web-blue is missing']);
  expect(await summary({ running: false })).toEqual(['app-down: two-prod-web-blue is not running']);
  expect(await summary({ status: 'restarting' })).toEqual(['app-down: two-prod-web-blue is not running']);
  expect(await summary({ health: 'unhealthy' })).toEqual(['app-down: two-prod-web-blue is unhealthy']);
  expect(await summary({ owner: 'other' })).toEqual(['app-down: two-prod-web-blue is not a container of this server']);
  const started = (ago: number) => ({ health: 'starting', startedAt: new Date((NOW - ago) * 1000).toISOString().replace('.000Z', '.123456789Z') });
  expect(await summary(started(120))).toEqual([]);
  expect(await summary(started(121))).toEqual(['app-down: two-prod-web-blue has been starting for more than 2 minutes']);
  const restarted = (times: number, ago: number, health?: string) => ({ ...started(ago), health, extra: { RestartCount: times } });
  for (const health of ['starting', 'healthy', undefined])
    expect(await summary(restarted(4, 20, health))).toEqual(['app-down: two-prod-web-blue keeps restarting (4 times so far)']);
  expect(await summary(restarted(3, 20))).toEqual([]);
  expect(await summary(restarted(500, 601))).toEqual([]);
  await web(null);
  const down = one((await vm.run({ only: ['apps'] })).report, 'app-down');
  expect(down).toMatchObject({ severity: 'critical', subject: 'web (two-prod-web-blue)', fix: '2srv app web logs' });
}, slow);

test('a service that does not answer its health path is not ready; a bundle that is missing is down', async () => {
  const vm = await machine();
  await vm.write('vm/srv/apps/web/blue.json', { name: 'web', kind: 'service', port: vm.port, healthPath: '/broken', replicas: 1 });
  await vm.remove('vm/srv/extensions/db/current');
  const { report } = await vm.run({ only: ['apps'] });
  expect(found(report)).toContain('critical app-not-ready web (two-prod-web-blue)');
  expect(one(report, 'app-down')).toMatchObject({ subject: 'db', summary: 'db is configured but has no installed bundle' });

  // Retired instances and scaled-to-zero Apps are not expected to run.
  await vm.write('vm/srv/extensions/db/retired', '');
  await vm.write('vm/srv/apps/web/blue.json', { name: 'web', kind: 'service', port: vm.port, replicas: 0 });
  await vm.setContainers(vm.containers.filter(c => !['two-prod-web-blue', 'two-prod-db'].includes(c.name)));
  expect(found((await vm.run({ only: ['apps'] })).report)).toEqual([]);
}, slow);

test('an isolated App is asked on its own network, and a missing link names the command', async () => {
  const vm = await machine();
  const own = { NetworkSettings: { Networks: { 'two-prod-web-net': { IPAddress: '127.0.0.1' } }, Ports: {} } };
  await vm.setContainers(vm.containers.map(c => c.name === 'two-prod-web-blue' ? { ...c, extra: own } : c));
  const links = (containers: string[]) => vm.write('vm/srv/security/networks.json', { 'two-prod-web-net': { app: 'web', containers } });
  await links(['two-prod-web-blue']);
  const healthy = (await vm.run({ only: ['apps', 'network-link'] })).report;
  expect([found(healthy), healthy.checked]).toEqual([[], ['apps', 'network-link']]);
  await links(['two-prod-db', 'gone']);
  const { report } = await vm.run({ only: ['network-link'] });
  expect(report.findings.map(f => [f.severity, f.subject, f.summary, f.fix])).toEqual([
    ['critical', 'web (gone)', 'gone, which web connects to, does not exist', '2srv app web restart --apply'],
    ['critical', 'web (two-prod-db)', 'two-prod-db is not attached to the network of web', '2srv app web restart --apply'],
  ]);
}, slow);

test('a release that switches between the two reads is not reported', async () => {
  const vm = await machine();
  const without = vm.containers.filter(c => c.name !== 'two-prod-web-blue');
  // The state after the switch, kept beside the stub until the first read is over.
  await vm.setContainers([...without, { name: 'two-prod-web-green' }]);
  await vm.write('next.json', await Bun.file(`${vm.state}/containers.json`).text());
  await vm.write('vm/srv/apps/web/green.json', await Bun.file(`${vm.srv}/apps/web/blue.json`).json());
  await vm.setContainers(without);
  await vm.write('state/after-inspect', `echo green > ${vm.srv}/apps/web/current\ncp ${vm.base}/next.json ${vm.state}/containers.json\n`);
  const { report } = await vm.run({ only: ['apps'] });
  expect(await Bun.file(`${vm.state}/after-inspect.done`).exists()).toBe(true);
  expect(found(report)).toEqual([]);
}, slow);

test('replicas on a worker are asked over the link; a worker App there is only noted', async () => {
  const vm = await machine();
  await vm.write('vm/srv/apps/web/blue.nodes.json', { w1: [vm.port], removed: [1] });
  expect(found((await vm.run({ only: ['apps'] })).report)).toEqual([]);

  await vm.write('vm/srv/apps/web/blue.nodes.json', { w1: [vm.port, 1] });
  const silent = (await vm.run({ only: ['apps'] })).report;
  expect(found(silent)).toEqual(['critical app-not-ready web (two-prod-web-blue-2 on w1)']);
  expect(silent.findings[0]!.summary).toBe('two-prod-web-blue-2 on w1 does not answer /healthz with 2xx');

  await vm.write('vm/srv/apps/web/blue.json', { name: 'web', kind: 'worker', replicas: 1 });
  const worker = (await vm.run({ only: ['apps'] })).report;
  expect(found(worker)).toEqual(['info worker-app-unverified web on w1']);
  expect(worker.findings[0]!.fix).toBe('2srv node status w1');
  expect(worker).toMatchObject({ healthy: true, unchecked: [] });
}, slow);

test('a worker without a handshake for longer than node status allows is silent', async () => {
  const vm = await machine();
  const at = async (line: string) => { await vm.write('state/wg', line); return found((await vm.run({ only: ['workers'] })).report); };
  expect(await at(`${nodeKey}\t${NOW - linkDownAfterSeconds}\n`)).toEqual([]);
  expect(await at(`${nodeKey}\t${NOW - linkDownAfterSeconds - 1}\n`)).toEqual(['critical node-silent w1']);
  expect(await at(`${nodeKey}\t0\n`)).toEqual(['critical node-silent w1']);
  expect(await at('')).toEqual(['critical node-silent w1']);
  expect(runtimeAlertRules).toContain(`two_node_handshake_age_seconds > ${linkDownAfterSeconds}`);
}, slow);

test('each PostgreSQL App: backup missing, old, failed or off; stale metrics are unchecked', async () => {
  const vm = await machine();
  const at = async (values: Parameters<typeof metrics>[1]) => {
    await vm.write('vm/srv/metrics/db.prom', metrics('db', values));
    return (await vm.run({ only: ['backup'] })).report;
  };
  expect(found(await at({ success: NOW - 93600 }))).toEqual([]);
  expect(found(await at({ success: NOW - 93601 }))).toEqual(['critical backup-old db']);
  expect(found(await at({ success: 0 }))).toEqual(['critical backup-missing db']);
  const failed = await at({ failed: 1 });
  expect(found(failed)).toEqual(['warning backup-failed db']);
  expect(failed.findings[0]!.fix).toBe('2srv app db backup --apply');
  expect((await at({ at: NOW - 180 })).unchecked).toEqual([]);
  expect(postgresAlertRules).toContain('time() - two_postgres_metrics_timestamp_seconds > 180');
  expect(unchecked(await at({ at: NOW - 181 }))).toEqual(['backup: the backup metrics for db are stale']);
  await vm.write('vm/srv/metrics/db.prom', 'two_postgres_up{app="db"} 1\n');
  expect(unchecked((await vm.run({ only: ['backup'] })).report)).toEqual(['backup: incomplete backup metrics for db']);

  await vm.setServer({ ...vm.server, extensionApps: { db: { template: 'postgres', spec: {} } } });
  const off = (await vm.run({ only: ['backup'] })).report;
  expect(found(off)).toEqual(['warning backup-off db']);
  expect(off).toMatchObject({ healthy: false, unchecked: [] });
  await vm.write('vm/srv/extensions/db/retired', '');
  expect(found((await vm.run({ only: ['backup'] })).report)).toEqual([]);
}, slow);

test('without server.json nothing that needs it looks healthy', async () => {
  const vm = await machine();
  await vm.remove('vm/srv/control/current/server.json');
  const { report } = await vm.run();
  expect(report.server).toBe('prod');
  expect(unchecked(report)).toEqual(['apps', 'workers', 'backup'].map(id => `${id}: control/current/server.json is missing or unreadable`));
  expect(report.healthy).toBe(false);
}, slow);

test('a check that throws is unchecked by class name and hides nothing', async () => {
  const vm = await machine();
  vm.statvfs['/'] = [1000, 40, 1000, 900];
  const broken = `
@check('broken')
def broken_check(ctx):
    ctx.finding('broken-first', 'info', 'x', 'found before it threw', 'docs/doctor.md')
    raise RuntimeError('${secret}')
`;
  const { report, stdout, stderr } = await vm.run({ checks: [broken, postgresDoctorCheck] });
  expect(unchecked(report)).toEqual(['broken: the check failed (RuntimeError)']);
  expect(found(report)).toEqual(['critical disk-space /', 'info broken-first x']);
  expect(report.checked).toContain('backup');
  expect(stdout + stderr).not.toContain(secret);
}, slow);

test('a firing alert marks the findings it repeats; the last checks see all earlier ones', async () => {
  const vm = await machine();
  await vm.write('vm/srv/metrics/db.prom', metrics('db', { success: 0 }));
  await vm.write('vm/srv/metrics/postgres.prom', metrics('', { success: 0 }));
  await vm.setContainers(vm.containers.filter(c => c.name !== 'two-prod-web-blue'));
  const alerts = `
@check('alerts', last=True)
def alerts_check(ctx):
    for labels, since in (
        ({'alertname': 'PostgreSQLBackupOverdue', 'app': 'db', 'collector': 'x'}, '2026-12-20T00:00:00Z'),
        ({'alertname': 'PostgreSQLBackupOverdue', 'app': 'db'}, '2026-12-19T00:00:00Z'),
        ({'alertname': 'ContainerUnavailable', 'container': 'two-prod-web-blue'}, '2026-12-25T00:00:00Z'),
        ({'alertname': 'PostgreSQLBackupOverdue', 'app': 'elsewhere'}, '2026-12-01T00:00:00Z'),
    ):
        if not ctx.firing(labels, since):
            ctx.finding('alert-firing', 'warning', labels['app'], 'unmatched', 'docs/reliability.md#monitoring-and-operational-checks')
`;
  const early = `
@check('early')
def early_check(ctx):
    ctx.finding('early', 'info', str(len(ctx.findings)), 'seen', 'docs/doctor.md')
`;
  // Registered first, run last.
  const { report } = await vm.run({ checks: [alerts, postgresDoctorCheck, early] });
  const since = Object.fromEntries(report.findings.map(f => [`${f.id} ${f.subject}`, f.firingSince]));
  expect(since['backup-missing db']).toBe('2026-12-19T00:00:00Z');
  expect(since['backup-missing postgres']).toBeUndefined();
  expect(since['app-down web (two-prod-web-blue)']).toBe('2026-12-25T00:00:00Z');
  expect(report.findings.filter(f => f.id === 'alert-firing').map(f => f.subject)).toEqual(['elsewhere']);
  expect(report.checked.at(-1)).toBe('alerts');
  expect(reportSchema.parse(report)).toEqual(report);
}, slow);

test('names and alert labels from the VM lose control characters', async () => {
  const vm = await machine();
  const hostile = `
@check('hostile')
def hostile_check(ctx):
    ctx.finding('alert-firing', 'warning', 'a\\x1b[2J\\nb', 'x' * 1000, 'docs/doctor.md')
`;
  const { report } = await vm.run({ checks: [hostile] });
  expect(report.findings[0]!.subject).toBe('a?[2J?b');
  expect(report.findings[0]!.summary.length).toBe(300);
}, slow);

test('the probe changes nothing and runs only commands that read', async () => {
  const vm = await machine();
  // Findings in every check, so the second reads and the GETs run too.
  await vm.setContainers(vm.containers.slice(0, 1));
  await vm.write('vm/srv/metrics/db.prom', metrics('db', { success: 0 }));
  await vm.write('vm/srv/apps/web/blue.nodes.json', { w1: [vm.port] });
  await vm.write('state/cert-web', enddate(NOW));
  const before = await snapshot(vm.root);
  const { calls, report } = await vm.run({ checks: extensionDoctorChecks() });
  expect(report.findings.length).toBeGreaterThan(3);
  expect(await snapshot(vm.root)).toBe(before);
  const reading = [
    /^timeout /, /^sshd -T$/, /^sysctl -n \S+$/, /^fail2ban-client status sshd$/, /^apt-config shell /,
    /^apt-get -s -o Debug::NoLocking=1 -o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache= (--ignore-hold )?dist-upgrade$/,
    /^dpkg --get-selections$/,
    /^stat -c %Y /, /^uname -r$/, /^ip -o -4 addr show$/, /^ss -Hlntup$/, /^systemctl is-active --quiet /,
    /^iptables -w 10 -C /, /^resolvectl status$/, /^wg show two0 (listen-port|latest-handshakes)$/,
    /^openssl x509 -noout -enddate -in \S+\/cert\.pem$/, /^docker (ps|inspect) /,
  ];
  expect(calls.filter(call => !reading.some(verb => verb.test(call)))).toEqual([]);
  expect(calls.some(call => call.startsWith('docker inspect --format'))).toBe(true);
}, slow);

test('no secret is read, printed or passed to a command, on success or failure', async () => {
  const vm = await machine();
  const clean = async () => {
    const { stdout, stderr, calls, opened } = await vm.run({ checks: extensionDoctorChecks() });
    expect(stdout + stderr + calls.join('\n')).not.toContain(secret);
    expect(opened.filter(path => /(\.env|snapshot\.json|key\.pem|alertmanager\.yml|-password)$/.test(path))).toEqual([]);
    expect(opened.some(path => path.endsWith('server.json'))).toBe(true);
    // Only the reused host audit inspects without --format; the probe's own never take .Config.
    const inspects = calls.filter(call => call.startsWith('docker inspect'));
    expect(inspects.filter(call => !call.startsWith('docker inspect --format')).length).toBeLessThanOrEqual(1);
    expect(inspects.filter(call => /Config\.Env|json \.Config\}/.test(call))).toEqual([]);
    expect(calls.join('\n')).not.toMatch(/key\.pem|\.env\b|snapshot\.json/);
  };
  await clean();
  await vm.setContainers(vm.containers.map(c => ({ ...c, running: false })));
  await vm.write('vm/srv/metrics/db.prom', `${secret}\n`);
  await vm.write('vm/srv/apps/web/blue.json', `{"env": "${secret}`);
  await vm.write('state/cert-web', `${secret}\n`);
  await clean();
}, slow);

test('the containers expected to run are those the runtime collector watches', async () => {
  const vm = await machine();
  await vm.setServer({
    ...vm.server,
    extensions: { monitoring: true, imageProxy: { sources: [] }, redis: false, postgres: { backup: {} }, webhooks: [], services: { search: {}, gone: {}, unbuilt: {} } },
    extensionApps: { db: { template: 'postgres', spec: {} }, unmade: { template: 'redis', spec: {} } },
  });
  const bundle = (...names: string[]) => ({ services: Object.fromEntries(names.map(name => [name, { container_name: name }])) });
  await vm.write('vm/srv/apps/web/blue.json', { name: 'web', kind: 'service', port: vm.port, replicas: 3 });
  await vm.write('vm/srv/apps/jobs/current', 'green');
  await vm.write('vm/srv/apps/jobs/green.json', { name: 'jobs', kind: 'worker', replicas: 1 });
  await vm.write('vm/srv/apps/old/current', 'blue');
  await vm.write('vm/srv/apps/old/blue.json', { name: 'old', replicas: 1, compose: { containers: { blue: 'legacy-blue', green: 'legacy-green' } }, port: 80 });
  await vm.write('vm/srv/apps/zero/current', 'blue');
  await vm.write('vm/srv/apps/zero/blue.json', { name: 'zero', replicas: 0, port: 80 });
  await vm.write('vm/srv/apps/retired-app/blue.json', { name: 'retired-app', replicas: 1, port: 80 });
  await vm.write('vm/srv/imgproxy/compose.json', bundle('two-prod-imgproxy'));
  await vm.write('vm/srv/extensions/search/current/compose.json', bundle('two-prod-search', 'two-prod-search-sidecar'));
  await vm.write('vm/srv/extensions/gone/current/compose.json', bundle('two-prod-gone'));
  await vm.write('vm/srv/extensions/gone/retired', '');
  await vm.write('vm/srv/extensions/orphan/current/extension.json', {});

  const c = configSchema.parse({ version: 1, name: 'prod', ssh: { kind: 'ssh', host: 'unused', user: 'operator' }, edge: { mode: 'managed' } });
  const collector = vm.relocate(runtimeHealthFiles(c)['runtime-metrics.sh']!);
  const child = Bun.spawn(['bash', '-se'], { env: { ...process.env, PATH: `${vm.bin}:${process.env.PATH}` }, stdin: new Blob([collector]), stdout: 'pipe', stderr: 'pipe' });
  const stderr = await new Response(child.stderr).text();
  expect(await child.exited, stderr).toBe(0);
  const text = await Bun.file(`${vm.srv}/metrics/runtime.prom`).text();
  const watched = [...text.matchAll(/^two_container_running\{container="([^"]+)"\}/gm)].map(m => m[1]!).sort();
  const unbuilt = [...text.matchAll(/^two_extension_config_healthy\{app="([^"]+)"\} 0/gm)].map(m => m[1]!).sort();

  const { stdout } = await vm.python('wanted, unbuilt = expected_containers(context(NOW))\nprint(json.dumps([sorted(wanted), sorted(unbuilt)]))');
  expect(watched).toContain('two-prod-imgproxy');
  expect(watched).toContain('legacy-blue');
  expect(watched.length).toBeGreaterThan(10);
  expect(unbuilt).toEqual(['unbuilt', 'unmade']);
  expect(JSON.parse(stdout)).toEqual([watched, unbuilt]);
  // `2srv app imageProxy` is refused: App names have no capitals.
  const { report } = await vm.run({ only: ['apps'] });
  expect(report.findings.find(f => f.subject.startsWith('imageProxy'))!.fix).toBe('2srv logs extension image-proxy');
}, slow);

test('the report sorts the same way on both sides and only no critical or warning is healthy', async () => {
  const vm = await machine();
  vm.statvfs['/'] = [1000, 40, 1000, 90];
  await vm.write('vm/os-release', 'ID=debian\nVERSION_ID="12"\n');
  const { report } = await vm.run();
  expect(found(report)).toEqual(['critical disk-space /', 'warning disk-inodes /', 'info os-support debian 12']);
  expect(withFindings({ ...report, findings: [] }, [...report.findings].reverse())).toEqual(report);
  const info = report.findings[2]!;
  const clean: DoctorReport = { ...report, findings: [], healthy: true };
  expect(withFindings(clean, [info]).healthy).toBe(true);
  expect(withFindings(clean, [{ ...info, id: 'app-file', severity: 'warning' }]).healthy).toBe(false);
  expect(withFindings({ ...clean, unchecked: [{ id: 'apps', reason: 'docker failed' }] }, []).healthy).toBe(false);
});

test('a report that cannot be read is an error that quotes none of it', () => {
  for (const raw of ['', `Traceback ${secret}`, `{"server":"${secret}"}`, JSON.stringify({ server: 'p', checkedAt: 'x', healthy: true, checked: [], findings: [], unchecked: [], extra: secret })]) {
    let message = '';
    try { parseDoctor(raw); } catch (error) { message = String(error) + JSON.stringify(error) + String((error as Error).cause ?? ''); }
    expect(message).toContain('no readable report');
    expect(message).not.toContain(secret);
  }
});

test('the script for remote() hands the rest of stdin to Python, whatever its size', async () => {
  const script = doctorScript(extensionDoctorChecks());
  expect(script.startsWith('python3 -I -B -\nimport json\n')).toBe(true);
  expect(script.endsWith('\nprint(json.dumps(probe()))\n')).toBe(true);
  // Far past what a heredoc keeps in memory, after a guard line, as remote() sends it.
  const grown = `true\npython3 -I -B -\n${'# room\n'.repeat(40_000)}print("end reached")\n`;
  const child = Bun.spawn(['bash', '-se'], { stdin: new Blob([grown]), stdout: 'pipe' });
  expect(await new Response(child.stdout).text()).toBe('end reached\n');
  expect(doctorSource([])).not.toContain("@check('backup')\ndef postgres_backup");
  expect(extensionDoctorChecks().join('\n')).toContain("@check('backup')");
});

// The fake root proves 2server's own paths; only a real Debian shows what apt,
// bash and Python write on the way.
const dockerTest = process.env.DOCKER_TESTS === '1' ? test : test.skip;
dockerTest('on Debian with Python 3.10 the script leaves the file system as it was', async () => {
  const name = `two-doctor-test-${process.pid}-${Date.now()}`;
  async function docker(args: string[], input = '') {
    const child = Bun.spawn(['docker', ...args], { stdin: new Blob([input]), stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (await child.exited) throw new Error(`docker ${args[0]} failed: ${stderr}`);
    return stdout;
  }
  const server = JSON.stringify({ version: 1, name: 'prod', extensions: {}, extensionApps: { db: { template: 'postgres', spec: { backup: {} } } } });
  await docker(['run', '-d', '--name', name, 'python:3.10-slim-bookworm', 'sleep', '600']);
  try {
    // The image's own hook would drop apt's cache again and hide a write.
    await docker(['exec', '-i', name, 'bash', '-es'], `rm /etc/apt/apt.conf.d/docker-clean
mkdir -p /opt/2server/control/current /opt/2server/edge/current/sites /opt/2server/apps /opt/2server/metrics
printf '%s' '${server}' > /opt/2server/control/current/server.json
: > /opt/2server/edge/current/sites/web.caddy
printf 'two_postgres_metrics_timestamp_seconds{app="db"} 1\\n' > /opt/2server/metrics/db.prom
`);
    const changes = async () => (await docker(['diff', name])).split('\n').filter(Boolean).sort();
    const before = await changes();
    const report = parseDoctor(await docker(['exec', '-i', name, 'bash', '-s'], doctorScript(extensionDoctorChecks())));
    expect(await changes()).toEqual(before);
    expect(report).toMatchObject({ server: 'prod', healthy: false });
    // apt answered, so the simulation ran; this container has no updater stamp.
    expect(report.unchecked.filter(u => u.id === 'updates').map(u => u.reason)).toEqual(['no unattended-upgrades run is recorded yet']);
    expect(report.checked).toEqual(expect.arrayContaining(['reboot', 'os-support', 'disk']));
    expect(unchecked(report)).toContain('certificates: could not read the certificate of web');
    expect(unchecked(report)).toContain('backup: incomplete backup metrics for db');
  } finally {
    await docker(['rm', '-f', name]);
  }
}, 600000);
