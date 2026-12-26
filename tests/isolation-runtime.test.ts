// Isolated Apps on a disposable VM with the product's own scripts, firewall and
// start hooks: what they reach, what reaches them, and that this survives a
// recreated edge or service, a rollback, a reboot and a move. DOCKER_TESTS=1.
import { describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deployApp, rollbackApp } from '../src/modules/apps/application/deploy';
import { appMoveUnit } from '../src/modules/apps/application/move';
import { podQueryScript } from '../src/modules/apps/cli/resource';
import { retireApp } from '../src/modules/apps/application/retire';
import { appSchema, type App } from '../src/modules/apps/domain/schema';
import { type Config, configSchema } from '../src/modules/config/application/config';
import { domainSchema } from '../src/modules/domains/domain/schema';
import { installDomains } from '../src/modules/domains/infrastructure/edge';
import { extensionFor } from '../src/modules/extensions/application/registry';
import { deployStateful } from '../src/modules/extensions/application/stateful';
import { runtimeHealthFiles } from '../src/modules/extensions/infrastructure/templates/monitoring/runtime-health';
import { diagnose } from '../src/modules/server/application/doctor';
import { setup } from '../src/modules/server/application/setup';
import { quote, remote } from '../src/shared/infrastructure/process';
import { setVmSecrets } from '../src/shared/infrastructure/vm-secrets';
import { afterAllWithin, beforeAllWithin } from './fixtures/host/hooks';
import { type TestHost, TestHosts } from './fixtures/host/hosts';

const integration = process.env.DOCKER_TESTS === '1' && process.env.HOST_TESTS !== '0' ? describe : describe.skip;
const server = 'm8t', hostname = 'api.example.test', password = 'm8-test-password-0123456789';
const redis = `two-${server}-redis`, edgeNetwork = 'edge', apiNet = `two-${server}-api-net`;

