// The weekly digest on a real systemd host (Ubuntu 22.04: the oldest Python and
// bash of the supported releases): the product's harden and monitoring install
// scripts, the real timer and service, the real probe under its sandbox. Discord
// is a local server on the host; the real name resolves to nothing there.
// DOCKER_TESTS=1 runs it.
import { describe, expect, test } from 'bun:test';
import { configSchema, type Config } from '../src/modules/config/application/config';
import { upload } from '../src/modules/domains/infrastructure/edge';
import { extensionDoctorChecks } from '../src/modules/extensions/application/contributions';
import { digestScript } from '../src/modules/extensions/infrastructure/templates/monitoring/digest';
import { monitoringFiles, monitoringImageDefaults, monitoringInstallScript } from '../src/modules/extensions/infrastructure/templates/monitoring/hooks';
import { hardenServer } from '../src/modules/server/application/harden';
import { doctorScript, parseDoctor } from '../src/modules/server/infrastructure/doctor-probe';
import { remote } from '../src/shared/infrastructure/process';
import { afterAllWithin, beforeAllWithin } from './fixtures/host/hooks';
import { type TestHost, TestHosts } from './fixtures/host/hosts';

const integration = process.env.DOCKER_TESTS === '1' && process.env.HOST_TESTS !== '0' ? describe : describe.skip;
const token = 'host-digest-secret_9b2e';
const unit = 'two-bs5j-digest';

