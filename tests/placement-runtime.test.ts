// A placed App on real hosts: a master and two workers joined by WireGuard, with
// the product's own scripts. DOCKER_TESTS=1 runs it.
// Node add is another ticket's work, so the workers are prepared here by hand.
import { describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { placedLogs, relocateReplicas } from '../src/modules/apps/application/placed';
import { deployApp, rollbackApp } from '../src/modules/apps/application/deploy';
import { retireApp } from '../src/modules/apps/application/retire';
import { appSchema, type App } from '../src/modules/apps/domain/schema';
import { ensureLinkHost, removeLink, setLinkPeers, waitForHandshake } from '../src/modules/cluster/infrastructure/link';
import { clusterSchema, type ClusterNode } from '../src/modules/cluster/domain/schema';
import type { Config } from '../src/modules/config/application/config';
import { domainSchema } from '../src/modules/domains/domain/schema';
import { installDomains } from '../src/modules/domains/infrastructure/edge';
import { setup } from '../src/modules/server/application/setup';
import { directHost } from '../src/shared/infrastructure/process';
import { setVmSecrets } from '../src/shared/infrastructure/vm-secrets';
import { afterAllWithin, beforeAllWithin } from './fixtures/host/hooks';
import { type TestHost, TestHosts } from './fixtures/host/hosts';

const integration = process.env.DOCKER_TESTS === '1' && process.env.HOST_TESTS !== '0' ? describe : describe.skip;
const server = 'bb5g', hostname = 'api.example.test';

async function local(args: string[], cwd?: string): Promise<string> {
  const p = Bun.spawn(args, { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${args.slice(0, 3).join(' ')} failed: ${err.slice(-2000)}`);
  return out;
}

// busybox httpd: one CGI says which version and container answered, whether the
// secret arrived and whether the master's published port answers.
const command = ['sh', '-c', `mkdir -p /tmp/www/cgi-bin && echo ok > /tmp/www/index.html
cat > /tmp/www/cgi-bin/who <<'CGI'
#!/bin/sh
printf 'Content-Type: text/plain\\r\\n\\r\\n%s %s %s %s\\n' "$VERSION" "$(hostname)" "$(echo "$TOKEN" | sha256sum | cut -c1-12)" "$(nc -w 2 10.213.0.1 6379 </dev/null)"
CGI
chmod +x /tmp/www/cgi-bin/who
exec httpd -f -p 8080 -h /tmp/www`];

integration('placed App: master and two workers', () => {
  let hosts: TestHosts, m: TestHost, w1: TestHost, w2: TestHost, client: { container: string; address: string };
  let dir: string, c: Config, image: string, secretHash: string;
  const token = crypto.randomUUID();
  let log: ReturnType<typeof spyOn>;
  const app = (version: string, more: object = {}): App => appSchema.parse({ name: 'api', image, port: 8080, healthPath: '/',
    memoryMb: 64, cpus: 0.5, stopTimeoutSeconds: 10, drainSeconds: 5, progressDeadlineSeconds: 30, command,
    env: { VERSION: version }, secrets: { TOKEN: { provider: 'vm', key: 'TOKEN' } },
    preDeploy: { command: ['sh', '-c', 'echo migrated $VERSION'] },
    placement: { master: 1, 'worker-1': 1, 'worker-2': 1 }, ...more });
  const sh = (h: { container: string }, script: string) => hosts.exec(h, script);
  const running = async (h: TestHost) => (await sh(h, `docker ps --format '{{.Names}}' | sort`)).trim().split('\n').filter(name => name.startsWith(`two-${server}-`));
  const current = async () => (await sh(m, 'cat /opt/2server/apps/api/current')).trim();
  const route = () => sh(m, 'cat /opt/2server/edge/apps/api.caddy');
  const get = async () => (await sh(client, `curl -sk --max-time 15 --resolve "${hostname}:443:${m.address}" https://${hostname}/cgi-bin/who`)).trim();
  // Who answers over a few requests: version per container.
  const answering = async () => {
    const seen = new Map<string, string>();
    // Caddy picks at random: 12 requests miss one of three replicas in 2 % of the runs.
    // 40 still end well inside the 10 s for which a failing replica is left out.
    for (let i = 0; i < 40; i++) {
      const [version, container, hash, pong] = (await get()).split(' ');
      expect([hash, pong]).toEqual([secretHash, '+PONG']);
      seen.set(container!, version!);
    }
    return { containers: seen.size, versions: [...new Set(seen.values())] };
  };
  // A client that keeps asking until stopped.
  const visit = async (tag: string) => {
    await sh(client, `cat > /tmp/${tag}.sh <<'SH'
while [ ! -e /tmp/stop-${tag} ]; do
  code=$(curl -sk --max-time 15 -o /dev/null -w '%{http_code}' --resolve "${hostname}:443:${m.address}" https://${hostname}/cgi-bin/who) || true
  echo "$(date +%s.%N) $code" >> /tmp/${tag}.log
  sleep 0.1
done
touch /tmp/done-${tag}
SH
setsid bash /tmp/${tag}.sh >/dev/null 2>&1 < /dev/null &`);
    return async () => {
      const out = await sh(client, `touch /tmp/stop-${tag}; until [ -e /tmp/done-${tag} ]; do sleep 0.1; done; cat /tmp/${tag}.log`);
      return out.trim().split('\n').map(line => { const [at, code] = line.split(' '); return { at: Number(at), code: Number(code) }; });
    };
  };
  const part = async (label: string, work: () => Promise<void>) => {
    const began = performance.now();
    await work();
    process.stderr.write(`[placement] ${label}: ${((performance.now() - began) / 1000).toFixed(1)}s\n`);
  };

  beforeAllWithin(async () => {
    log = spyOn(console, 'log').mockImplementation(() => {});
    setVmSecrets({ api: { TOKEN: token } });
    secretHash = new Bun.CryptoHasher('sha256').update(`${token}\n`).digest('hex').slice(0, 12);
    dir = await mkdtemp(join(tmpdir(), 'bb5g-placement-'));
    await local(['sh', '-c', 'docker image inspect busybox:1.37 >/dev/null 2>&1 || docker pull -q busybox:1.37']);
    image = (await local(['docker', 'image', 'inspect', '-f', '{{index .RepoDigests 0}}', 'busybox:1.37'])).trim();
    hosts = await TestHosts.create();
    await part('hosts', async () => {
      [m, w1, w2] = await Promise.all([hosts.start('master', 'debian-13'), hosts.start('worker-1', 'debian-13'), hosts.start('worker-2', 'debian-13')]);
      client = await hosts.neighbour('client', 'debian-13', 3600);
      await hosts.loadImage(m, 'caddy:2.10.2-alpine');
    });
    await part('master setup and link', async () => {
      const base = hosts.config(m, server);
      await setup(base);
      const cidr = '10.213.0.0/24', port = 51820;
      const masterKey = (await ensureLinkHost(base, { address: '10.213.0.1', port, cidr })).publicKey;
      const nodes: ClusterNode[] = [];
      for (const [i, host] of [w1, w2].entries()) {
        const ssh = { kind: 'ssh' as const, host: '127.0.0.1', port: host.port, user: 'root' };
        const address = `10.213.0.${i + 2}`, target = directHost(base, ssh);
        const { publicKey } = await ensureLinkHost(target, { address, port, cidr });
        await sh(host, `mkdir -p /opt/2server
printf '%s' '{"cluster":"${server}","node":"worker-${i + 1}","address":"${address}"}' > /opt/2server/node.json
docker network create edge >/dev/null`);
        await setLinkPeers(target, [{ publicKey: masterKey, address: '10.213.0.1', endpoint: m.address, port }]);
        nodes.push({ name: `worker-${i + 1}`, ssh, address, endpoint: host.address, publicKey });
      }
      await setLinkPeers(base, nodes.map(n => ({ publicKey: n.publicKey, address: n.address, endpoint: n.endpoint, port })));
      for (const n of nodes) await waitForHandshake(directHost(base, n.ssh), '10.213.0.1');
      c = { ...base, cluster: clusterSchema.parse({ cidr, port, endpoint: m.address, publicKey: masterKey, nodes }) };
      // Stands for a service the master exposes to workers (cluster-nodes' `expose`).
      await sh(m, `docker run -d --name exposed --network edge -p 10.213.0.1:6379:6379 busybox:1.37 nc -lk -p 6379 -e echo +PONG >/dev/null`);
    });
  }, 1_200_000);
  afterAllWithin(async () => {
    log?.mockRestore();
    setVmSecrets();
    await hosts?.remove();
    if (dir) await rm(dir, { recursive: true, force: true });
  }, 180_000);

  test('AC5 the first deploy serves from all three nodes and leaves no env file behind', async () => {
    await part('first deploy', async () => {
      await deployApp(c, app('v1'));
      await local(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${hostname}`,
        '-addext', `subjectAltName=DNS:${hostname}`, '-keyout', 'key.pem', '-out', 'cert.pem'], dir);
      const domain = domainSchema.parse({ name: 'api', zone: 'example.test', hosts: [hostname], upstream: { kind: 'import', name: 'up_two_api' } });
      await installDomains({ ...c, domains: [domain] }, { api: { cert: await Bun.file(join(dir, 'cert.pem')).text(), key: await Bun.file(join(dir, 'key.pem')).text() } });
      expect(await current()).toBe('blue');
      for (const h of [m, w1, w2]) expect(await running(h)).toContain(`two-${server}-api-blue`);
      expect(await answering()).toEqual({ containers: 3, versions: ['v1'] });
      expect(await route()).toMatch(/reverse_proxy two-bb5g-api-blue:8080 10\.213\.0\.2:20000 10\.213\.0\.3:20001 \{/);
      expect(JSON.parse(await sh(m, 'cat /opt/2server/apps/api/blue.nodes.json'))).toEqual({ 'worker-1': [20000], 'worker-2': [20001] });
      for (const h of [w1, w2]) expect((await sh(h, 'ls -A /run/2server')).trim()).toBe('');
      expect((await sh(m, 'cat /opt/2server/apps/api/releases/*/pre-deploy.log')).trim()).toBe('migrated v1');
    });
  }, 600_000);

  test('AC5 a second release drops no request, and rollback returns to the first', async () => {
    await part('second release', async () => {
      const stop = await visit('release');
      await deployApp(c, app('v2'));
      await Bun.sleep(9000); // past the drain
      const visits = await stop();
      expect(visits.length).toBeGreaterThan(10);
      expect(visits.filter(v => v.code !== 200)).toEqual([]);
      expect(await current()).toBe('green');
      expect(await answering()).toEqual({ containers: 3, versions: ['v2'] });
      for (const h of [m, w1, w2]) expect(await running(h)).not.toContain(`two-${server}-api-blue`);
    });
    await part('rollback', async () => {
      const stop = await visit('rollback');
      const prior = await rollbackApp(c, app('v2'));
      await Bun.sleep(9000);
      expect((await stop()).filter(v => v.code !== 200)).toEqual([]);
      expect([prior.env.VERSION, prior.replicas, prior.placement]).toEqual(['v1', 1, { master: 1, 'worker-1': 1, 'worker-2': 1 }]);
      expect(await current()).toBe('blue');
      expect(await answering()).toEqual({ containers: 3, versions: ['v1'] });
    });
  }, 600_000);

  test('a candidate that is unhealthy on one worker changes no traffic', async () => {
    await part('unhealthy candidate', async () => {
      // Only that host's own probe fails: traffic from the tunnel is forwarded, not sent by the host.
      await sh(w2, 'iptables -I OUTPUT -p tcp --dport 8080 -j DROP');
      const before = await route();
      await expect(deployApp(c, app('v3'))).rejects.toMatchObject({ code: 'E_ROLLOUT_UNHEALTHY',
        message: expect.stringContaining('api on worker-2 did not pass /') });
      await sh(w2, 'iptables -D OUTPUT -p tcp --dport 8080 -j DROP');
      expect(await route()).toBe(before);
      expect(await current()).toBe('blue');
      for (const h of [m, w1, w2]) expect((await sh(h, `docker ps -a --format '{{.Names}}'`))).not.toContain('api-green');
      expect(await answering()).toEqual({ containers: 3, versions: ['v1'] });
    });
  }, 600_000);

  test('a worker App runs on a node without publishing a port', async () => {
    await part('worker App', async () => {
      const job = appSchema.parse({ name: 'job', kind: 'worker', image, port: 8080, memoryMb: 64, cpus: 0.5, stopTimeoutSeconds: 10,
        command: ['sleep', '3600'], healthCheck: { command: ['true'], intervalSeconds: 5 }, placement: { 'worker-1': 2 } });
      await deployApp(c, job);
      await deployApp(c, job);
      expect((await running(w1)).filter(n => n.includes('-job-'))).toEqual(['two-bb5g-job-green', 'two-bb5g-job-green-2']);
      expect((await running(m)).filter(n => n.includes('-job-'))).toEqual([]);
      expect((await sh(w1, 'docker port two-bb5g-job-green')).trim()).toBe('');
      await retireApp(c, job);
      expect(await sh(w1, `docker ps -a --format '{{.Names}}'`)).not.toContain('-job-');
    });
  }, 600_000);

  test('AC6 a worker that dies leaves traffic on the others', async () => {
    await part('dead worker', async () => {
      const stop = await visit('dead');
      await Bun.sleep(3000);
      const killed = Number(await sh(client, 'date +%s.%N'));
      await local(['docker', 'kill', w2.container]);
      await Bun.sleep(30_000);
      const visits = await stop();
      const after = visits.filter(v => v.at > killed + 10);
      const failed = visits.filter(v => v.code !== 200);
      process.stderr.write(`[placement] dead worker: ${visits.length} requests, ${failed.length} failed (${failed.map(v => `${v.code}@${(v.at - killed).toFixed(1)}s`).join(' ')})\n`);
      expect(after.length).toBeGreaterThan(20);
      expect(after.filter(v => v.code !== 200)).toEqual([]);
      expect(await answering()).toEqual({ containers: 2, versions: ['v1'] });
    });
  }, 600_000);

  test('AC6 a dead node stops a deploy before any change and can be dropped', async () => {
    await part('node missing', async () => {
      const before = [await route(), await current(), (await running(m)).join(), (await running(w1)).join()];
      await expect(deployApp(c, app('v4'))).rejects.toMatchObject({ code: 'E_NODE_UNREACHABLE', message: 'worker-2 does not answer; nothing was changed' });
      expect([await route(), await current(), (await running(m)).join(), (await running(w1)).join()]).toEqual(before);
      const logs = await placedLogs(c, app('v1'), 5);
      expect(logs).toContain(`== worker-1 two-${server}-api-blue ==`);
      expect(logs).toContain('== worker-2 ==\nno logs');
      await relocateReplicas(c, app('v1'), c.cluster!.nodes[1]!);
      expect(await route()).not.toContain('10.213.0.3');
      expect(await answering()).toEqual({ containers: 2, versions: ['v1'] });
    });
  }, 600_000);

  test('a replaced node gets the serving and the parked release, then master only drains it', async () => {
    const two = { placement: { master: 1, 'worker-1': 1 } };
    const [first] = c.cluster!.nodes;
    // The dead worker-2 host comes back as the new host of worker-1, at the next address.
    const replacement: ClusterNode = { ...c.cluster!.nodes[1]!, name: 'worker-1', address: '10.213.0.4' };
    await part('new host', async () => {
      await local(['docker', 'start', w2.container]);
      const target = directHost(c, replacement.ssh);
      for (let i = 0; ; i++) {
        try { await sh(w2, 'docker info >/dev/null'); await removeLink(target); break; }
        catch (error) { if (i > 30) throw error; await Bun.sleep(2000); }
      }
      replacement.publicKey = (await ensureLinkHost(target, { address: replacement.address, port: c.cluster!.port, cidr: c.cluster!.cidr })).publicKey;
      await sh(w2, `printf '%s' '{"cluster":"${server}","node":"worker-1","address":"10.213.0.4"}' > /opt/2server/node.json`);
      await setLinkPeers(target, [{ publicKey: c.cluster!.publicKey, address: '10.213.0.1', endpoint: m.address, port: c.cluster!.port }]);
      await setLinkPeers(c, [first!, replacement].map(n => ({ publicKey: n.publicKey, address: n.address, endpoint: n.endpoint, port: c.cluster!.port })));
      await waitForHandshake(target, '10.213.0.1');
    });
    await part('replace', async () => {
      c = { ...c, cluster: { ...c.cluster!, nodes: [first!] } };
      await deployApp(c, app('v4', two));
      await Bun.sleep(9000);
      const stop = await visit('replace');
      await relocateReplicas(c, app('v4', two), first!, replacement);
      await Bun.sleep(3000);
      expect((await stop()).filter(v => v.code !== 200)).toEqual([]);
      c = { ...c, cluster: { ...c.cluster!, nodes: [replacement] } };
      expect(await route()).toContain('10.213.0.4:');
      expect(await route()).not.toContain('10.213.0.2:');
      expect(await answering()).toEqual({ containers: 2, versions: ['v4'] });
      // The old replica had its drain time for open requests; then it goes by itself.
      const old = async () => (await running(w1)).filter(n => n.includes('-api-'));
      for (let i = 0; i < 20 && (await old()).length; i++) await Bun.sleep(1000);
      expect(await old()).toEqual([]);
      expect((await sh(w2, `docker inspect -f '{{.State.Status}}' two-${server}-api-blue`)).trim()).toBe('created');
    });
    await part('rollback on the new host', async () => {
      await rollbackApp(c, app('v4', two));
      await Bun.sleep(9000);
      expect(await answering()).toEqual({ containers: 2, versions: ['v1'] });
    });
    await part('master only', async () => {
      await deployApp(c, app('v5', { placement: { master: 1 } }));
      await Bun.sleep(9000);
      expect(await answering()).toEqual({ containers: 1, versions: ['v5'] });
      expect((await running(w2)).filter(n => n.includes('-api-'))).toEqual([]);
      await installDomains({ ...c, domains: [] }, {});
      await retireApp({ ...c, domains: [] }, app('v5', { placement: { master: 1 } }));
      for (const h of [m, w2]) expect(await sh(h, `docker ps -a --format '{{.Names}}'`)).not.toContain('-api-');
      expect((await sh(m, 'cat /opt/2server/apps/ports.json')).trim()).toBe('{}');
    });
  }, 900_000);
});
