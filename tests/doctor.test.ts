// `2srv doctor` through the real entry point. ssh is a stub that answers from
// `answer.sh` when there is one, and else runs the script against a fake root.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { controlOperations } from '../src/modules/control/application/operations';
import { doctorCommand, doctorOperations, reportLines } from '../src/modules/server/cli/doctor';
import type { DoctorReport } from '../src/modules/server/domain/doctor';
import { setJson } from '../src/shared/cli/output';
import { doctorVm, secret, snapshot } from './fixtures/doctor';

const cli = new URL('../src/cli.ts', import.meta.url).pathname;
const conn = ['--ssh', 'operator@vm.example'];
let dir: string;
// Each case starts the CLI a few times; a loaded runner needs far more than 5s.
const slow = 90000;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'two-doctor-cli-'));
  await mkdir(join(dir, 'bin'));
  await mkdir(join(dir, 'vm'));
  const vm = join(dir, 'vm');
  await Bun.write(join(dir, 'bin/ssh'), `#!/bin/bash
cat > ${dir}/script
echo call >> ${dir}/ssh.log
[ -f ${dir}/answer.sh ] && . ${dir}/answer.sh
sed -e 's#/opt/2server#${vm}#g' -e 's#/etc/os-release#${vm}/../os-release#g' -e 's#/proc/mounts#${vm}/../mounts#g' \\
  -e 's#test "$(id -u)" = 0#true#' ${dir}/script | bash -se
`);
  await chmod(join(dir, 'bin/ssh'), 0o755);
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

// What the fake VM does instead of running the script.
const answer = (shell: string) => Bun.write(join(dir, 'answer.sh'), `${shell}\n`);
const reply = async (report: DoctorReport) => {
  await Bun.write(join(dir, 'report.json'), JSON.stringify(report));
  await answer(`cat ${dir}/report.json; exit 0`);
};
const calls = async () => (await Bun.file(join(dir, 'ssh.log')).text().catch(() => '')).split('\n').filter(Boolean).length;

const healthy: DoctorReport = { server: 'prod', checkedAt: '2026-12-26T00:00:00Z', healthy: true,
  checked: ['host-baseline', 'updates', 'reboot'], findings: [], unchecked: [] };
const broken: DoctorReport = { ...healthy, healthy: false,
  findings: [
    { id: 'app-down', severity: 'critical', subject: 'web (two-prod-web-blue)', summary: 'two-prod-web-blue is not running', fix: '2srv app web logs',
      firingSince: '2026-12-18T23:00:00.123456789Z' },
    { id: 'reboot-required', severity: 'warning', subject: 'host', summary: 'a reboot is required', fix: 'docs/doctor.md#reboot-required' },
    { id: 'os-support', severity: 'info', subject: 'debian 12', summary: 'standard support ended', fix: 'docs/move-master.md' },
  ],
  unchecked: [{ id: 'certificates', reason: 'could not read the certificate of web' }] };