async function local(args: string[], cwd?: string): Promise<string> {
  const p = Bun.spawn(args, { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${args.slice(0, 3).join(' ')} failed: ${err.slice(-2000)}`);
  return out;
}

// busybox httpd: one CGI says which version answered and whether the bound Redis
// accepted the bound password.
const command = ['sh', '-c', `mkdir -p /tmp/www/cgi-bin && echo ok > /tmp/www/index.html
cat > /tmp/www/cgi-bin/who <<'CGI'
#!/bin/sh
pass=\${CACHE_URL#*default:}; pass=\${pass%%@*}
printf 'Content-Type: text/plain\\r\\n\\r\\n%s %s\\n' "$VERSION" "$(printf 'AUTH %s\\r\\nPING\\r\\nQUIT\\r\\n' "$pass" | nc -w 2 two-m8t-redis 6379 2>/dev/null | grep -c PONG)"
CGI
chmod +x /tmp/www/cgi-bin/who
exec httpd -f -p 8080 -h /tmp/www`];
// What the preDeploy container reaches, written into its log.
const reach = ['sh', '-c', `printf 'PING\\r\\nQUIT\\r\\n' | nc -w 2 two-m8t-redis 6379 || echo no-redis
wget -T 3 -qO- http://unbound/ 2>/dev/null || echo no-unbound`];

integration('isolated Apps on a real host', () => {
  let hosts: TestHosts, m: TestHost, client: { container: string; address: string };
  let dir: string, c: Config, image: string, unboundIp: string;
  let log: ReturnType<typeof spyOn>;
  const app = (version: string, more: object = {}, name = 'api'): App => appSchema.parse({ name, image, port: 8080, healthPath: '/',
    memoryMb: 32, cpus: 0.25, stopTimeoutSeconds: 10, drainSeconds: 3, progressDeadlineSeconds: 30, command, env: { VERSION: version },
    bindings: { CACHE_URL: { extension: 'redis', output: 'url' } }, preDeploy: { command: reach, timeoutSeconds: 60 }, ...more });
  const isolated = (version: string, more: object = {}, name = 'api') => app(version, { isolated: true, ...more }, name);
  const worker = { kind: 'worker', healthCheck: { command: ['true'], intervalSeconds: 1, startPeriodSeconds: 1 } };
  const sh = (script: string) => hosts.exec(m, script);
  const current = async (name = 'api') => (await sh(`cat /opt/2server/apps/${name}/current`)).trim();
  const container = async (name = 'api') => `two-${server}-${name}-${await current(name)}`;
  const networksOf = async (name: string) => Object.keys(JSON.parse(await sh(`docker inspect -f '{{json .NetworkSettings.Networks}}' ${name}`))).sort();
  const addressOf = async (name: string, network: string) =>
    (await sh(`docker inspect -f '{{(index .NetworkSettings.Networks "${network}").IPAddress}}' ${name}`)).trim();
  const appNetworks = async () => (await sh(`docker network ls --filter label=io.2server.app-network --format '{{.Name}}'`)).trim().split('\n').filter(Boolean).sort();
  const state = async () => JSON.parse(await sh('cat /opt/2server/security/networks.json'));
  // Whether a TCP connection opens from inside a container.
  const opens = async (from: string, host: string, port: number) =>
    (await sh(`docker exec ${from} sh -c ${quote(`nc -w 2 ${host} ${port} </dev/null >/dev/null 2>&1`)} && echo yes || echo no`)).trim() === 'yes';
  const get = async () => (await hosts.exec(client, `curl -sk --max-time 10 --resolve "${hostname}:443:${m.address}" https://${hostname}/cgi-bin/who`)).trim();
  const predeployLog = async (name = 'api') => sh(`cat $(ls -t /opt/2server/apps/${name}/releases/*/pre-deploy.log | head -1)`);
  const until = async (label: string, check: () => Promise<boolean>, seconds = 90) => {
    const deadline = Date.now() + seconds * 1000;
    for (;;) {
      if (await check().catch(() => false)) return;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
      await Bun.sleep(500);
    }
  };
  const drained = (color: string, name = 'api') => until(`${name}-${color} to stop`, async () =>
    (await sh(`docker ps --format '{{.Names}}'`)).split('\n').every(n => n !== `two-${server}-${name}-${color}`), 60);
  // A visitor that keeps asking until stopped; returns every status it got.
  const visit = async (tag: string) => {
    await hosts.exec(client, `cat > /tmp/${tag}.sh <<'SH'
while [ ! -e /tmp/stop-${tag} ]; do
  code=$(curl -sk --max-time 15 -o /dev/null -w '%{http_code}' --resolve "${hostname}:443:${m.address}" https://${hostname}/cgi-bin/who) || true
  echo "$code" >> /tmp/${tag}.log
  sleep 0.1
done
touch /tmp/done-${tag}
SH
setsid bash /tmp/${tag}.sh >/dev/null 2>&1 < /dev/null &`);
    return async () => {
      const codes = (await hosts.exec(client, `touch /tmp/stop-${tag}; until [ -e /tmp/done-${tag} ]; do sleep 0.1; done; cat /tmp/${tag}.log`)).trim().split('\n');
      expect(codes.length).toBeGreaterThan(5);
      expect(codes.filter(code => code !== '200')).toEqual([]);
    };
  };
  // Every way from the App to what it does not bind to, and from that to the App.
  const expectIsolated = async (name = 'api') => {
    const self = await container(name), net = `two-${server}-${name}-net`, own = await addressOf(self, net);
    const gateway = (await sh(`docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' ${net}`)).trim();
    expect(await networksOf(self)).toEqual([net]);
    expect({
      byName: await opens(self, 'unbound', 80), byIp: await opens(self, unboundIp, 80),
      publishedOnHost: await opens(self, m.address, 9000), publishedOnGateway: await opens(self, gateway, 9000),
      metadata: await opens(self, '169.254.169.254', 80),
      inByIp: await opens('unbound', own, 8080), inByName: await opens('unbound', self, 8080),
    }).toEqual({ byName: false, byIp: false, publishedOnHost: false, publishedOnGateway: false, metadata: false, inByIp: false, inByName: false });
    expect(await opens(self, m.address, 443)).toBe(true); // its own public name, through the edge
  };
  const part = async (label: string, work: () => Promise<void>) => {
    const began = performance.now();
    await work();
    process.stderr.write(`[isolation] ${label}: ${((performance.now() - began) / 1000).toFixed(1)}s\n`);
  };

  beforeAllWithin(async () => {
    log = spyOn(console, 'log').mockImplementation(() => {});
    process.env.TWO_M8_REDIS = password;
    setVmSecrets({});
    dir = await mkdtemp(join(tmpdir(), 'two-m8-runtime-'));
    await local(['sh', '-c', 'docker image inspect busybox:1.37 >/dev/null 2>&1 || docker pull -q busybox:1.37']);
    image = (await local(['docker', 'image', 'inspect', '-f', '{{index .RepoDigests 0}}', 'busybox:1.37'])).trim();
    hosts = await TestHosts.create();
    await part('hosts', async () => {
      m = await hosts.start('master', 'debian-13');
      client = await hosts.neighbour('client', 'debian-13', 3600);
      for (const name of ['caddy:2.10.2-alpine', 'redis:8.2-alpine', 'busybox:1.37', 'curlimages/curl:8.12.1']) await hosts.loadImage(m, name);
    });
    // The neighbour stands for the cloud's metadata service.
    await hosts.exec(client, `ip addr add 169.254.169.254/32 dev lo
mkdir -p /tmp/meta && echo METADATA > /tmp/meta/index.html
cd /tmp/meta && setsid python3 -m http.server 80 --bind 169.254.169.254 >/tmp/meta.log 2>&1 < /dev/null &`);
    await part('setup', async () => {
      c = configSchema.parse({ ...hosts.config(m, server), extensions: { redis: { passwordEnv: 'TWO_M8_REDIS', memoryMb: 128, maxmemoryMb: 32 } } });
      await setup(c);
      await sh(`ip route add 169.254.169.254/32 via ${client.address}`);
      await deployStateful(c, extensionFor(c, 'redis')!);
      // Bound to nothing: on the shared network, with a published port.
      await sh(`docker run -d --restart unless-stopped --name unbound --network ${edgeNetwork} -p 9000:80 busybox:1.37 sh -c 'mkdir -p /w && echo OPEN-DOOR > /w/index.html && exec httpd -f -p 80 -h /w' >/dev/null`);
      unboundIp = await addressOf('unbound', edgeNetwork);
    });
  }, 1_200_000);
  afterAllWithin(async () => {
    log?.mockRestore();
    delete process.env.TWO_M8_REDIS;
    setVmSecrets();
    await hosts?.remove();
    if (dir) await rm(dir, { recursive: true, force: true });
  }, 180_000);

  test('control: a shared App and an unbound container reach each other, and no network program runs', async () => {
    await part('shared deploy', async () => {
      await deployApp(c, app('v1'));
      await local(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${hostname}`,
        '-addext', `subjectAltName=DNS:${hostname}`, '-keyout', 'key.pem', '-out', 'cert.pem'], dir);
      const domain = domainSchema.parse({ name: 'api', zone: 'example.test', hosts: [hostname], upstream: { kind: 'import', name: 'up_two_api' } });
      await installDomains({ ...c, domains: [domain] }, { api: { cert: await Bun.file(join(dir, 'cert.pem')).text(), key: await Bun.file(join(dir, 'key.pem')).text() } });
    });
    expect(await get()).toBe('v1 1');
    const self = await container();
    expect(await opens(self, 'unbound', 80)).toBe(true);
    expect(await opens(self, m.address, 9000)).toBe(true);
    expect(await opens('unbound', self, 8080)).toBe(true);
    expect(await predeployLog()).toContain('OPEN-DOOR');
    expect(await sh('curl -s --max-time 5 http://169.254.169.254/')).toContain('METADATA');
    expect(await appNetworks()).toEqual([]);
    expect(await sh('ls /opt/2server/security; iptables -S TWO-ISOLATE 2>&1 || true')).not.toContain('networks.json');
  }, 600_000);

  test('switching to isolated drops no request; the App reaches its binding and nothing else', async () => {
    await part('isolated deploy', async () => {
      const stop = await visit('to-isolated');
      await deployApp(c, isolated('v2'));
      await drained('blue');
      await stop();
    });
    expect(await get()).toBe('v2 1');
    const preDeploy = await predeployLog();
    expect(preDeploy).toContain('NOAUTH'); // Redis answered, and asked for the password
    expect(preDeploy).toContain('no-unbound');
    expect(await networksOf(await container())).toEqual([apiNet]);
    expect(await networksOf(redis)).toEqual([edgeNetwork, apiNet]);
    expect(await networksOf(c.edge.container)).toEqual([edgeNetwork, apiNet]);
    expect((await state())[apiNet]).toMatchObject({ app: 'api', containers: [c.edge.container, redis] });
    await expectIsolated();
    // `get pod` and the monitoring collector see it as they see any App.
    const self = await container();
    expect(await remote(c, podQueryScript(c))).toContain(self);
    await sh(`cat > /tmp/metrics.sh <<'METRICS'\n${runtimeHealthFiles(c)['runtime-metrics.sh']}\nMETRICS\nbash /tmp/metrics.sh`);
    expect(await sh('cat /opt/2server/metrics/runtime.prom')).toContain(`two_app_ready{container="${self}"} 1`);
    expect((await diagnose(c, remote)).findings.filter(f => ['network-link', 'app-not-ready', 'app-down'].includes(f.id))).toEqual([]);
    expect((await sh('stat -c "%a %U" /opt/2server/security/networks.json')).trim()).toBe('644 root');
    // The block is the policy, not a missing route: an allowed container gets through.
    expect((await sh(`docker run --rm --label io.2server.cloud-metadata=allow --network ${apiNet} busybox:1.37 sh -c 'for i in 1 2 3 4 5 6 7 8 9 10; do wget -T 1 -qO- http://169.254.169.254/ && exit 0; sleep 1; done; exit 1'`))).toContain('METADATA');
  }, 600_000);

  test('neither the edge nor the bound service routes from the App network to the shared one', async () => {
    // Docker 28 and later drops traffic routed to a container's address by itself.
    // Lifted here, as on an older Docker, so that forwarding is what is tested.
    await sh(`iptables -t raw -I PREROUTING -d ${unboundIp} -j ACCEPT`);
    // Taken back also after a failure: the later tests would go through it.
    try { for (const through of [redis, c.edge.container]) {
      const pid = (await sh(`docker inspect -f '{{.State.Pid}}' ${through}`)).trim();
      const forwarding = async () => (await sh(`nsenter -t ${pid} -n sh -c 'cat /proc/sys/net/ipv4/ip_forward'`)).trim();
      expect(await forwarding()).toBe('0');
      // A container with NET_ADMIN on the App network sends datagrams to the
      // unbound container with `through` as its router.
      const router = await addressOf(through, apiNet);
      const send = async (word: string) => {
        await sh(`docker exec unbound sh -c 'pkill nc; rm -f /tmp/udp' || true
docker exec -d unbound sh -c 'nc -u -l -p 5555 > /tmp/udp'
sleep 0.5
docker run --rm --cap-add NET_ADMIN --network ${apiNet} busybox:1.37 sh -c 'ip route add ${unboundIp}/32 via ${router} && (for i in 1 2 3 4 5; do echo ${word}; sleep 0.4; done) | nc -u -w 1 ${unboundIp} 5555'
sleep 0.5`);
        // One datagram may be lost on a busy host, so any that arrived counts.
        return (await sh('docker exec unbound sh -c "sort -u /tmp/udp 2>/dev/null || true"')).trim();
      };
      expect(await send('blocked')).toBe('');
      // Control: this is what forwarding, which Docker leaves on, would let through.
      // The hook would turn it off again as the sending container starts.
      await sh('systemctl stop 2server-metadata-events.service 2server-metadata.timer');
      try {
        await sh(`nsenter -t ${pid} -n sh -c 'echo 1 > /proc/sys/net/ipv4/ip_forward'`);
        expect(await send('leaked')).toBe('leaked');
      } finally { await sh('systemctl start 2server-metadata-events.service 2server-metadata.timer'); }
      await until('the hook to turn forwarding off', async () => await forwarding() === '0', 30);
    } } finally { await sh(`iptables -t raw -D PREROUTING -d ${unboundIp} -j ACCEPT`); }
  }, 300_000);

  test('a recreated edge or service is attached again', async () => {
    const serving = () => get().then(answer => answer === 'v2 1');
    await part('edge recreated by Compose alone (start hook)', async () => {
      await sh('docker compose -p two-server-edge -f /opt/2server/runtime/compose.json up -d --force-recreate --wait >/dev/null 2>&1');
      await until('the hook to attach the edge', serving, 60);
    });
    await part('edge recreated by server bootstrap', async () => {
      await sh(`docker network disconnect ${apiNet} ${c.edge.container}`);
      await setup(c);
      expect(await networksOf(c.edge.container)).toEqual([edgeNetwork, apiNet]);
      expect(await serving()).toBe(true);
    });
    await part('edge restarted', async () => {
      await sh(`docker restart ${c.edge.container} >/dev/null`);
      await until('the restarted edge to resolve the App again', serving, 60);
    });
    await part('service redeployed', async () => {
      const id = () => sh(`docker inspect -f '{{.Id}}' ${redis}`);
      const before = await id();
      c = { ...c, extensions: { ...c.extensions, redis: { ...c.extensions.redis!, memoryMb: 160 } } };
      await deployStateful(c, extensionFor(c, 'redis')!);
      expect(await id()).not.toBe(before);
      expect(await networksOf(redis)).toEqual([edgeNetwork, apiNet]); // no wait: the deploy script attaches it
      expect(await serving()).toBe(true);
    });
    await part('service recreated by hand (start hook)', async () => {
      await sh(`release=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.config_files"}}' ${redis})
docker compose -p ${redis} -f "$release" up -d --force-recreate --wait >/dev/null 2>&1`);
      await until('the hook to attach Redis', serving, 60);
    });
    await expectIsolated();
  }, 600_000);

  test('rollback crosses the switch both ways without dropping a request', async () => {
    await part('rollback to shared', async () => {
      const stop = await visit('to-shared');
      const prior = await rollbackApp(c, isolated('v2'));
      expect(prior.isolated).toBeUndefined();
      await drained('green');
      await stop();
    });
    expect(await get()).toBe('v1 1');
    expect(await networksOf(await container())).toEqual([edgeNetwork]);
    await until('the links to be removed', async () => (await networksOf(redis)).length === 1 && (await networksOf(c.edge.container)).length === 1);
    expect(await appNetworks()).toEqual([apiNet]); // the parked generation needs it to start again
    await part('rollback to isolated', async () => {
      const stop = await visit('to-isolated-again');
      const prior = await rollbackApp(c, app('v1'));
      expect(prior.isolated).toBe(true);
      await drained('blue');
      await stop();
    });
    expect(await get()).toBe('v2 1');
    await expectIsolated();
  }, 600_000);

  test('a parked release still starts after its network was removed by docker network prune', async () => {
    await rollbackApp(c, isolated('v2'));
    await until('the links to be removed', async () => (await networksOf(redis)).length === 1 && (await networksOf(c.edge.container)).length === 1);
    await drained('green');
    // To Docker a network that only stopped containers use is unused.
    await sh('systemctl stop 2server-metadata.timer');
    try {
      expect(await sh(`docker network prune -f`)).toContain(apiNet);
      await rollbackApp(c, app('v1'));
    } finally { await sh('systemctl start 2server-metadata.timer'); }
    expect(await get()).toBe('v2 1');
    await expectIsolated();
  }, 600_000);

  test('unbinding detaches after traffic moved; a rollback without the service changes nothing', async () => {
    await part('unbind', async () => {
      await deployApp(c, isolated('v3', { bindings: {} }));
      expect(await get()).toBe('v3 0');
      await until('Redis to leave', async () => (await networksOf(redis)).join() === edgeNetwork);
    });
    const self = await container();
    expect(await opens(self, redis, 6379)).toBe(false);
    expect(await opens(self, await addressOf(redis, edgeNetwork), 6379)).toBe(false);
    await part('rollback with the service gone', async () => {
      await sh(`docker rm -f ${redis} >/dev/null`);
      await expect(rollbackApp(c, isolated('v3', { bindings: {} }))).rejects.toThrow(`the container ${redis} does not exist`);
      expect(await get()).toBe('v3 0');
      expect(await container()).toBe(self);
      expect((await sh('ls /opt/2server/apps/api')).split('\n')).not.toContain('pending');
      await deployStateful(c, extensionFor(c, 'redis')!);
    });
    await part('rollback to the bound release', async () => {
      await rollbackApp(c, isolated('v3', { bindings: {} }));
      expect(await get()).toBe('v2 1');
      expect(await networksOf(redis)).toEqual([edgeNetwork, apiNet]);
    });
  }, 600_000);

  test('a full address pool fails before traffic moves and leaves nothing behind', async () => {
    const jobs = (version: string, more: object = {}) => app(version, { ...worker, ...more }, 'jobs');
    await deployApp(c, jobs('j1'));
    const before = await sh(`docker ps --format '{{.ID}} {{.Names}}' | grep -- -jobs-`);
    await sh(`i=0; while docker network create --label two.m8=fill fill$i >/dev/null 2>&1; do i=$((i+1)); [ $i -lt 4000 ] || exit 1; done`);
    try {
      await expect(deployApp(c, jobs('j2', { isolated: true }))).rejects.toThrow('no free address range for the network two-m8t-jobs-net');
      expect(await sh(`docker ps --format '{{.ID}} {{.Names}}' | grep -- -jobs-`)).toBe(before);
      expect(await appNetworks()).toEqual([apiNet]);
      expect((await sh('ls /opt/2server/apps/jobs')).split('\n').filter(f => f === 'pending' || f.endsWith('.net.json'))).toEqual([]);
      expect(Object.keys(await state())).toEqual([apiNet]);
    } finally {
      await sh('docker network ls -q --filter label=two.m8=fill | xargs -r docker network rm >/dev/null');
    }
  }, 600_000);

  test('two isolated Apps deployed at once keep their own links and do not reach each other', async () => {
    await part('concurrent deploys', async () => {
      // Settled, not all: a failure must not leave the other deploy running into the next test.
      const results = await Promise.allSettled([deployApp(c, isolated('v4')), deployApp(c, isolated('w1', worker, 'jobs'))]);
      expect(results.flatMap(r => r.status === 'rejected' ? [String(r.reason)] : [])).toEqual([]);
    });
    const jobsNet = `two-${server}-jobs-net`, api = await container(), jobs = await container('jobs');
    expect(await appNetworks()).toEqual([apiNet, jobsNet]);
    expect(Object.keys(await state()).sort()).toEqual([apiNet, jobsNet]);
    expect(await networksOf(redis)).toEqual([edgeNetwork, apiNet, jobsNet].sort());
    expect(await networksOf(c.edge.container)).toEqual([edgeNetwork, apiNet]); // a worker has no route
    expect(await opens(jobs, redis, 6379)).toBe(true);
    expect(await opens(jobs, await addressOf(api, apiNet), 8080)).toBe(false);
    expect(await opens(api, await addressOf(jobs, jobsNet), 8080)).toBe(false);
    expect(await opens(api, redis, 6379)).toBe(true);
    await retireApp(c, isolated('w1', worker, 'jobs'));
    expect(await appNetworks()).toEqual([apiNet]);
    expect(await networksOf(redis)).toEqual([edgeNetwork, apiNet]);
  }, 600_000);

  test('doctor reports a missing link and the named command restores it', async () => {
    // The minute timer would attach it again before doctor looks.
    await sh('systemctl stop 2server-metadata.timer');
    try {
      await sh(`docker network disconnect ${apiNet} ${redis}`);
      const finding = (await diagnose(c, remote)).findings.find(f => f.id === 'network-link');
      expect(finding).toMatchObject({ severity: 'critical', fix: '2srv app api restart --apply' });
      expect(finding!.summary).toBe(`${redis} is not attached to the network of api`);
      await deployApp(c, isolated('v4'));
      expect((await diagnose(c, remote)).findings.filter(f => f.id === 'network-link' || f.id === 'app-not-ready')).toEqual([]);
    } finally { await sh('systemctl start 2server-metadata.timer'); }
  }, 600_000);

  test('a reboot brings the links and the firewall back', async () => {
    await part('reboot', async () => {
      await hosts.restart(m);
      await sh(`ip route add 169.254.169.254/32 via ${client.address}`);
      await until('the App to answer', () => get().then(answer => answer === 'v4 1'), 180);
    });
    unboundIp = await addressOf('unbound', edgeNetwork);
    await expectIsolated();
  }, 600_000);

  test('the move start script makes the network and the links again', async () => {
    const live = isolated('v4'), color = await current() as 'blue' | 'green';
    const release = (await sh(`cat /opt/2server/apps/api/${color}.release`)).trim();
    const unit = appMoveUnit(c, { app: live, color, release });
    // As on a new VM: the files are there, no container and no network.
    await sh(`docker ps -aq --filter label=io.2server.app=api | xargs -r docker rm -f >/dev/null
python3 /opt/2server/security/app-networks.py`);
    expect(await appNetworks()).toEqual([]);
    await remote(c, `set -Eeuo pipefail\n${unit.scripts.start}\n${unit.scripts.verify}`);
    expect(await get()).toBe('v4 1');
    await expectIsolated();
  }, 600_000);

  test('the network goes two releases after isolation is turned off', async () => {
    await deployApp(c, app('v5'));
    await deployApp(c, app('v6'));
    await until('the network to be removed', async () => (await appNetworks()).length === 0, 120);
    expect(await get()).toBe('v6 1');
    expect(await state()).toEqual({});
    expect(await networksOf(redis)).toEqual([edgeNetwork]);
  }, 600_000);

  test('deleting an isolated App removes its network and leaves the rest', async () => {
    await deployApp(c, isolated('v7'));
    await installDomains({ ...c, domains: [] }, {});
    await retireApp({ ...c, domains: [] }, isolated('v7'));
    expect(await appNetworks()).toEqual([]);
    expect(await state()).toEqual({});
    expect(await networksOf(redis)).toEqual([edgeNetwork]);
    expect(await networksOf(c.edge.container)).toEqual([edgeNetwork]);
    expect((await sh(`docker ps -a --format '{{.Names}}'`))).not.toContain('-api-');
  }, 600_000);
});
