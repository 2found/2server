// The weekly digest and the monitoring checks of `2srv doctor`. The program is the
// one the VM gets, run against the probe's fake VM; the test rewrites paths, the
// Prometheus port, the clock and the Discord connection in the generated text.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { chmod, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { configSchema, type Config } from '../src/modules/config/application/config';
import { mutatesControl } from '../src/modules/control/application/session';
import { extensionDoctorChecks } from '../src/modules/extensions/application/contributions';
import { withTimers } from '../src/modules/extensions/application/move';
import { extensionRegistry } from '../src/modules/extensions/application/registry';
import { instanceConfig } from '../src/modules/extensions/domain/instance';
import { run as monitoringCommand } from '../src/modules/extensions/infrastructure/templates/monitoring/cli';
import {
  digestFiles, digestInstall, digestRemove, digestScript,
} from '../src/modules/extensions/infrastructure/templates/monitoring/digest';
import { monitoringDoctorCheck } from '../src/modules/extensions/infrastructure/templates/monitoring/doctor-check';
import { monitoringFiles, monitoringHooks, monitoringInstallScript } from '../src/modules/extensions/infrastructure/templates/monitoring/hooks';
import { monitoringMove } from '../src/modules/extensions/infrastructure/templates/monitoring/move';
import { doctorSource } from '../src/modules/server/infrastructure/doctor-probe';
import * as processModule from '../src/shared/infrastructure/process';
import { type DoctorVm, doctorVm, NOW } from './fixtures/doctor';

const token = 'digest-secret-token_4f1c';
const webhookUrl = `https://discord.com/api/webhooks/123456/${token}`;
const hook = { name: 'ops', provider: 'discord' as const, urlEnv: 'TWO_TEST_DIGEST' };
const base = { version: 1, name: 'prod', ssh: { kind: 'ssh', host: 'example.com', user: 'deploy' }, edge: { mode: 'managed' } };
const manifest = (digest?: Record<string, unknown>, webhooks: unknown[] = [hook]) =>
  ({ ...base, extensions: { monitoring: { zone: 'example.com', ...(digest ? { digest } : {}) }, webhooks } });
const config = (digest?: Record<string, unknown>) => configSchema.parse(manifest(digest));
const on = () => config({ enabled: true });
// As a named monitoring App is bound when it is deployed.
function named(digest?: Record<string, unknown>): Config {
  const c = configSchema.parse({ ...base, domains: [], extensionApps: { watch: { template: 'monitoring', webhooks: [hook],
    spec: { zone: 'example.com', ...(digest ? { digest } : {}) } } } });
  return instanceConfig(c, 'watch', extensionRegistry.find(e => e.name === 'monitoring')!, c.extensionApps.watch!);
}

beforeAll(() => { process.env.TWO_TEST_DIGEST = webhookUrl; });
afterAll(() => { delete process.env.TWO_TEST_DIGEST; });

