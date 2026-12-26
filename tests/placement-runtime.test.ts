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

  // One replica of three is made slow or broken: on the master by a marker in its own
  // volume; on a worker, which mounts none, by a ticket the second to ask gets.
  const prepared = `mark=$(nc -w 2 ticket 9000 </dev/null 2>/dev/null)
[ -f /data/slow ] && mark=slow
[ -f /data/broken ] && mark=broken
case "$mark" in broken) echo broken replica; exec sleep 3600;; slow) sleep 15;; esac
mkdir -p /tmp/www && echo ok > /tmp/www/index.html && exec httpd -f -p 8080 -h /tmp/www`;
  const batch = (more: object = {}): App => appSchema.parse({ name: 'batch', image, port: 8080, healthPath: '/', memoryMb: 64, cpus: 0.25,
    stopTimeoutSeconds: 10, drainSeconds: 2, progressDeadlineSeconds: 30, command: ['sh', '-c', prepared],
    volumeMounts: [{ name: 'data', mountPath: '/data' }], replicas: 3, ...more });
  const volume = (color: string) => `two-${server}-batch-data-${color}-2`;
  const dropMarker = (color: string) => sh(m, `docker volume inspect ${volume(color)} >/dev/null 2>&1 || exit 0
docker run --rm -v ${volume(color)}:/data ${image} rm -f /data/slow /data/broken`);
  const names = (color: string) => ['', '-2', '-3'].map(suffix => `two-${server}-batch-${color}${suffix}`);
  // Container start times in seconds, by replica.
  const startedAt = async (h: TestHost, color: string) =>
    (await sh(h, names(color).map(n => `date -d "$(docker inspect -f '{{.State.StartedAt}}' ${n})" +%s.%N`).join('\n'))).trim().split('\n').map(Number);
  const switchedAt = async () => Number(await sh(m, 'stat -c %.Y /opt/2server/edge/apps/batch.caddy'));
  // The route, the serving colour and its containers. The parked colour is not
  // compared: the next release removes it before it starts anything.
  const batchState = async (serving: string) => [await sh(m, 'cat /opt/2server/edge/apps/batch.caddy /opt/2server/apps/batch/current'),
    ...await Promise.all([m, w1].map(h => sh(h, `docker ps -a --format '{{.Names}} {{.State}}' | grep -- -batch-${serving} | sort || true`)))];
  // Both ways a node starts replicas: the master's own rollout, and a placed one.
  const rollouts = [
    { label: 'master alone', slow: 'blue', broken: 'green', app: () => batch(), host: () => m,
      mark: (color: string, mark: 'slow' | 'broken') => sh(m, `docker volume create --label io.2server.owner=${server} --label io.2server.app=batch ${volume(color)} >/dev/null
docker run --rm -v ${volume(color)}:/data ${image} touch /data/${mark}`) },
    { label: 'on a worker', slow: 'green', broken: 'blue', host: () => w1,
      app: () => batch({ replicas: 1, volumeMounts: [], placement: { master: 1, 'worker-1': 3 } }),
      mark: (_color: string, mark: 'slow' | 'broken') => sh(w1, `docker rm -f ticket >/dev/null 2>&1 || true
docker run -d --name ticket --network edge ${image} nc -lk -p 9000 -e sh -c 'mkdir /tmp/1 2>/dev/null && exit; mkdir /tmp/2 2>/dev/null && echo ${mark}' >/dev/null`) },
  ];

  for (const { label, slow, broken, app: released, host, mark } of rollouts) {
    test(`${label}: the second and third replica start together, and a slow one gets no traffic until it answers`, async () => {
      await part(`${label} slow replica`, async () => {
        await mark(slow, 'slow');
        await deployApp(c, released());
        const started = await startedAt(host(), slow);
        // One after another, a later replica would have started after the slow one answered.
        expect(Math.max(...started) - Math.min(...started)).toBeLessThan(10);
        const late = Number(await sh(host(), `docker ps -q --filter name=-batch-${slow} | xargs docker inspect -f '{{.State.StartedAt}}' | sort | tail -1 | xargs -I@ date -d @ +%s.%N`));
        expect(await switchedAt()).toBeGreaterThan(late + 10);
        const [route] = await batchState(slow);
        if (host() === m) for (const name of names(slow)) expect(route).toContain(`${name}:8080`);
        else expect(route!.match(/10\.213\.0\.2:\d+/g)).toHaveLength(3);
        for (const name of names(slow)) expect(await sh(host(), `docker exec ${name} wget -qO- http://127.0.0.1:8080/`)).toBe('ok\n');
        await dropMarker(slow);
      });
    }, 600_000);

    test(`${label}: one broken replica of three changes no traffic and leaves no candidate`, async () => {
      await part(`${label} broken replica`, async () => {
        await mark(broken, 'broken');
        const before = await batchState(slow), began = performance.now();
        const error = await deployApp(c, released()).then(() => undefined, (e: Error & { code?: string }) => e);
        expect(error?.code).toBe('E_ROLLOUT_UNHEALTHY');
        // One candidate is reported: the broken one.
        expect(error!.message.match(/container running/g)).toHaveLength(1);
        expect(error!.message).toContain('broken replica');
        // Its own 30 s deadline, not one after another.
        expect(performance.now() - began).toBeLessThan(75_000);
        expect(await batchState(slow)).toEqual(before);
        for (const h of [m, w1]) expect(await sh(h, `docker ps -a --format '{{.Names}}'`)).not.toContain(`-batch-${broken}`);
        await dropMarker(broken);
      });
    }, 600_000);
  }

  test('the batch App is retired', async () => {
    await retireApp(c, rollouts[1]!.app());
    for (const h of [m, w1]) expect(await sh(h, `docker ps -a --format '{{.Names}}'`)).not.toContain('-batch-');
  }, 600_000);

  test('a worker App on the master stops every old replica before it starts a new one', async () => {
    await part('worker order', async () => {
      const job = appSchema.parse({ name: 'order', kind: 'worker', image, port: 8080, memoryMb: 64, cpus: 0.25, stopTimeoutSeconds: 10,
        replicas: 3, command: ['sleep', '3600'], healthCheck: { command: ['true'], intervalSeconds: 2 } });
      const at = async (field: string, color: string) => (await sh(m, ['', '-2', '-3'].map(suffix =>
        `date -d "$(docker inspect -f '{{.State.${field}}}' two-${server}-order-${color}${suffix})" +%s.%N`).join('\n'))).trim().split('\n').map(Number);
      await deployApp(c, job);
      await deployApp(c, job);
      expect(Math.max(...await at('FinishedAt', 'blue'))).toBeLessThan(Math.min(...await at('StartedAt', 'green')));
      await retireApp(c, job);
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
    // `isolated` while the parked release still has worker replicas takes the placed
    // rollout and rollback, with the network steps inside them.
    await part('isolated on the master', async () => {
      const isolated = app('v6', { placement: { master: 1 }, isolated: true });
      const alone = async () => {
        const [version, container, , pong] = (await get()).split(' ');
        expect(`${version} ${pong ?? ''}`).toBe('v6 '); // the cluster address is closed to it
        const name = `two-${server}-api-${await current()}`;
        expect(Object.keys(JSON.parse(await sh(m, `docker inspect -f '{{json .NetworkSettings.Networks}}' ${name}`)))).toEqual([`two-${server}-api-net`]);
        expect(container).toBeTruthy();
      };
      await deployApp(c, isolated);
      await Bun.sleep(9000);
      await alone();
      const prior = await rollbackApp(c, isolated);
      await Bun.sleep(9000);
      expect(await answering()).toEqual({ containers: 2, versions: ['v1'] });
      expect((await rollbackApp(c, prior)).isolated).toBe(true);
      await Bun.sleep(9000);
      await alone();
      // Back to the worker release, where the rest of this test starts from.
      await rollbackApp(c, isolated);
      await Bun.sleep(9000);
      expect(await answering()).toEqual({ containers: 2, versions: ['v1'] });
    });
    await part('master only', async () => {
      await deployApp(c, app('v5', { placement: { master: 1 } }));
      await Bun.sleep(9000);
      expect(await answering()).toEqual({ containers: 1, versions: ['v5'] });
      expect((await running(w2)).filter(n => n.includes('-api-'))).toEqual([]);
      // Neither colour has worker replicas any more, so no port stays reserved.
      await deployApp(c, app('v5', { placement: { master: 1 } }));
      expect((await sh(m, 'cat /opt/2server/apps/ports.json')).trim()).toBe('{}');
      await installDomains({ ...c, domains: [] }, {});
      await retireApp({ ...c, domains: [] }, app('v5', { placement: { master: 1 } }));
      for (const h of [m, w2]) expect(await sh(h, `docker ps -a --format '{{.Names}}'`)).not.toContain('-api-');
      expect((await sh(m, 'cat /opt/2server/apps/ports.json')).trim()).toBe('{}');
    });
  }, 900_000);
});
