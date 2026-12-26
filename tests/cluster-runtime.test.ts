// Worker nodes on real hosts, through the real CLI. DOCKER_TESTS=1 runs it.
// It needs placed Apps (worker-rollout), so it runs on an integrated tree.
import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Config } from '../src/modules/config/application/config';
import { acquire, fetchSnapshot, release, storeSnapshot } from '../src/modules/control/application/snapshot';
import { domainSchema } from '../src/modules/domains/domain/schema';
import { installDomains } from '../src/modules/domains/infrastructure/edge';
import type { DnsRecord } from './fixtures/host/move-cli';
import { afterAllWithin, beforeAllWithin } from './fixtures/host/hooks';
import { type TestHost, TestHosts } from './fixtures/host/hosts';
import { cli, envFile, local, operatorEnv, type Run } from './fixtures/host/move-server';

const integration = process.env.DOCKER_TESTS === '1' && process.env.HOST_TESTS !== '0' ? describe : describe.skip;
const moveCli = resolve(import.meta.dir, 'fixtures/host/move-cli.ts');
const server = 'eueo', hostname = 'api.example.test', published = '0.2.39';

// Each answer names its container and what Redis, reached through the binding, said.
const command = ['sh', '-c', `mkdir -p /tmp/www/cgi-bin && echo ok > /tmp/www/index.html
cat > /tmp/www/cgi-bin/who <<'CGI'
#!/bin/sh
u=\${REDIS_URL#*://}; pass=\${u#*:}; pass=\${pass%@*}; at=\${u#*@}; at=\${at%%/*}
printf 'Content-Type: text/plain\\r\\n\\r\\n%s %s\\n' "$(hostname)" "$(printf 'AUTH %s\\r\\nPING\\r\\nQUIT\\r\\n' "$pass" | nc -w 2 \${at%:*} \${at#*:} | tr -d '\\r' | tr '\\n' ,)"
CGI
chmod +x /tmp/www/cgi-bin/who
exec httpd -f -p 8080 -h /tmp/www`];
const doc = (kind: string, name: string, more: object) => ({ apiVersion: '2server.app/v1', kind, metadata: { name }, ...more });
const refs = (...keys: string[]) => Object.fromEntries(keys.map(key => [key, { provider: 'vm', key }]));
const redisDoc = (expose: boolean) => doc('Extension', 'redis', { template: 'redis', ...(expose ? { expose: { cluster: 6379 } } : {}),
  spec: { image: 'redis:8.2-alpine', passwordEnv: 'REDIS_PASSWORD', memoryMb: 128, maxmemoryMb: 32, cpus: 0.5 },
  secrets: refs('REDIS_PASSWORD') });
const appDoc = (name: string, more: object) => doc('App', name, { spec: { image: 'busybox:1.37', port: 8080, healthPath: '/', memoryMb: 64,
  cpus: 0.3, stopTimeoutSeconds: 10, drainSeconds: 3, progressDeadlineSeconds: 60, command, bindings: { REDIS_URL: { app: 'redis', output: 'url' } }, ...more } });

const passwords = ['POSTGRES_PASSWORD', 'POSTGRES_ADMIN_PASSWORD', 'POSTGRES_MIGRATION_PASSWORD'];
const postgresDoc = doc('Extension', 'postgres', { template: 'postgres', expose: { cluster: 5432 }, secrets: refs(...passwords),
  spec: { image: 'postgres:18.6-bookworm', passwordEnv: passwords[0], adminPasswordEnv: passwords[1], migrationPasswordEnv: passwords[2], memoryMb: 256, cpus: 1 } });