describe('spec and files', () => {
  test('absent and switched off add nothing to a deploy but the removal of a digest that is not there', () => {
    const absent = config(), off = config({ enabled: false });
    expect('digest' in (absent.extensions.monitoring as object)).toBe(false);
    expect((off.extensions.monitoring as { digest: unknown }).digest).toEqual({ enabled: false, day: 'mon', hour: 8 });
    expect(digestFiles(absent)).toEqual({});
    expect(digestFiles(off)).toEqual({});
    expect(monitoringFiles(off)).toEqual(monitoringFiles(absent));
    expect(Object.keys(monitoringFiles(absent)).some(file => file.startsWith('digest'))).toBe(false);
    expect(digestInstall(absent)).toBe(digestRemove(absent));
    expect(monitoringInstallScript(absent, '/release')).toBe(monitoringInstallScript(off, '/release'));
    expect(monitoringInstallScript(absent, '/release').trimEnd().endsWith(digestRemove(absent))).toBe(true);
  });

  test('switched on: a oneshot service and a UTC timer, only the timer enabled, names per App', () => {
    const files = monitoringFiles(on());
    expect(files['digest.timer']).toContain('OnCalendar=Mon *-*-* 08:00:00 UTC\nPersistent=true\nUnit=two-prod-digest.service');
    expect(files['digest.service']).toContain('Type=oneshot');
    expect(files['digest.service']).toContain('ProtectSystem=strict\nReadWritePaths=/run\nPrivateTmp=yes\nExecStart=/usr/bin/python3 -I -B /opt/2server/monitoring/digest.py\nTimeoutStartSec=420');
    expect(files['digest.py']).not.toContain(token);
    expect(digestFiles(config({ enabled: true, day: 'fri', hour: 17 }))['digest.timer']).toContain('OnCalendar=Fri *-*-* 17:00:00 UTC');
    const install = monitoringInstallScript(on(), '/release');
    expect(install).toContain('systemctl enable --now two-prod-digest.timer');
    expect(install).not.toMatch(/systemctl (start|restart)[^\n]*digest/);

    const c = named({ enabled: true });
    expect(digestFiles(c)['digest.service']).toContain('/opt/2server/extensions/watch/digest.py');
    expect(digestFiles(c)['digest.timer']).toContain('Unit=two-prod-watch-digest.service');
    expect(digestInstall(c)).toContain('enable --now two-prod-watch-digest.timer');
    expect(digestFiles(c)['digest.py']).toContain(`digest_main("watch", "two-prod-watch-", "/opt/2server/extensions/watch", send=True)`);
  });

  test('validate refuses a digest without an enabled Discord webhook, and bad days and hours', () => {
    for (const webhooks of [[], [{ ...hook, enabled: false }]]) {
      const result = configSchema.safeParse(manifest({ enabled: true }, webhooks));
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain('enable a Discord webhook or turn digest off');
      expect(configSchema.safeParse(manifest({ enabled: false }, webhooks)).success).toBe(true);
    }
    expect(configSchema.safeParse({ ...base, extensionApps: { watch: { template: 'monitoring', spec: { zone: 'example.com', digest: { enabled: true } } } } }).success).toBe(false);
    for (const bad of [{ day: 'monday' }, { hour: 24 }, { hour: -1 }, { hour: 1.5 }, { every: 'day' }])
      expect([bad, configSchema.safeParse(manifest({ enabled: true, ...bad })).success]).toEqual([bad, false]);
  });

  test('moving takes the timer and its service along, and only when the old VM runs it', () => {
    const unit = monitoringMove(on()).unit;
    expect(unit.timers).toContain('two-prod-digest.timer');
    expect(monitoringMove(named()).unit.timers).toContain('two-prod-watch-digest.timer');
    const files = { 'two-prod-digest.timer': '[Timer]\n', 'two-prod-digest.service': '[Service]\n' };
    const moved = withTimers(unit, files);
    expect(moved.timers).toEqual(['two-prod-digest.timer']);
    expect(moved.scripts.start).toContain('/etc/systemd/system/two-prod-digest.service');
    expect(moved.scripts.start).toContain("systemctl enable --now 'two-prod-digest.timer'");
    expect(withTimers(unit, {}).timers).toEqual([]);
  });

  test('the program has no size limit: it is read from stdin and from a file, never from a heredoc', async () => {
    for (const c of [on(), named({ enabled: true })]) {
      for (const send of [true, false]) {
        const script = digestScript(c, send);
        expect(script).toContain('\npython3 -I -B -\nimport json\n');
        expect(script).not.toContain('<<\'TWO_');
      }
    }
    // The oldest Python a supported release has.
    const parse = Bun.spawn(['python3', '-I', '-c', 'import ast,sys; ast.parse(sys.stdin.read(), feature_version=(3, 10))'], { stdin: new Blob([digestFiles(on())['digest.py']!]) });
    expect(await parse.exited).toBe(0);
  });
});

describe('the command', () => {
  let calls: string[] = [], printed: string[] = [];
  let remote: ReturnType<typeof spyOn>, log: ReturnType<typeof spyOn>;
  beforeEach(() => {
    calls = []; printed = [];
    remote = spyOn(processModule, 'remote').mockImplementation(async (_: Config, script: string) => { calls.push(script); return 'message\n'; });
    log = spyOn(console, 'log').mockImplementation((line: string) => { printed.push(line); });
  });
  afterEach(() => { remote.mockRestore(); log.mockRestore(); });

  test('previews without sending, sends once with --apply, and never changes control state', async () => {
    const c = on();
    await monitoringCommand(c, 'digest', []);
    await monitoringCommand(c, 'digest', ['--apply']);
    expect(calls).toEqual([digestScript(c, false), digestScript(c, true)]);
    expect(calls[0]).toContain('send=False)');
    expect(calls[0]).not.toContain('reset-failed');
    expect(calls[1]).toContain('send=True)');
    expect(calls[1]).toContain("subprocess.run(['systemctl', 'reset-failed', 'two-prod-digest.service']");
    expect(printed).toEqual(['message', 'message']);
    expect(mutatesControl(['app-action', 'monitoring', 'digest', '--apply'], c)).toBe(false);
    expect(mutatesControl(['app-action', 'monitoring', 'webhooks', 'test', 'ops', '--apply'], c)).toBe(true);
  });

  test('refuses extra arguments and posting without an enabled webhook, before SSH', async () => {
    for (const args of [['--force'], ['--apply', '--apply'], ['now']]) await expect(monitoringCommand(on(), 'digest', args)).rejects.toThrow('digest [--apply]');
    const silent = configSchema.parse(manifest(undefined, [{ ...hook, enabled: false }]));
    await expect(monitoringCommand(silent, 'digest', ['--apply'])).rejects.toThrow('Enable a Discord webhook');
    expect(calls).toEqual([]);
  });
});