async function run(args: string[], options: { path?: string; env?: Record<string, string>; entry?: string } = {}) {
  const child = Bun.spawn([process.execPath, '--no-env-file', options.entry ?? cli, ...args], {
    cwd: dir, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, HOME: dir, PATH: `${join(dir, 'bin')}:${options.path ? `${options.path}:` : ''}${process.env.PATH}`, ...options.env },
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
}
async function json(args: string[], options: Parameters<typeof run>[1] = {}) {
  const result = await run([...args, '--json'], options);
  expect(result.out.trim().split('\n'), result.out + result.err).toHaveLength(1);
  return { ...result, body: JSON.parse(result.out) };
}

test('findings are an answer, not a failure: exit 0 with ok and healthy false', async () => {
  await reply(broken);
  const { code, body, err } = await json(['doctor', ...conn]);
  expect(code).toBe(0);
  expect(err).toBe('');
  expect(body).toEqual({ schema: '2server.cli/v1', ok: true, command: 'doctor', server: 'prod', data: broken, warnings: [] });
  const text = await run(['doctor', ...conn]);
  expect([text.code, text.err]).toEqual([0, '']);
  expect(text.out.trimEnd().split('\n')).toEqual([
    'critical web (two-prod-web-blue): two-prod-web-blue is not running (alert firing for at least 7 days)',
    '         fix: 2srv app web logs',
    'warning  host: a reboot is required',
    '         fix: docs/doctor.md#reboot-required',
    'info     debian 12: standard support ended',
    '         fix: docs/move-master.md',
    'Not checked:',
    '  certificates: could not read the certificate of web',
    'prod needs attention: 1 critical, 1 warning, 1 info, 1 not checked.',
  ]);
}, slow);

test('a healthy server says so in one line', async () => {
  await reply(healthy);
  const { code, out, err } = await run([...conn, 'doctor']);
  expect([code, out, err]).toEqual([0, 'prod is healthy: 3 checks, nothing to fix.\n', '']);
  expect(await calls()).toBe(1);
  expect(reportLines({ ...healthy, checked: ['disk'], findings: [broken.findings[2]!] }).at(-1)).toBe('prod is healthy: 1 check, 1 info.');
}, slow);

test('a firing alert says for how long', () => {
  const line = (firingSince: string) => reportLines({ ...broken, findings: [{ ...broken.findings[0]!, firingSince }] })[0]!.split('not running ')[1];
  expect(line('2026-12-25T00:00:00Z')).toBe('(alert firing for at least 1 day)');
  expect(line('2026-12-25T00:00:01Z')).toBe('(alert firing for at least 23 hours)');
  expect(line('2026-12-25T23:59:00Z')).toBe('(alert firing for at least 1 minute)');
  expect(line('2026-12-26T00:00:00Z')).toBe('(alert firing)');
  expect(line('not a time')).toBe('(alert firing)');
});

test('--apply, unknown options and arguments are refused with exit 2 before any connection', async () => {
  await reply(healthy);
  for (const [args, message] of [
    [['--apply'], 'doctor changes nothing and has no --apply'], [['--fix'], 'unknown option --fix'], [['now'], 'unexpected argument'],
    [['-f'], '-f needs a value'], [['--ssh', 'a@b'], '--ssh is given twice'],
  ] as const) {
    const { code, body } = await json(['doctor', ...conn, ...args]);
    expect([code, body.ok, body.command, body.error.code, body.error.message]).toEqual([2, false, 'doctor', 'E_USAGE', message]);
  }
  expect((await run(['doctor', '--apply'])).code).toBe(2);
  expect(await calls()).toBe(0);
}, slow);

test('a broken or missing App file is refused with exit 2 before any connection', async () => {
  await Bun.write(join(dir, 'broken.yaml'), 'apiVersion: 2server.app/v1\nkind: App\nmetadata:\n  name: api\nspec:\n  port: eighty\n');
  await Bun.write(join(dir, 'torn.yaml'), `spec: [${secret}\n`);
  for (const file of ['broken.yaml', 'torn.yaml', 'nowhere.yaml']) {
    const { code, body, out, err } = await json(['doctor', '-f', file, ...conn]);
    expect([code, body.error.code]).toEqual([2, 'E_INVALID_FILE']);
    expect(out + err).not.toContain(secret);
  }
  expect(await calls()).toBe(0);
}, slow);

test('no connection exits 4, with a file too; an unreachable VM exits 4', async () => {
  await Bun.write(join(dir, 'api.yaml'), `apiVersion: 2server.app/v1\nkind: App\nmetadata:\n  name: api\nspec:\n  image: registry.example.com/api@sha256:${'a'.repeat(64)}\n  port: 8080\n  memoryMb: 128\n  cpus: 0.25\n`);
  for (const args of [['doctor'], ['doctor', '-f', 'api.yaml']]) {
    const { code, body } = await json(args);
    expect([code, body.error.code]).toEqual([4, 'E_NOT_CONNECTED']);
  }
  expect(await calls()).toBe(0);

  await answer(`echo 'ssh: connect to host vm.example port 22: Operation timed out' >&2; exit 255`);
  const { code, body } = await json(['doctor', ...conn]);
  expect([code, body.ok, body.error.code]).toEqual([4, false, 'E_SSH_UNREACHABLE']);
}, slow);

test('a VM 2server does not manage, and a probe over its time limit, exit 1', async () => {
  const unmanaged = await json(['doctor', ...conn]);
  expect([unmanaged.code, unmanaged.body.error.code]).toEqual([1, 'E_FAILED']);
  expect(unmanaged.body.error.message).toContain('VM is not managed by 2server');

  await answer('exit 124');
  const late = await json(['doctor', ...conn]);
  expect([late.code, late.body.error.code, late.body.error.retryable]).toEqual([1, 'E_FAILED', true]);
  expect(late.body.error.message).toBe('The check did not finish on the VM within 6 minutes');
  expect(await Bun.file(join(dir, 'script')).text()).toContain("\ntimeout -k 10 360 python3 -I -B - <<'TWO_DOCTOR'\n");
}, slow);

test('a connection that stays silent ends at the deadline, and the process with it', async () => {
  // Far longer than the deadline, so only the deadline can end the command.
  await answer(`echo $$ > ${dir}/ssh.pid; exec sleep 60`);
  await Bun.write(join(dir, 'short.ts'), `import { doctorOperations } from ${JSON.stringify(cli.replace('/cli.ts', '/modules/server/cli/doctor'))};
import { runCli } from ${JSON.stringify(cli.replace('/cli.ts', '/cli/entry'))};
doctorOperations.deadlineMs = 1000;
await runCli(process.argv.slice(2));
`);
  const started = Date.now();
  try {
    const { code, body } = await json(['doctor', ...conn], { entry: join(dir, 'short.ts') });
    expect(Date.now() - started).toBeLessThan(45000);
    expect([code, body.error.code, body.error.retryable]).toEqual([4, 'E_SSH_UNREACHABLE', true]);
  } finally {
    // The stub is this test's own process; stop it if it is still sleeping.
    const pid = Number(await Bun.file(join(dir, 'ssh.pid')).text().catch(() => ''));
    if (pid) try { process.kill(pid); } catch { /* already gone */ }
  }
}, slow);

test('a moved server exits 3 and names the new address', async () => {
  const vm = join(dir, 'vm'), id = '11111111-1111-4111-8111-111111111111', revision = join(vm, 'control/revisions', id);
  await mkdir(join(vm, 'edge'));
  await Bun.write(join(vm, 'edge/owner'), 'prod:moved\n');
  await mkdir(revision, { recursive: true });
  const ssh = { kind: 'ssh', host: '203.0.113.20', user: 'operator', port: 22 };
  await Bun.write(join(revision, 'snapshot.json'), JSON.stringify({ version: 1, revision: id,
    config: { version: 1, name: 'prod', ssh: { ...ssh, host: '203.0.113.10' }, edge: { mode: 'managed' } }, env: {}, state: {},
    moved: { id, to: { ssh }, at: '2026-12-25T10:00:00Z', open: true } }), { mode: 0o600 });
  for (const path of [join(vm, 'control'), join(vm, 'control/revisions'), revision]) await chmod(path, 0o700);
  await chmod(join(revision, 'snapshot.json'), 0o600);
  await symlink(`revisions/${id}`, join(vm, 'control/current'));
  const { code, body } = await json(['doctor', ...conn]);
  expect([code, body.error.code]).toEqual([3, 'E_SERVER_MOVED']);
  expect(body.error.message).toContain('prod moved to 203.0.113.20');
  expect(body.error.hint).toContain('2srv connect --ssh operator@203.0.113.20');
  // The owner check and the tombstone: the probe itself never ran.
  expect(await calls()).toBe(2);
}, slow);

test('-f adds what plan would advise about the file, and nothing is contacted or deployed for it', async () => {
  const file = (homeUrl: string) => `apiVersion: 2server.app/v1
kind: App
metadata:
  name: links
template: url-shortener
spec:
  accountId: ${'a'.repeat(32)}
  worker: app
  hostname: go.example.com
  zone: example.com
  database: app-links
  compatibilityDate: "2024-09-23"
${homeUrl}secrets: {}
`;
  await Bun.write(join(dir, 'links.yaml'), file(''));
  await reply(healthy);
  const { code, body } = await json(['doctor', '-f', 'links.yaml', ...conn]);
  expect(code).toBe(0);
  expect(body.data.healthy).toBe(false);
  expect(body.data.findings).toEqual([{ id: 'app-file', severity: 'warning', subject: 'links',
    summary: expect.stringContaining('set homeUrl'), fix: 'edit links.yaml, then 2srv deploy -f links.yaml --apply' }]);
  expect(await calls()).toBe(1);

  await Bun.write(join(dir, 'links.yaml'), file('  homeUrl: https://example.com/\n'));
  const fixed = await json(['doctor', '--file', 'links.yaml', ...conn]);
  expect([fixed.code, fixed.body.data]).toEqual([0, healthy]);
  expect(await calls()).toBe(2);
}, slow);

test('the wait is announced to a person at a terminal, never with --json', async () => {
  const tty = process.stderr.isTTY, remote = controlOperations.remote, error = console.error;
  const said: string[] = [];
  console.error = (line: string) => { said.push(line); };
  controlOperations.remote = async () => JSON.stringify(healthy);
  try {
    process.stderr.isTTY = true;
    await doctorCommand(['doctor', ...conn]);
    expect(said).toEqual(['Checking the server; this can take a minute or two…']);
    setJson(true);
    expect(doctorOperations.watching()).toBe(false);
    setJson(false);
    process.stderr.isTTY = false;
    expect(doctorOperations.watching()).toBe(false);
  } finally {
    Object.assign(console, { error });
    controlOperations.remote = remote;
    process.stderr.isTTY = tty;
    setJson(false);
  }
});

test('the real probe runs through the connection, takes no lock and changes nothing', async () => {
  const vm = await doctorVm();
  try {
    await vm.setContainers(vm.containers.filter(c => c.name !== 'two-prod-web-blue'));
    await vm.write('vm/mounts', '/dev/sda1 / ext4 rw 0 0\n');
    await Bun.write(join(dir, 'bin/ssh'), `#!/bin/bash
cat > ${dir}/script
echo call >> ${dir}/ssh.log
sed -e 's#/opt/2server#${vm.srv}#g' -e 's#/etc/os-release#${vm.root}/os-release#g' -e 's#/proc/mounts#${vm.root}/mounts#g' ${dir}/script | bash -se
`);
    const before = await snapshot(vm.root);
    const { code, body, out, err } = await json(['doctor', ...conn], { path: vm.bin, env: { SECURITY_AUDIT_ROOT: join(vm.root, 'fs') } });
    expect([code, body.ok, body.server, body.data.healthy]).toEqual([0, true, 'prod', false]);
    expect(body.data.findings).toContainEqual(expect.objectContaining({ id: 'app-down', subject: 'web (two-prod-web-blue)' }));
    expect(body.data.checked).toEqual(expect.arrayContaining(['host-baseline', 'updates', 'apps']));
    expect(await snapshot(vm.root)).toBe(before);
    expect(await calls()).toBe(1);
    expect(out + err).not.toContain(secret);
  } finally {
    await vm.close();
  }
}, slow);