// Healthy only once this node wrote its name to Postgres through the binding.
const jobsDoc = (placement: object) => doc('App', 'jobs', { spec: { kind: 'worker', port: 8080, image: 'postgres:18.6-bookworm', memoryMb: 64, cpus: 0.3, stopTimeoutSeconds: 10,
  progressDeadlineSeconds: 90, command: ['sh', '-c', `trap 'exit 0' TERM
until psql "$DATABASE_URL" -qc "insert into visits values ('$(hostname)')"; do sleep 1; done; touch /tmp/ok
while :; do sleep 1 & wait $!; done`], healthCheck: { command: ['test', '-e', '/tmp/ok'], intervalSeconds: 10, timeoutSeconds: 5, startPeriodSeconds: 10 },
  placement, bindings: { DATABASE_URL: { app: 'postgres', output: 'appUrl' } } } });

integration('worker nodes on real hosts', () => {
  const password = crypto.randomUUID().replaceAll('-', '');
  let hosts: TestHosts, master: TestHost, w1: TestHost, w2: TestHost, spare: TestHost, fresh: TestHost;
  let client: { container: string; address: string };
  let dir: string, env: Record<string, string | undefined>, dnsFile: string, dnsFail: string, serving: TestHost;

  const sh = (h: { container: string }, script: string) => hosts.exec(h, script);
  const run = (args: string[], extra: Record<string, string> = {}) => cli(moveCli, dir, { ...env, ...extra }, args);
  const ok = async (args: string[]): Promise<Run> => {
    const result = await run(args);
    expect({ args, code: result.code, err: result.code === 0 ? '' : result.err.slice(-3000) + result.out.slice(-1500) }).toEqual({ args, code: 0, err: '' });
    return result;
  };
  const nodeFile = async (name: string, h: TestHost) => {
    const c = hosts.config(h, server);
    await writeFile(join(dir, `${name}.json`), JSON.stringify({ ssh: c.ssh, originIp: c.originIp }));
    return `${name}.json`;
  };
  const get = async () => (await sh(client, `curl -sk --max-time 15 --resolve "${hostname}:443:${serving.address}" https://${hostname}/cgi-bin/who`)).trim();
  // Over several requests: how many containers answer, and that each reached Redis.
  const containers = async () => {
    const seen = new Set<string>();
    // Caddy picks a replica at random: 12 answers miss one of three in 2% of the counts.
    for (let i = 0; i < 40; i++) {
      const [container, redis] = (await get()).split(' ');
      expect(redis).toContain('+PONG');
      seen.add(container!);
    }
    return seen.size;
  };
  // A client that keeps asking until stopped; returns the codes that were not 200.
  const visit = async (tag: string) => {
    await sh(client, `cat > /tmp/${tag}.sh <<'SH'
while [ ! -e /tmp/stop-${tag} ]; do
  curl -sk --max-time 15 -o /dev/null -w '%{http_code}\\n' --resolve "${hostname}:443:${serving.address}" https://${hostname}/cgi-bin/who >> /tmp/${tag}.log || true
  sleep 0.2
done
touch /tmp/done-${tag}
SH
setsid bash /tmp/${tag}.sh >/dev/null 2>&1 < /dev/null &`);
    return async () => {
      const codes = (await sh(client, `touch /tmp/stop-${tag}; until [ -e /tmp/done-${tag} ]; do sleep 0.1; done; cat /tmp/${tag}.log`)).trim().split('\n');
      return { requests: codes.length, failed: codes.filter(c => c !== '200') };
    };
  };
  const psql = (query: string) => sh(serving, `docker exec two-${server}-postgres psql -X -U two_admin -d app -v ON_ERROR_STOP=1 -Atc ${JSON.stringify(query)}`);
  const visits = async () => Number((await psql('select count(*) from visits')).trim());
  const nodes = async () => (await ok(['node', 'status', '--json'])).json.data.nodes as { name: string; state?: string; problem?: string }[];
  const reaches = async (address: string, port: number) =>
    (await sh(client, `timeout 3 bash -c 'exec 3<>/dev/tcp/${address}/${port}' 2>/dev/null && echo open || echo closed`)).trim();
  const part = async (label: string, work: () => Promise<void>) => {
    const began = performance.now();
    try { await work(); }
    finally { process.stderr.write(`[cluster] ${label}: ${((performance.now() - began) / 1000).toFixed(1)}s\n`); }
  };

  beforeAllWithin(async () => {
    await part('hosts and master', async () => {
      dir = await mkdtemp(join(tmpdir(), 'eueo-cluster-'));
      hosts = await TestHosts.create();
      [master, w1, w2, spare, fresh] = await Promise.all(['master', 'worker-1', 'worker-2', 'spare', 'new'].map(n => hosts.start(n, 'debian-13')));
      serving = master;
      client = await hosts.neighbour('client', 'debian-13', 3600);
      await Promise.all([master, fresh].map(h => hosts.loadImage(h, 'caddy:2.10.2-alpine')));
      await Promise.all([master, w1, w2, spare, fresh].map(h => hosts.loadImage(h, 'postgres:18.6-bookworm')));
      [dnsFile, dnsFail] = [join(dir, 'dns.json'), join(dir, 'dns.fail')];
      const records: DnsRecord[] = [{ id: 'owned', name: hostname, type: 'A', content: master.address, comment: `2server:${server}:api` }];
      await writeFile(dnsFile, JSON.stringify(records));
      await mkdir(join(dir, 'home'));
      env = operatorEnv(join(dir, 'home'), { MOVE_DNS: dnsFile, MOVE_CLIENT: client.container, MOVE_DNS_FAIL: dnsFail });
      await writeFile(join(dir, 'server.json'), JSON.stringify(hosts.config(master, server)));
      await ok(['server', 'bootstrap', '-f', 'server.json', '--apply']);
      await ok(['secret', 'set', '--app', 'redis', '--env-file', await envFile(dir, 'redis.env', { REDIS_PASSWORD: password }), '--apply']);
      await writeFile(join(dir, 'redis.yaml'), JSON.stringify(redisDoc(false)));
      await ok(['deploy', '-f', 'redis.yaml', '--apply']);
    });
  }, 1_500_000);
  afterAllWithin(async () => {
    await hosts?.remove();
    if (dir) await rm(dir, { recursive: true, force: true });
  }, 180_000);

  test('AC5b one command with preview adds a worker; a closed UDP port fails and a rerun repairs it', async () => {
    await part('node add', async () => {
      const file = await nodeFile('worker-1', w1);
      const before = await sh(w1, 'ls /opt/2server /etc/wireguard 2>/dev/null || true');
      expect((await ok(['node', 'add', 'worker-1', '--to', file])).out).toContain('Nothing changed');
      expect(await sh(w1, 'ls /opt/2server /etc/wireguard 2>/dev/null || true')).toBe(before);
      await sh(master, 'iptables -I INPUT -p udp --dport 51820 -j DROP');
      const down = await run(['node', 'add', 'worker-1', '--to', file, '--apply', '--json']);
      expect([down.code, down.json?.error?.code]).toEqual([1, 'E_LINK_DOWN']);
      expect((await ok(['node', 'list', '--json'])).json.data.nodes).toEqual([]);
      await sh(master, 'iptables -D INPUT -p udp --dport 51820 -j DROP');
      await ok(['node', 'add', 'worker-1', '--to', file, '--apply']);
      await ok(['node', 'add', 'worker-2', '--to', await nodeFile('worker-2', w2), '--apply']);
      expect((await nodes()).map(n => n.name)).toEqual(['master', 'worker-1', 'worker-2']);
      expect((await sh(w1, 'cat /opt/2server/node.json')).trim()).toContain('"worker-1"');
      // A worker is not an empty host to set up as a server of its own.
      await writeFile(join(dir, 'other.json'), JSON.stringify(hosts.config(w1, 'other')));
      expect((await run(['server', 'bootstrap', '-f', 'other.json', '--apply'])).code).not.toBe(0);
      expect((await sh(w1, 'ls /opt/2server/edge/owner 2>/dev/null || true')).trim()).toBe('');
    });
  }, 900_000);

  test('AC8 the published CLI refuses the cluster and changes nothing', async () => {
    await part(`${published}`, async () => {
      const old = join(dir, 'published');
      await mkdir(old);
      await local(['npm', 'pack', '--silent', `@2server/cli@${published}`], old);
      await local(['tar', '-xzf', `2server-cli-${published}.tgz`], old);
      await symlink(resolve(import.meta.dir, '../node_modules'), join(old, 'package/node_modules'));
      const current = () => sh(master, 'readlink /opt/2server/control/current');
      const before = await current();
      const flags = ['--ssh', 'root@127.0.0.1', '--port', String(master.port)];
      const result = await cli(join(old, 'package/src/cli.ts'), dir, env, ['deploy', '-f', 'redis.yaml', '--apply', ...flags]);
      expect([result.code, result.err]).toEqual([1, expect.stringContaining('newer 2server CLI')]);
      expect(await current()).toBe(before);
    });
  }, 300_000);

  test('AC5b an App on a worker reaches Redis over the link and the port is closed to everyone else', async () => {
    await part('expose and placed App', async () => {
      await writeFile(join(dir, 'api.yaml'), JSON.stringify(appDoc('api', { placement: { master: 1, 'worker-1': 1, 'worker-2': 1 } })));
      const refused = await run(['deploy', '-f', 'api.yaml', '--apply']);
      expect([refused.code, refused.err]).toEqual([2, expect.stringContaining('E_NOT_EXPOSED')]);
      await writeFile(join(dir, 'redis.yaml'), JSON.stringify(redisDoc(true)));
      expect((await ok(['deploy', '-f', 'redis.yaml'])).out).toContain('10.213.0.1');
      await ok(['deploy', '-f', 'redis.yaml', '--apply']);
      await ok(['deploy', '-f', 'api.yaml', '--apply']);
      await local(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${hostname}`,
        '-addext', `subjectAltName=DNS:${hostname}`, '-keyout', 'key.pem', '-out', 'cert.pem'], dir);
      // The Domain needs Cloudflare, so it is published and installed with the product's own functions.
      const config = hosts.config(master, server);
      const domain = domainSchema.parse({ name: 'api', zone: 'example.test', hosts: [hostname], upstream: { kind: 'import', name: 'up_two_api' } });
      const token = await acquire(config, 'fixture domain');
      let next: Config;
      try {
        const snapshot = await fetchSnapshot(config);
        next = { ...snapshot.config, domains: [domain] };
        await storeSnapshot(config, { ...snapshot, env: { ...snapshot.env, CLOUDFLARE_API_TOKEN: 'fake-cloudflare-token' }, revision: crypto.randomUUID(), config: next }, token, snapshot.revision);
      } finally { await release(config, token); }
      await installDomains({ ...next, ssh: config.ssh }, { api: { cert: await Bun.file(join(dir, 'cert.pem')).text(), key: await Bun.file(join(dir, 'key.pem')).text() } });
      expect(await containers()).toBe(3);
      expect(await reaches(master.address, 6379)).toBe('closed');
      // A neighbour that routes the cluster network through the master is dropped too.
      await sh(client, `ip route add 10.213.0.1/32 via ${master.address}`);
      expect(await reaches('10.213.0.1', 6379)).toBe('closed');
      // Neither the link's own port nor an exposed one is a public listener.
      const audit = (await ok(['server', 'harden', '-f', 'server.json'])).out;
      const { publicListeners } = JSON.parse(audit.slice(0, audit.lastIndexOf('}') + 1)).report;
      expect(publicListeners).toBeArray();
      expect(publicListeners.filter((l: string) => /51820|6379/.test(l))).toEqual([]);
    });
  }, 900_000);

  test('AC6b status names a dead node and the Apps affected, in text and JSON', async () => {
    await part('dead node', async () => {
      await local(['docker', 'stop', '-t', '5', w2.container]);
      try {
        const text = await ok(['node', 'status']);
        expect(text.out).toContain('worker-2 does not answer over SSH');
        expect(text.out).toContain('api keeps serving');
        const json = (await ok(['node', 'status', 'worker-2', '--json'])).json;
        expect(json.data.nodes).toMatchObject([{ name: 'worker-2', problem: 'unreachable', apps: [{ name: 'api' }] }]);
        expect(await containers()).toBe(2);
      } finally { await hosts.restart(w2); }
      const began = Date.now();
      let seen = 0;
      while ((seen = await containers()) < 3 && Date.now() - began < 90_000) await Bun.sleep(2000);
      process.stderr.write(`[cluster] rebooted worker serves again: ${seen === 3} after ${((Date.now() - began) / 1000).toFixed(0)}s\n`);
      if (seen < 3) process.stderr.write(await sh(w2, 'docker ps -a --format "{{.Names}} {{.Status}}"; wg show two0; ip -4 addr show two0; ss -ltn; systemctl --failed --no-legend || true'));
      expect(seen).toBe(3);
    });
  }, 600_000);

  test('AC7 the last replica is refused; removing a worker does not interrupt what runs elsewhere', async () => {
    await part('remove', async () => {
      await writeFile(join(dir, 'only.yaml'), JSON.stringify(appDoc('only', { placement: { 'worker-2': 1 } })));
      await ok(['deploy', '-f', 'only.yaml', '--apply']);
      const refused = await run(['node', 'remove', 'worker-2', '--apply', '--json']);
      expect([refused.code, refused.json?.error?.code, refused.json?.error?.details?.apps]).toEqual([3, 'E_LAST_REPLICA', ['only']]);
      // A replica that placement names but that does not run is no reason to go on.
      await writeFile(join(dir, 'only.yaml'), JSON.stringify(appDoc('only', { placement: { 'worker-1': 1, 'worker-2': 1 } })));
      await ok(['deploy', '-f', 'only.yaml', '--apply']);
      await sh(w1, `docker stop $(docker ps -q --filter label=io.2server.app=only)`);
      const dead = await run(['node', 'remove', 'worker-2', '--apply', '--json']);
      expect([dead.code, dead.json?.error?.code, dead.json?.error?.details?.apps]).toEqual([3, 'E_LAST_REPLICA', ['only']]);
      await ok(['delete', 'app', 'only', '--apply']);
      const stop = await visit('remove');
      await ok(['node', 'remove', 'worker-2', '--apply']);
      const seen = await stop();
      expect(seen.requests).toBeGreaterThan(5);
      expect(seen.failed).toEqual([]);
      expect(await containers()).toBe(2);
      expect((await sh(w2, `docker ps -q --filter label=io.2server.owner=${server}; ls /opt/2server/node.json 2>/dev/null || true`)).trim()).toBe('');
      expect((await sh(master, 'wg show two0 peers')).trim().split('\n')).toHaveLength(1);
    });
  }, 900_000);

  test('AC7 replacing a worker does not interrupt the App', async () => {
    await part('replace', async () => {
      const stop = await visit('replace');
      await ok(['node', 'replace', 'worker-1', '--to', await nodeFile('spare', spare), '--apply']);
      const seen = await stop();
      expect(seen.requests).toBeGreaterThan(5);
      expect(seen.failed).toEqual([]);
      expect(await containers()).toBe(2);
      expect((await sh(spare, `docker ps --format '{{.Names}}'`)).trim()).toContain(`two-${server}-api`);
      expect((await sh(w1, `docker ps -q --filter label=io.2server.owner=${server}`)).trim()).toBe('');
    });
  }, 900_000);

  test('a dead worker is replaced: Apps with Postgres and Redis bindings run on the new host', async () => {
    await part('kill and replace', async () => {
      await ok(['secret', 'set', '--app', 'postgres', '--env-file', await envFile(dir, 'postgres.env',
        Object.fromEntries(passwords.map(key => [key, crypto.randomUUID().replaceAll('-', '')]))), '--apply']);
      await writeFile(join(dir, 'postgres.yaml'), JSON.stringify(postgresDoc));
      await ok(['deploy', '-f', 'postgres.yaml', '--apply']);
      await psql('create table visits(host text); grant all on visits to public');
      // A removed worker can join again.
      await ok(['node', 'add', 'worker-2', '--to', await nodeFile('worker-2', w2), '--apply']);
      await ok(['deploy', '-f', 'api.yaml', '--apply']);
      await writeFile(join(dir, 'jobs.yaml'), JSON.stringify(jobsDoc({ 'worker-1': 1, 'worker-2': 1 })));
      await ok(['deploy', '-f', 'jobs.yaml', '--apply']);
      expect(await visits()).toBe(2);
      expect(await containers()).toBe(3);

      await local(['docker', 'kill', w2.container]);
      // The first host of worker-1 was cleaned when it was replaced, so it is free.
      const replaced = await ok(['node', 'replace', 'worker-2', '--to', await nodeFile('replacement', w1), '--apply', '--json']);
      expect(replaced.json.warnings).toEqual([expect.stringContaining('could not be cleaned')]);
      expect(await containers()).toBe(3);
      expect(await visits()).toBe(3);
      expect((await nodes()).map(n => [n.name, n.problem])).toEqual([['master', undefined], ['worker-1', undefined], ['worker-2', undefined]]);
    });
  }, 900_000);

  test('AC5c a failed move rolls the workers back; the next one moves the master with both', async () => {
    const target = hosts.config(fresh, server);
    await writeFile(join(dir, 'new.json'), JSON.stringify({ ssh: target.ssh, originIp: target.originIp }));
    const move = () => run(['server', 'move', '--to', 'new.json', '--apply', '--json']);
    const workers = [spare, w1];
    const endpoints = () => Promise.all(workers.map(async h => (await sh(h, 'wg show two0 endpoints')).trim().split('\t')[1]));
    const both = (h: TestHost) => [`${h.address}:51820`, `${h.address}:51820`];
    await part('move and rollback', async () => {
      await writeFile(dnsFail, master.address);
      const failed = await move();
      expect([failed.code, failed.json?.error?.step]).toEqual([5, 'dns']);
      for (const h of workers) expect((await sh(h, `docker ps -q --filter label=io.2server.owner=${server}`)).trim()).toBe('');
      await ok(['server', 'move', 'rollback', '--apply', '--json']);
      await rm(dnsFail);
      expect(await endpoints()).toEqual(both(master));
      expect(await containers()).toBe(3);
    });
    await part('move', async () => {
      const moved = await move();
      expect([moved.code, moved.json?.error, moved.json?.warnings]).toEqual([0, undefined, expect.not.arrayContaining([expect.stringContaining('worker-')])]);
      serving = fresh;
      expect(await endpoints()).toEqual(both(fresh));
      expect((await sh(spare, 'ip -4 -o addr show two0')).trim()).toContain('10.213.0.3/');
      expect(await containers()).toBe(3);
      // The rows came along, and both jobs wrote to the moved Postgres when they started again.
      const rows = await visits();
      expect(rows).toBeGreaterThanOrEqual(5);
      await ok(['deploy', '-f', 'jobs.yaml', '--apply']);
      expect(await visits()).toBe(rows + 2);
      await ok(['server', 'move', 'finish', '--apply', '--json']);
      expect(await containers()).toBe(3);
      expect((await nodes()).map(n => [n.name, n.problem])).toEqual([['master', undefined], ['worker-1', undefined], ['worker-2', undefined]]);
    });
  }, 1_200_000);

  test('AC9 no 2server process stays on any node but the metadata watch of the host baseline', async () => {
    // Except the metadata watch: host hardening keeps it running on every VM, also after
    // removal, so containers there cannot reach the cloud metadata API (docs/cluster.md).
    for (const h of [master, fresh, spare, w1])
      expect({ host: h.name, found: (await sh(h, `ps -eo args= | grep -E '2srv|2server|src/cli' | grep -vE 'grep|/opt/2server/security/metadata-events' || true`)).trim() }).toEqual({ host: h.name, found: '' });
  }, 120_000);
});