interface Alert { state?: string; activeAt?: string; labels: Record<string, string>; annotations?: Record<string, string> }
interface Post { path: string; body: { content: string; allowed_mentions: unknown; flags: number; username: string }; agent: string | null }

describe('on the VM', () => {
  let vm: DoctorVm;
  let alerts: Alert[] = [], sent: unknown[] = [], steps: unknown[] = [], answer: number | 'silent' = 200;
  let posts: Post[] = [], followed = 0, queries: string[] = [];
  let prometheus: ReturnType<typeof Bun.serve>, discord: ReturnType<typeof Bun.serve>;
  const vector = (value: number, metric: Record<string, string> = {}) => ({ metric, value: [NOW, String(value)] });

  beforeAll(() => {
    prometheus = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/v1/alerts') return Response.json({ status: 'success', data: { alerts: alerts.map(a => ({ state: 'firing', activeAt: '2026-12-25T00:00:00.5Z', ...a })) } });
      queries.push(url.searchParams.get('query')!);
      return Response.json({ status: 'success', data: { result: url.searchParams.get('query')!.includes('ALERTS') ? steps : sent } });
    } });
    discord = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/elsewhere') { followed++; return new Response('ok'); }
      posts.push({ path: url.pathname + url.search, body: await request.json() as Post['body'], agent: request.headers.get('user-agent') });
      if (answer === 'silent') return new Promise<Response>(() => {});
      if (answer === 302) return new Response(null, { status: 302, headers: { location: '/elsewhere' } });
      return new Response(answer === 204 ? null : JSON.stringify({ id: '1', echo: webhookUrl }), { status: answer });
    } });
  });
  afterAll(() => { prometheus.stop(true); discord.stop(true); });

  beforeEach(async () => {
    alerts = []; posts = []; followed = 0; queries = []; answer = 200;
    sent = [vector(3.2)];
    steps = [vector(24, { alertname: 'HostRebootRequired' }), vector(2016, { alertname: 'ContainerRestartLoop' })];
    vm = await doctorVm();
    await setMonitoring({ zone: 'example.com', digest: { enabled: true, day: 'mon', hour: 8 } });
    await vm.write('vm/mounts', '/dev/sda1 / ext4 rw 0 0\n');
    await alertmanager(webhookUrl);
    await vm.write('bin/systemctl', `#!/bin/bash\nprintf '%s\\n' "systemctl $*" >> ${vm.base}/calls.log\ncase "$*" in *ActiveState*) cat ${vm.state}/unit-\${!#} 2>/dev/null || echo active;; esac\n`);
    await chmod(join(vm.bin, 'systemctl'), 0o755);
    await vm.write('state/unit-two-prod-digest.service', 'inactive\n');
    // Its own argv is what "ps" would show.
    await vm.write('bin/python3', `#!/bin/bash\nprintf '%s\\n' "python3 $*" >> ${vm.base}/calls.log\nexec ${Bun.which('python3')} "$@"\n`);
    await chmod(join(vm.bin, 'python3'), 0o755);
  });
  afterEach(async () => { await vm.close(); });

  const setMonitoring = (monitoring: unknown) => vm.setServer({ ...vm.server, extensions: { ...vm.server.extensions, monitoring } });
  const alertmanager = (url: string) => vm.write('vm/srv/monitoring/alertmanager.yml',
    { route: { receiver: 'operator' }, receivers: [{ name: 'operator', discord_configs: [{ webhook_url: url }] }] });
  const port = (text: string) => text.replaceAll(':9090', `:${prometheus.port}`);
  // A patch that matches nothing would let a case pass without testing anything.
  const swap = (text: string, from: string, to: string) => {
    if (!text.includes(from)) throw new Error(`the program no longer contains ${from}`);
    return text.replace(from, to);
  };

  // `only` keeps the named checks: the host audit costs some 50 process starts, and
  // one case below runs everything.
  async function digest(send: boolean, patch: (program: string) => string = p => p, c: Config = on(), only: string[] | null = ['backup', 'digest', 'alerts']) {
    const stubbed = "import os, types\nos.statvfs = lambda path: types.SimpleNamespace(f_blocks=100, f_bavail=50, f_files=100, f_ffree=50)\n";
    const keep = only ? `CHECKS[:] = [c for c in CHECKS if c[1] in ${JSON.stringify(only)}]\n` : '';
    let script = port(vm.relocate(digestScript(c, send)));
    script = swap(script, 'HTTPSConnection(webhook.netloc, timeout=15)', `HTTPConnection('127.0.0.1', ${discord.port}, timeout=2)`);
    script = swap(script, 'time.time() if now is None else now', `${NOW} if now is None else now`);
    script = swap(script, 'CONFIRM_SECONDS = 5', 'CONFIRM_SECONDS = 0');
    script = swap(script, 'python3 -I -B -\n', `python3 -I -B -\n${stubbed}`);
    script = patch(swap(script, '\ndigest_main(', `\n${keep}digest_main(`));
    await vm.remove('calls.log');
    const child = Bun.spawn(['bash', '-se'], {
      stdin: new Blob([script]), stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, PATH: `${vm.bin}:${process.env.PATH}`, SECURITY_AUDIT_ROOT: join(vm.root, 'fs'), SECURITY_ALLOWED_PORTS: '', SECURITY_ALLOWED_CONTAINERS: '' },
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const argv = await readFile(join(vm.base, 'calls.log'), 'utf8').catch(() => '');
    return { stdout, stderr, code, argv };
  }
  // Discord refuses a longer one. A JS string length counts as it does, or more.
  const content = () => { expect(posts).toHaveLength(1); expect(posts[0]!.body.content.length).toBeLessThanOrEqual(1900); return posts[0]!.body.content; };

  test('a healthy server still gets a short message, with the week of alerts', async () => {
    const result = await digest(true, undefined, on(), null);
    expect([result.code, result.stderr, result.stdout]).toEqual([0, '', 'digest posted to Discord\n']);
    const lines = content().split('\n');
    expect(lines[0]).toBe('**prod: weekly server check, 26 Dec 2026**');
    expect(lines[1]).toMatch(/^All good: \d+ checks ran, nothing to fix\.$/);
    expect(lines.slice(2)).toEqual(['', '**Alert messages sent in the last 7 days:** about 3', 'Alerts that were active longest:',
      '\u2022 an app or service keeps restarting (ContainerRestartLoop): about 7 days',
      '\u2022 the server needs a restart (HostRebootRequired): about 2 hours']);
    expect(posts[0]!.path).toBe(`/api/webhooks/123456/${token}?wait=true`);
    expect(posts[0]!.body).toMatchObject({ username: '2server', allowed_mentions: { parse: [] }, flags: 4 });
    expect(posts[0]!.agent).toStartWith('DiscordBot (');
    expect(queries).toEqual([
      'sum(increase(alertmanager_notifications_total{integration="discord"}[7d])) - (sum(increase(alertmanager_notifications_failed_total{integration="discord"}[7d])) or vector(0))',
      'count_over_time((count by (alertname) (ALERTS{alertstate="firing"}))[7d:5m])']);
    expect(result.argv).toContain('systemctl reset-failed two-prod-digest.service');
    expect(result.stdout + result.stderr + result.argv).not.toContain(token);
  }, 120_000);

  test('findings come most severe first, say since when and how to fix, and a repeated alert is one line', async () => {
    await vm.write('vm/srv/metrics/db.prom', (await readFile(join(vm.srv, 'metrics/db.prom'), 'utf8')).replace('two_postgres_backup_failed{app="db"} 0', 'two_postgres_backup_failed{app="db"} 1'));
    alerts = [
      { activeAt: '2026-12-17T08:00:00Z', labels: { alertname: 'PostgreSQLBackupFailed', app: 'db' } },
      { labels: { alertname: 'ContainerRestartLoop', container: 'two-prod-web-blue', severity: 'critical' } },
      { state: 'pending', labels: { alertname: 'HostCPUHigh' } },
    ];
    expect((await digest(true)).code).toBe(0);
    const message = content();
    expect(message).toContain('Needs attention: 1 urgent, 1 to fix soon.');
    expect(message.indexOf('**Urgent**')).toBeGreaterThan(0);
    expect(message.indexOf('**To fix soon**')).toBeGreaterThan(message.indexOf('**Urgent**'));
    expect(message).toContain('\u2022 **Monitoring raised an alert**\n  two-prod-web-blue: an app or service keeps restarting (alert ContainerRestartLoop)\n  Going on for at least 24 hours (since 25 Dec).\n  Fix: <https://2found.dev/docs/2server/reliability/#monitoring-and-operational-checks>');
    expect(message).toContain('\u2022 **The last database backup failed**\n  the last backup of db failed\n  Going on for at least 8 days (since 17 Dec).\n  Fix: `2srv app db backup --apply`');
    expect(message).not.toContain('PostgreSQLBackupFailed');
    expect(message).not.toContain('HostCPUHigh');
    expect(message).toContain('`2srv doctor` repeats this check');
  }, 120_000);

  test('many findings stay inside the limit, the urgent ones first and the week still told', async () => {
    alerts = [
      ...[...Array(120).keys()].map(i => ({ labels: { alertname: 'HostDown', instance: `target-${i}:9100`, severity: 'warning' } })),
      ...[...Array(80).keys()].map(i => ({ labels: { alertname: 'ContainerUnavailable', container: `\u{1F600}_${'x'.repeat(400)}-${i}`, severity: 'critical' } })),
    ];
    steps = [...Array(9).keys()].map(i => vector(2016 - i, { alertname: `_${'y'.repeat(300)}${i}` }));
    await vm.remove('vm/srv/metrics/db.prom');
    await vm.remove('vm/srv/metrics/postgres.prom');
    expect((await digest(true)).code).toBe(0);
    const message = content();
    expect(message).toContain('Needs attention: 80 urgent, 120 to fix soon.');
    expect(message).toContain('**Urgent**');
    expect(message).not.toContain('**To fix soon**');
    expect(message).toMatch(/And \d+ more \(\d+ urgent, 120 to fix soon\)\. Run `2srv doctor` to see them all\./);
    expect(message).toContain('**Could not check**');
    expect(message).toContain('database backups: no backup metrics for db');
    expect(message).toContain('**Alert messages sent in the last 7 days:** about 3');
    expect(message.match(/: about 7 days$/gm)).toHaveLength(3);
  }, 120_000);

  test('hostile alert names and labels cannot mention, format, link or control', async () => {
    alerts = [
      { labels: { alertname: '@everyone `run` [me](https://evil.example/x)', container: '<@&1234> @here\u202e\u0007\n**bold** ||x|| ~~y~~ _z_', severity: '@here' } },
      { labels: { alertname: 'Custom', app: '<#99>' }, annotations: { summary: 'ping <@42> ``` http://evil.example' } },
    ];
    steps = [vector(12, { alertname: '@everyone\n# heading' })];
    expect((await digest(true)).code).toBe(0);
    // The one link allowed is the product's own page for a fix.
    const page = '<https://2found.dev/docs/2server/reliability/#monitoring-and-operational-checks>';
    expect(content().split(page)).toHaveLength(3);
    const message = content().replaceAll(page, '');
    expect(message).toContain('Needs attention: 2 to fix soon.');
    for (const active of ['@everyone', '@here', '<@', '<#', '://', '**bold**', '||x||', '~~y~~', ' _z_', '[me]', '\n#', '```', '`run`'])
      expect([active, message.includes(active)]).toEqual([active, false]);
    expect(message.replaceAll('\n', '')).not.toMatch(/[\p{Cc}\p{Cs}\p{Co}]|[\u202a-\u202e\u2066-\u2069]/u);
    // What is left of it can still be read.
    expect(message).toContain('@\u200beveryone');
    expect(message).toContain('\\*\\*bold\\*\\*');
  }, 120_000);

  test('a preview prints the same message and posts nothing, without reading the webhook', async () => {
    await vm.remove('vm/srv/monitoring/alertmanager.yml');
    const result = await digest(false);
    expect([result.code, result.stderr]).toEqual([0, '']);
    expect(result.stdout).toStartWith('**prod: weekly server check, 26 Dec 2026**\nAll good:');
    expect(posts).toEqual([]);
    expect(result.argv).not.toContain('reset-failed');
  }, 120_000);

  // access-outdated and app-file come from the CLI alone, never from the VM's program.
  test('every finding doctor documents has a title for the reader of the message', async () => {
    const documented = [...(await readFile('docs/doctor.md', 'utf8')).matchAll(/^### ([a-z-]+)$/gm)].map(m => m[1]!)
      .filter(id => !['access-outdated', 'app-file'].includes(id));
    const program = digestScript(on(), false);
    const titles = program.slice(program.indexOf('DIGEST_TITLES = {'), program.indexOf('DIGEST_AREAS = {'));
    expect(documented.length).toBeGreaterThan(20);
    expect(documented.filter(id => !titles.includes(`'${id}':`))).toEqual([]);
    const areas = program.slice(program.indexOf('DIGEST_AREAS = {'), program.indexOf('DIGEST_GROUPS = {'));
    const checks = [...program.matchAll(/^@check\('([a-z-]+)'/gm)].map(m => m[1]!);
    expect(checks.filter(name => !areas.includes(`'${name}':`))).toEqual([]);
  });
  test('a container cut off from an isolated App is in the message, with its own title', async () => {
    await vm.write('vm/srv/security/networks.json', { 'two-net-api': { app: 'api', containers: ['two-db-1'] } });
    expect((await digest(true, p => p, on(), ['network-link'])).code).toBe(0);
    expect(content()).toContain('\u2022 **An app is cut off from the web server or a service it uses**\n  two-db-1, which api connects to, does not exist\n  Fix: `2srv app api restart --apply`');
  }, 120_000);

  test('without Prometheus the message still goes, and says what it could not see', async () => {
    const result = await digest(true, script => swap(script, `:${prometheus.port}' %`, ":1' %"));
    expect(result.code).toBe(0);
    expect(content()).toContain('Nothing wrong was found, but not everything could be checked.');
    expect(content()).toContain('active alerts: the active alerts of monitoring could not be read from its Prometheus');
    expect(content()).toContain('**Alert messages sent in the last 7 days:** could not be counted');
    expect(content()).not.toContain('No alert was active');
  }, 120_000);

  test('no alert messages and no alerts are said plainly', async () => {
    sent = [vector(0)]; steps = [];
    await digest(true);
    expect(content()).toEndWith('**Alert messages sent in the last 7 days:** none\nNo alert was active.');
  }, 120_000);

  test('204 counts as posted; every other answer fails with one fixed line and no retry', async () => {
    answer = 204;
    expect((await digest(true)).code).toBe(0);
    for (const status of [401, 404, 429, 500, 302, 'silent'] as const) {
      answer = status; posts = [];
      const result = await digest(true);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe(status === 'silent' ? 'digest not posted: Discord did not answer; check the channel before sending again\n' : `digest not posted: Discord answered ${status}\n`);
      expect(result.stdout + result.stderr + result.argv).not.toContain(token);
      expect(result.argv).not.toContain('reset-failed');
      expect(posts).toHaveLength(1);
      expect(followed).toBe(0);
    }
  }, 240_000);

  test('a refused connection, a foreign or broken address and an unexpected error never show the URL', async () => {
    const fails = async (line: string, patch?: (program: string) => string) => {
      const result = await digest(true, patch);
      expect([result.code, result.stdout, result.stderr]).toEqual([1, '', `${line}\n`]);
      expect(result.argv).not.toContain(token);
    };
    await fails('digest not posted: Discord did not answer; check the channel before sending again',
      p => swap(p, `'127.0.0.1', ${discord.port}`, "'127.0.0.1', 1"));
    // Any other exception, even one that quotes the URL, becomes its class name.
    await fails('digest failed (RuntimeError)', p => swap(p, '\n    body = json.dumps(', '\n    raise RuntimeError(webhook.geturl())\n    body = json.dumps('));
    const none = 'digest not posted: no Discord webhook is installed for this monitoring App';
    for (const url of [`https://evil.example/api/webhooks/1/${token}`, `http://discord.com/api/webhooks/1/${token}`,
      `https://user@discord.com/api/webhooks/1/${token}`, `https://discord.com/api/webhooks/1/${token} x`, `https://discord.com/api/webhooks/1/${token}?x=1`]) {
      await alertmanager(url);
      await fails(none);
    }
    await vm.write('vm/srv/monitoring/alertmanager.yml', `webhook_url: ${webhookUrl}\n`);
    await fails(none);
    expect(posts).toEqual([]);
  }, 240_000);

  test('a named monitoring App reads its own files and Prometheus', async () => {
    await vm.setServer({ ...vm.server, extensions: { ...vm.server.extensions, monitoring: false },
      extensionApps: { ...vm.server.extensionApps, watch: { template: 'monitoring', spec: { digest: { enabled: true } } } } });
    await vm.setContainers([...vm.containers, { name: 'two-prod-watch-prometheus' }]);
    await vm.write('vm/srv/extensions/watch/current/compose.json', { services: { p: { container_name: 'two-prod-watch-prometheus' } } });
    await vm.write('vm/srv/extensions/watch/alertmanager.yml', { receivers: [{ discord_configs: [{ webhook_url: webhookUrl }] }] });
    const result = await digest(true, undefined, named({ enabled: true }), ['apps', 'digest', 'alerts']);
    expect([result.code, result.stderr]).toEqual([0, '']);
    expect(content()).toContain('about 3');
    expect(result.argv).toContain('systemctl show --property=ActiveState --value two-prod-watch-digest.timer');
    expect(result.argv).toContain('systemctl reset-failed two-prod-watch-digest.service');
  }, 120_000);

  test('the digest does not report its own last failed delivery, but an unscheduled one it does', async () => {
    await vm.write('state/unit-two-prod-digest.service', 'failed\n');
    await digest(true);
    expect(content()).toContain('All good:');
    posts = [];
    await vm.write('state/unit-two-prod-digest.timer', 'inactive\n');
    await digest(true);
    expect(content()).toContain('**A weekly message is not being delivered**');
    expect(content()).toContain('Fix: `2srv app monitoring deploy --apply`');
  }, 120_000);

  describe('doctor', () => {
    const checks = () => extensionDoctorChecks().map(port);
    const look = async (only = ['backup', 'digest', 'alerts']) => (await vm.run({ only, checks: checks() })).report;

    test('a firing alert that repeats a finding dates it; any other is listed once', async () => {
      await vm.remove('vm/srv/metrics/db.prom');
      await vm.write('vm/srv/metrics/db.prom', 'two_postgres_metrics_timestamp_seconds{app="db"} ' + (NOW - 10) +
        '\ntwo_postgres_backup_last_success_seconds{app="db"} 0\ntwo_postgres_backup_failed{app="db"} 0\ntwo_postgres_backup_max_age_seconds{app="db"} 93600\n');
      alerts = [
        { activeAt: '2026-12-20T00:00:00Z', labels: { alertname: 'PostgreSQLBackupOverdue', app: 'db' } },
        { activeAt: '2026-12-22T00:00:00Z', labels: { alertname: 'ContainerOOMKilled', container: 'two-prod-db', collector: 'a', severity: 'critical' } },
        { activeAt: '2026-12-21T00:00:00Z', labels: { alertname: 'ContainerOOMKilled', container: 'two-prod-db', collector: 'b', severity: 'critical' } },
        { labels: { alertname: 'SecurityAuditStale' }, annotations: { summary: 'Host security audit is older than 45 minutes' } },
        { state: 'pending', labels: { alertname: 'HostDown' } },
      ];
      const report = await look();
      expect(report.unchecked).toEqual([]);
      expect(report.findings).toEqual([
        { id: 'alert-firing', severity: 'critical', subject: 'ContainerOOMKilled two-prod-db', firingSince: '2026-12-21T00:00:00Z',
          summary: 'two-prod-db: an app or service was stopped for using too much memory (alert ContainerOOMKilled)', fix: 'https://2found.dev/docs/2server/reliability/#monitoring-and-operational-checks' },
        { id: 'backup-missing', severity: 'critical', subject: 'db', firingSince: '2026-12-20T00:00:00Z', summary: 'db has never finished a backup', fix: '2srv app db backup --apply' },
        { id: 'alert-firing', severity: 'warning', subject: 'SecurityAuditStale', firingSince: '2026-12-25T00:00:00.5Z',
          summary: 'Host security audit is older than 45 minutes (alert SecurityAuditStale)', fix: 'https://2found.dev/docs/2server/reliability/#monitoring-and-operational-checks' },
      ]);
      expect(report.checked).toEqual(['backup', 'digest', 'alerts']);
    });

    test('one rule that fires on two nodes is two findings, each with its node', async () => {
      alerts = ['w1', 'w2'].map(node => ({ activeAt: '2026-12-22T00:00:00Z', labels: { alertname: 'PostgreSQLReaderLagging', app: 'db', node } }));
      const report = await look(['alerts']);
      expect(report.findings.map(f => f.subject)).toEqual(['PostgreSQLReaderLagging db, w1', 'PostgreSQLReaderLagging db, w2']);
    });

    test('a Prometheus that does not answer is not checked, and no monitoring App is no check', async () => {
      await vm.setContainers(vm.containers.filter(c => c.name !== 'two-prod-prometheus'));
      let report = await look(['alerts']);
      expect([report.healthy, report.checked, report.unchecked]).toEqual([false, [],
        [{ id: 'alerts', reason: 'the active alerts of monitoring could not be read from its Prometheus' }]]);
      await setMonitoring(false);
      alerts = [{ labels: { alertname: 'HostDown' } }];
      report = await look(['digest', 'alerts']);
      expect([report.healthy, report.checked, report.unchecked, report.findings]).toEqual([true, [], [], []]);
    });

    test('a digest that failed or is not scheduled is a finding; one that is off is no check', async () => {
      const failed = { id: 'digest-failed', severity: 'warning' as const, subject: 'monitoring' };
      expect((await look(['digest'])).checked).toEqual(['digest']);
      await vm.write('state/unit-two-prod-digest.service', 'failed\n');
      expect((await look(['digest'])).findings).toEqual([{ ...failed, summary: 'the last weekly message of monitoring was not delivered', fix: '2srv app monitoring digest --apply' }]);
      await vm.write('state/unit-two-prod-digest.timer', 'inactive\n');
      expect((await look(['digest'])).findings).toEqual([{ ...failed, summary: 'the weekly message of monitoring is switched on, but nothing is scheduled to send it', fix: '2srv app monitoring deploy --apply' }]);
      for (const digestSpec of [undefined, { enabled: false }]) {
        await setMonitoring({ zone: 'example.com', digest: digestSpec });
        const report = await look(['digest']);
        expect([report.checked, report.findings]).toEqual([[], []]);
      }
    });

    test('every alert the templates ship has plain words', () => {
      const groups = (Bun.YAML.parse(monitoringFiles(config())['alerts.yml']!) as { groups: { rules: { alert: string }[] }[] }).groups;
      const silent = groups.flatMap(g => g.rules).filter(r => !monitoringDoctorCheck.includes(`'${r.alert}': '`)).map(r => r.alert);
      expect(silent).toEqual([]);
      expect(monitoringHooks.doctorCheck).toBe(monitoringDoctorCheck);
    });
  });
});

describe('turning it off and removing the App', () => {
  let vm: DoctorVm;
  beforeEach(async () => {
    vm = await doctorVm();
    await vm.write('bin/systemctl', `#!/bin/bash\nprintf '%s\\n' "systemctl $*" >> ${vm.base}/calls.log\n`);
    await chmod(join(vm.bin, 'systemctl'), 0o755);
  });
  afterEach(async () => { await vm.close(); });
  const units = ['etc/two-prod-digest.service', 'etc/two-prod-digest.timer', 'timers/stamp-two-prod-digest.timer',
    'vm/srv/monitoring/digest.py', 'vm/srv/monitoring/digest.service', 'vm/srv/monitoring/digest.timer'];
  async function shell(script: string) {
    const moved = vm.relocate(script).replaceAll('/etc/systemd/system', join(vm.base, 'etc')).replaceAll('/var/lib/systemd/timers', join(vm.base, 'timers'));
    const child = Bun.spawn(['bash', '-c', `set -Eeuo pipefail\n${moved}`], { env: { ...process.env, PATH: `${vm.bin}:${process.env.PATH}` } });
    expect(await child.exited).toBe(0);
    return (await readFile(join(vm.base, 'calls.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  }
  const left = async () => (await Promise.all(units.map(async path => await Bun.file(join(vm.base, path)).exists() ? path : ''))).filter(Boolean);

  test('the timer is disabled and the units, program and stamp are gone; twice is fine', async () => {
    for (const path of units) await vm.write(path, 'x\n');
    const calls = await shell(digestInstall(config({ enabled: false })));
    expect(await left()).toEqual([]);
    expect(calls).toEqual(['systemctl disable --now two-prod-digest.timer', 'systemctl stop two-prod-digest.service',
      'systemctl reset-failed two-prod-digest.service', 'systemctl daemon-reload']);
    await vm.remove('calls.log');
    expect(await shell(digestRemove(config()))).toEqual([]);
  });

  test('removing the App includes the digest, whatever its spec says now', async () => {
    const scripts: string[] = [];
    const remote = spyOn(processModule, 'remote').mockImplementation(async (_: Config, script: string) => { scripts.push(script); return ''; });
    const edge = await import('../src/modules/domains/infrastructure/edge');
    const retire = await import('../src/modules/domains/application/retire');
    const preflight = spyOn(edge, 'preflightEdge').mockImplementation(async () => '');
    const retired = spyOn(retire, 'retireDomain').mockImplementation(async () => {});
    const token = process.env.CLOUDFLARE_API_TOKEN;
    process.env.CLOUDFLARE_API_TOKEN = 'fake';
    try {
      await monitoringHooks.remove(config());
      expect(scripts.join('\n')).toContain(digestRemove(config()));
    } finally {
      remote.mockRestore(); preflight.mockRestore(); retired.mockRestore();
      if (token === undefined) delete process.env.CLOUDFLARE_API_TOKEN; else process.env.CLOUDFLARE_API_TOKEN = token;
    }
  });
});