integration('weekly digest on a systemd host', () => {
  let hosts: TestHosts, host: TestHost, plain: Config;
  const on = (script: string) => hosts.exec(host, script);

  function config(digest?: Record<string, unknown>): Config {
    return configSchema.parse({ ...plain, extensions: {
      monitoring: { zone: 'example.com', ...(digest ? { digest } : {}) },
      webhooks: [{ name: 'ops', provider: 'discord', urlEnv: 'TWO_HOST_DIGEST' }],
    } });
  }
  const fake = (text: string) => text.replace('HTTPSConnection(webhook.netloc, timeout=15)', "HTTPConnection('127.0.0.1', 8088, timeout=15)");
  async function deploy(c: Config) {
    const files = monitoringFiles(c), compose = JSON.parse(files['compose.json']!);
    // Alertmanager must not reach the real Discord with the made-up webhook.
    compose.services[`alertmanager`].extra_hosts = ['discord.com:127.0.0.1'];
    files['compose.json'] = JSON.stringify(compose);
    if (files['digest.py']) files['digest.py'] = fake(files['digest.py']);
    const release = `/opt/2server/monitoring/releases/${crypto.randomUUID()}`;
    await upload(c, files, release);
    await remote(c, monitoringInstallScript(c, release));
    // What the control state on a real server holds.
    await on(`cat > /opt/2server/control/current/server.json <<'JSON'\n${JSON.stringify({ version: 1, name: c.name, edge: c.edge, extensions: c.extensions, extensionApps: {} })}\nJSON`);
  }
  const show = async (name: string, property: string) => (await on(`systemctl show -p ${property} --value ${name}`)).trim();
  const posts = async () => (await on('cat /root/posts.jsonl 2>/dev/null || true')).split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as { path: string; body: { content: string; allowed_mentions: unknown } });
  const answer = (status: number) => on(`echo ${status} > /root/status`);
  const doctor = async (c: Config) => parseDoctor(await remote(c, doctorScript(extensionDoctorChecks())));

  beforeAllWithin(async () => {
    process.env.TWO_HOST_DIGEST = `https://discord.com/api/webhooks/1/${token}`;
    hosts = await TestHosts.create();
    host = await hosts.start('digest', 'ubuntu-22.04');
    plain = hosts.config(host);
    for (const image of Object.values(monitoringImageDefaults)) await hosts.loadImage(host, image);
    await on(`echo '127.0.0.1 discord.com discordapp.com canary.discord.com ptb.discord.com' >> /etc/hosts
mkdir -p /opt/2server/edge/current/sites /opt/2server/monitoring /opt/2server/control/current
echo bs5j > /opt/2server/edge/owner
mount --make-rshared /
docker network create edge >/dev/null
docker run -d --name caddy --network edge ${monitoringImageDefaults.nodeExporter} >/dev/null
cat > /root/discord.py <<'PY'
import http.server, json
class Discord(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        with open('/root/posts.jsonl', 'a') as log:
            log.write(json.dumps({'path': self.path, 'body': body}) + '\\n')
        self.send_response(int(open('/root/status').read()))
        self.send_header('Content-Length', '2')
        self.end_headers()
        self.wfile.write(b'{}')
    def log_message(self, *args):
        pass
http.server.HTTPServer(('127.0.0.1', 8088), Discord).serve_forever()
PY
echo 200 > /root/status
systemd-run --unit=fake-discord python3 /root/discord.py
# The metadata rule of a set-up server, so that check passes unless the sandbox gets in its way.
iptables -N TWO-METADATA
iptables -I DOCKER-USER -d 169.254.169.254/32 -p tcp -m multiport --dports 80,443 -j TWO-METADATA
systemd-run --unit=2server-metadata-events sleep infinity`);
  }, 600_000);

  afterAllWithin(async () => {
    delete process.env.TWO_HOST_DIGEST;
    await hosts?.remove();
  }, 120_000);

  test('server harden --apply passes on the first run', async () => {
    const hardened = await hardenServer(plain, true, remote, 'bs5j');
    expect(hardened.report.failing).not.toContain('fail2ban:sshd');
    expect(hardened.fixable).toEqual([]);
  }, 600_000);

  test('a deploy schedules the digest and posts nothing; a new schedule takes effect', async () => {
    await deploy(config({ enabled: true }));
    expect(await show(`${unit}.timer`, 'ActiveState')).toBe('active');
    expect(await show(`${unit}.timer`, 'UnitFileState')).toBe('enabled');
    expect(await show(`${unit}.timer`, 'NextElapseUSecRealtime')).toMatch(/^Mon .* 08:00:00 UTC$/);
    await deploy(config({ enabled: true, day: 'fri', hour: 17 }));
    expect(await show(`${unit}.timer`, 'NextElapseUSecRealtime')).toMatch(/^Fri .* 17:00:00 UTC$/);
    await Bun.sleep(3000);
    expect(await show(`${unit}.service`, 'ExecMainStartTimestampMonotonic')).toBe('0');
    expect(await posts()).toEqual([]);
  }, 600_000);

  test('a failed post leaves the unit failed, which doctor reports; a good one clears it', async () => {
    const c = config({ enabled: true, day: 'fri', hour: 17 });
    await answer(404);
    await on(`! systemctl start ${unit}.service`);
    expect(await show(`${unit}.service`, 'ActiveState')).toBe('failed');
    const journal = await on('journalctl --no-pager');
    expect(journal).toContain('digest not posted: Discord answered 404');
    expect(journal).not.toContain(token);
    expect(journal).not.toContain('Traceback');
    const report = await doctor(c);
    expect(report.findings.filter(f => f.id === 'digest-failed').map(f => f.fix)).toEqual(['2srv app monitoring digest --apply']);
    expect(report.checked).toContain('alerts');

    await answer(200);
    await on(`systemctl start ${unit}.service`);
    expect(await show(`${unit}.service`, 'ActiveState')).toBe('inactive');
    expect((await doctor(c)).findings.map(f => f.id)).not.toContain('digest-failed');
    const sent = (await posts()).at(-1)!;
    expect(sent.path).toBe(`/api/webhooks/1/${token}?wait=true`);
    expect(sent.body.allowed_mentions).toEqual({ parse: [] });
    expect(sent.body.content.length).toBeLessThanOrEqual(1900);
    console.log(sent.body.content);

    // The service runs under ProtectSystem=strict; the preview over SSH does not.
    // Both must look at the same things and find the same, alerts aside (they keep arriving).
    // A new Prometheus needs two samples of a counter before it can say what was sent.
    let preview = '';
    for (let attempt = 0; attempt < 20 && !preview.includes('last 7 days:** none'); attempt++) {
      if (attempt) await Bun.sleep(5000);
      preview = await remote(c, digestScript(c, false));
    }
    expect(preview).toContain('**Alert messages sent in the last 7 days:** none\nNo alert was active.');
    expect(preview + sent.body.content).not.toContain('metadata:isolation');
    // Where an operator chose the legacy iptables, its lock must not hit the sandbox.
    const sandbox = monitoringFiles(c)['digest.service']!.split('\n').filter(line => /^(ProtectSystem|ReadWritePaths|PrivateTmp)=/.test(line));
    expect(sandbox).toHaveLength(3);
    await on(`systemd-run -q --wait --pipe ${sandbox.map(line => `-p ${line}`).join(' ')} iptables-legacy -w 10 -S >/dev/null`);
    const looked = (message: string) => message.split('\n\n**Alert messages')[0]!.split('\n\n')
      .flatMap(part => part.split('\n\u2022 ')).filter(part => !/raised an alert|^\*\*.*\*\*$|^Needs attention|weekly server check|And \d+ more/.test(part)).sort();
    expect(looked(preview.trimEnd())).toEqual(looked(sent.body.content));
  }, 600_000);

  test('digest --apply posts now and clears a failed unit', async () => {
    const c = config({ enabled: true, day: 'fri', hour: 17 });
    await answer(500);
    await on(`! systemctl start ${unit}.service`);
    await answer(200);
    const before = (await posts()).length;
    expect(await remote(c, fake(digestScript(c, true)))).toBe('digest posted to Discord\n');
    expect(await posts()).toHaveLength(before + 1);
    expect(await show(`${unit}.service`, 'ActiveState')).toBe('inactive');
  }, 600_000);

  test('turning it off leaves no unit, program or timer stamp', async () => {
    await answer(404);
    await on(`! systemctl start ${unit}.service`);
    await deploy(config());
    for (const name of [`${unit}.timer`, `${unit}.service`]) {
      expect(await show(name, 'LoadState')).toBe('not-found');
      expect(await show(name, 'ActiveState')).toBe('inactive');
    }
    // Past releases and rollback copies keep their files, like every other file of a deploy.
    expect(await on(`find /etc/systemd/system /var/lib/systemd/timers -name '*digest*'
find /opt/2server/monitoring -maxdepth 1 -name '*digest*'`)).toBe('');
    expect((await doctor(config())).checked).not.toContain('digest');
  }, 600_000);
});
