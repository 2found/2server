// A server with a hand-written Caddy project and two adopted Compose Apps, moved
// between real hosts through the real CLI. DOCKER_TESTS=1 runs it.
import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Config } from '../src/modules/config/application/config';
import { acquire, fetchSnapshot, release, storeSnapshot } from '../src/modules/control/application/snapshot';
import { domainSchema } from '../src/modules/domains/domain/schema';
import { installDomains } from '../src/modules/domains/infrastructure/edge';
import { afterAllWithin, beforeAllWithin } from './fixtures/host/hooks';
import { type TestHost, TestHosts } from './fixtures/host/hosts';
import type { DnsRecord } from './fixtures/host/move-cli';
import { cli, local, operatorEnv, type Run } from './fixtures/host/move-server';

const integration = process.env.DOCKER_TESTS === '1' && process.env.HOST_TESTS !== '0' ? describe : describe.skip;
const moveCli = resolve(import.meta.dir, 'fixtures/host/move-cli.ts');
const server = 'bsz6move', domains = ['shop', 'blog'], legacy = 'legacy.example.test';
const hostOf = (app: string) => `${app}.example.test`;
const serving = { shop: 'blue', blog: 'green' } as const;
const token = `tok$${crypto.randomUUID().replaceAll('-', '')}`;
const leave = `container:cron-runner,host:${legacy}`;

// busybox httpd: one CGI appends to the volume, one reads it and hashes the token.
const httpd = `mkdir -p /tmp/www/cgi-bin && echo ok > /tmp/www/index.html
printf '#!/bin/sh\\necho "$QUERY_STRING" >> /files/writes.log\\nprintf "Content-Type: text/plain\\\\r\\\\n\\\\r\\\\nwrote\\\\n"\\n' > /tmp/www/cgi-bin/write
printf '#!/bin/sh\\nprintf "Content-Type: text/plain\\\\r\\\\n\\\\r\\\\n"\\nprintf %%s "$TOKEN" | sha256sum | cut -c1-64\\ncat /files/writes.log\\n' > /tmp/www/cgi-bin/read
chmod +x /tmp/www/cgi-bin/write /tmp/www/cgi-bin/read
exec httpd -f -p 8080 -h /tmp/www`;
const literal = (text: string) => text.replaceAll('$', () => '$$');
const appCompose = (name: string) => {
  const service = (color: string) => ({ image: 'busybox:1.37', container_name: `prod-${name}-${color}`, command: ['sh', '-c', literal(httpd)],
    environment: { TOKEN: literal(token) }, networks: ['web'], restart: 'unless-stopped',
    volumes: [{ type: 'volume', source: 'files', target: '/files', ...(color === serving[name as 'shop'] ? {} : { read_only: true }) }] });
  return { name, services: { [`${name}-blue`]: service('blue'), [`${name}-green`]: service('green') },
    networks: { web: { external: true, name: 'web' } }, volumes: { files: { external: true, name: `${name}-files` } } };
};
const caddyProject = { name: 'edge', services: { caddy: { image: 'caddy:2.10.2-alpine', container_name: 'caddy', restart: 'unless-stopped', ports: ['80:80', '443:443'],
  volumes: ['./Caddyfile:/etc/caddy/Caddyfile:ro', './upstreams:/etc/caddy/upstreams:ro', './certs:/certs:ro', 'caddy_data:/data', '/config'], networks: ['web'] } },
  volumes: { caddy_data: {} }, networks: { web: { external: true, name: 'web' } } };
const caddyfile = `import /etc/caddy/upstreams/*.caddy

${legacy} {
	tls /certs/cert.pem /certs/key.pem
	respond "legacy"
}
`;

integration('server move with an existing Caddy and adopted Compose Apps', () => {
  let hosts: TestHosts, a: TestHost, b: TestHost, client: { container: string; address: string };
  let dir: string, env: Record<string, string | undefined>, dnsFile: string, openedAt: string;
  const onA = (script: string) => hosts.exec(a, script), onB = (script: string) => hosts.exec(b, script);
  const run = (args: string[]) => cli(moveCli, dir, env, args);
  const move = (more: string[] = []) => run(['server', 'move', '--to', 'new.server.json', '--leave-behind', leave, ...more, '--json']);
  const zone = async () => await Bun.file(dnsFile).json() as DnsRecord[];
  const addresses = async () => Object.fromEntries((await zone()).map(r => [r.name, r.content]));
  const ok = (result: Run) => {
    expect({ code: result.code, stderr: result.code === 0 ? '' : result.err, error: result.json?.error }).toEqual({ code: 0, stderr: '', error: undefined });
    return result;
  };
  const request = async (h: TestHost, name: string, path = 'cgi-bin/read') => {
    const out = await hosts.exec(client, `curl -sk --max-time 20 -w '\\n%{http_code}' --resolve "${name}:443:${h.address}" "https://${name}/${path}" || true`);
    const lines = out.trimEnd().split('\n');
    return { code: Number(lines.pop()), body: lines.join('\n').trimEnd() };
  };
  const serves = async (h: TestHost, writes: string[]) => {
    for (const app of domains) {
      const read = await request(h, hostOf(app));
      expect([app, read.code, read.body]).toEqual([app, 200, [new Bun.CryptoHasher('sha256').update(token).digest('hex'), ...writes].join('\n')]);
    }
  };
  const write = async (h: TestHost, id: string) => {
    for (const app of domains) expect(await request(h, hostOf(app), `cgi-bin/write?${id}`)).toEqual({ code: 200, body: 'wrote' });
  };
  const running = async (h: TestHost) => (await hosts.exec(h, `docker ps --format '{{.Names}}' | sort`)).trim().split('\n').filter(Boolean);
  const policies = `docker inspect -f '{{.Name}} {{.HostConfig.RestartPolicy.Name}} {{.State.Running}}' $(docker ps -aq) | sort`;
  const part = async <T>(label: string, work: () => Promise<T>): Promise<T> => {
    const began = performance.now();
    try { return await work(); }
    finally { console.log(`[adopted] ${label}: ${((performance.now() - began) / 1000).toFixed(1)}s`); }
  };

  // Bootstrap adopts the running Caddy, the CLI adopts the two Apps, and the
  // Domains are published with the product's functions and a self-signed certificate.
  async function build(config: Config) {
    const must = async (args: string[]) => { const r = await run(args); if (r.code !== 0) throw new Error(`${args.join(' ')} exited ${r.code}: ${r.err.slice(-3000)}${r.out.slice(-1000)}`); };
    await local(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${legacy}`,
      '-addext', `subjectAltName=${[...domains.map(hostOf), legacy].map(h => `DNS:${h}`).join(',')}`, '-keyout', 'key.pem', '-out', 'cert.pem'], dir);
    const [cert, key] = [await Bun.file(join(dir, 'cert.pem')).text(), await Bun.file(join(dir, 'key.pem')).text()];
    const put = (path: string, text: string) => onA(`mkdir -p $(dirname ${path}); cat > ${path} <<'FIXTURE'\n${text}\nFIXTURE`);
    await onA('docker network create web >/dev/null; mkdir -p /opt/edge/upstreams');
    await put('/opt/edge/compose.yml', JSON.stringify(caddyProject));
    await put('/opt/edge/Caddyfile', caddyfile);
    await put('/opt/edge/certs/cert.pem', cert);
    await put('/opt/edge/certs/key.pem', key);
    for (const app of domains) {
      const color = serving[app as 'shop'];
      await put(`/opt/src/${app}/compose.yml`, JSON.stringify(appCompose(app)));
      await put(`/opt/edge/upstreams/${app}.caddy`, `(up_${app}) {\n reverse_proxy prod-${app}-${color}:8080\n}`);
      await onA(`docker volume create ${app}-files >/dev/null; docker compose -f /opt/src/${app}/compose.yml up -d ${app}-${color} >/dev/null 2>&1
docker exec prod-${app}-${color} touch /files/writes.log`);
    }
    await onA(`docker compose --project-directory /opt/edge -f /opt/edge/compose.yml up -d >/dev/null 2>&1
docker run -d --name cron-runner --restart unless-stopped busybox:1.37 sleep 86400 >/dev/null`);
    await writeFile(join(dir, 'server.json'), JSON.stringify(config));
    await must(['server', 'bootstrap', '-f', 'server.json', '--apply']);
    const digest = (await onA(`docker image inspect -f '{{index .RepoDigests 0}}' busybox:1.37`)).trim();
    for (const app of domains) {
      await writeFile(join(dir, `${app}.json`), JSON.stringify({ name: app, image: digest, port: 8080, healthPath: '/', memoryMb: 64, cpus: 0.5, stopTimeoutSeconds: 10,
        compose: { project: app, services: { blue: `${app}-blue`, green: `${app}-green` }, containers: { blue: `prod-${app}-blue`, green: `prod-${app}-green` },
          upstreamFile: `/opt/edge/upstreams/${app}.caddy`, upstreamName: `up_${app}`, sourceFiles: [`/opt/src/${app}/compose.yml`] } }));
      // Over the connection bootstrap saved, so the VM's control state gets the App.
      await must(['adopt', 'app', app, '--spec', `${app}.json`, '--apply']);
    }
    const declared = domains.map(app => domainSchema.parse({ name: app, zone: 'example.test', hosts: [hostOf(app)], upstream: { kind: 'import', name: `up_${app}` } }));
    const lock = await acquire(config, 'fixture domains');
    let published: Config;
    try {
      const current = await fetchSnapshot(config);
      published = { ...current.config, domains: declared };
      await storeSnapshot(config, { ...current, env: { ...current.env, CLOUDFLARE_API_TOKEN: 'fake-cloudflare-token' }, revision: crypto.randomUUID(), config: published }, lock, current.revision);
    } finally { await release(config, lock); }
    expect(published.apps.map(x => x.name)).toEqual(domains);
    await installDomains({ ...published, ssh: config.ssh }, Object.fromEntries(domains.map(app => [app, { cert, key }])));
  }

  beforeAllWithin(async () => {
    await part('hosts and old server', async () => {
      dir = await mkdtemp(join(tmpdir(), 'bsz6-runtime-'));
      hosts = await TestHosts.create();
      [a, b] = await Promise.all([hosts.start('old', 'debian-12'), hosts.start('new', 'debian-13')]);
      client = await hosts.neighbour('client', 'debian-13', 3600);
      await Promise.all([hosts.loadImage(a, 'caddy:2.10.2-alpine'), hosts.loadImage(b, 'caddy:2.10.2-alpine')]);
      // Adoption needs the registry digest, which `docker load` does not carry.
      await onA('docker pull -q busybox:1.37 >/dev/null');
      dnsFile = join(dir, 'dns.json');
      await writeFile(dnsFile, JSON.stringify([...domains.map(app => ({ id: app, name: hostOf(app), type: 'A', content: a.address, comment: `2server:${server}:${app}` })),
        { id: 'legacy', name: legacy, type: 'A', content: a.address }]));
      await mkdir(join(dir, 'home'));
      env = operatorEnv(join(dir, 'home'), { MOVE_DNS: dnsFile, MOVE_CLIENT: client.container });
      const config = (h: TestHost) => ({ ...hosts.config(h, server), edge: { ...hosts.config(h, server).edge, mode: 'existing' as const, network: 'web' } });
      await writeFile(join(dir, 'new.server.json'), JSON.stringify(config(b)));
      await build(config(a));
      await write(a, 'first');
    });
  }, 900_000);
  afterAllWithin(async () => {
    await hosts?.remove();
    if (dir) await rm(dir, { recursive: true, force: true });
  }, 180_000);

  test('AC1c the preview lists the stray container and the hand-written host until they are named', async () => {
    await part('preview', async () => {
      await serves(a, ['first']);
      expect((await request(a, legacy, '')).body).toBe('legacy');
      const unnamed = await run(['server', 'move', '--to', 'new.server.json', '--json']);
      expect(unnamed.code).toBe(3);
      expect(unnamed.json.error.details.blockers.map((x: any) => `${x.code} ${x.subject}`)).toEqual(['unmanaged-container container:cron-runner', `unmanaged-host host:${legacy}`]);
      const refused = await run(['server', 'move', '--to', 'new.server.json', '--apply', '--json']);
      expect([refused.code, refused.json?.error?.code]).toEqual([3, 'E_MOVE_BLOCKED']);
      const preview = ok(await move());
      expect(preview.json.data.blockers).toEqual([]);
      expect(preview.json.data.units.map((u: any) => [u.name, u.start])).toEqual([['edge', 'before-open'], ['shop', 'after-open'], ['blog', 'after-open']]);
      expect(preview.json.warnings.join('\n')).toContain('container:cron-runner is left behind');
    });
  }, 300_000);

  test('AC1c the Apps answer on the new VM with their data; what was left behind stays', async () => {
    const before = await onA(policies);
    await part('move', async () => {
      const done = ok(await move(['--apply']));
      openedAt = done.json.data.openedAt;
      expect(openedAt).toBeTruthy();
      expect(`${done.out}${done.err}`).not.toContain(token.slice(4));
    });
    await serves(b, ['first']);
    expect(await addresses()).toEqual({ [hostOf('shop')]: b.address, [hostOf('blog')]: b.address, [legacy]: a.address });
    expect(await running(b)).toEqual(['caddy', 'prod-blog-green', 'prod-shop-blue']);
    // Its site file moved with the Caddy project; only its record stayed.
    expect((await request(b, legacy, '')).body).toBe('legacy');
    expect(await running(a)).toContain('cron-runner');
    // The move's own files hold no env value.
    expect((await onA(`grep -l ${token.slice(4)} /opt/2server/control/move* 2>/dev/null || true`)).trim()).toBe('');
    expect((await onB(`stat -c %a /opt/2server/apps/shop/move-compose.json; ls /opt/2server/apps/shop/previous 2>/dev/null || true`)).trim()).toBe('600');
    await write(b, 'only-new');

    await part('rollback', async () => {
      ok(await run(['server', 'move', 'rollback', '--discard-since', openedAt, '--apply', '--json']));
    });
    await serves(a, ['first']);
    expect(await onA(policies)).toBe(before);
    expect(await addresses()).toEqual({ [hostOf('shop')]: a.address, [hostOf('blog')]: a.address, [legacy]: a.address });
    expect((await request(a, legacy, '')).body).toBe('legacy');
    await write(a, 'second');
  }, 900_000);

  test('a second move after the rollback succeeds, finish wipes the old VM and the App still deploys', async () => {
    await part('second move', async () => { ok(await move(['--apply'])); });
    await serves(b, ['first', 'second']);
    await part('finish', async () => {
      const listed = ok(await run(['server', 'move', 'finish', '--json'])).json.data;
      // The Caddy project gives /config a volume without a name, where Caddy saves its config.
      // Nothing else is reported: neither 2server's own data nor the moved containers.
      expect(listed.uncopied).toEqual([{ item: expect.stringMatching(/^volume:[0-9a-f]{64}$/), bytes: expect.any(Number), what: 'unnamed volume of caddy at /config' }]);
      const refused = await run(['server', 'move', 'finish', '--apply', '--json']);
      expect([refused.code, refused.json.error.code]).toEqual([3, 'E_CONFIRM']);
      expect((await onA('ls -A /opt/edge | wc -l')).trim()).not.toBe('0');
      ok(await run(['server', 'move', 'finish', '--discard', listed.uncopied[0].item, '--apply', '--json']));
    });
    expect((await onA('ls -A /opt/edge | wc -l')).trim()).toBe('0');
    expect(await running(a)).not.toContain('prod-shop-blue');
    await serves(b, ['first', 'second']);
    await part('deploy on the new VM', async () => {
      // The move pointed the saved connection at the new VM.
      const deployed = await run(['deploy', 'app', 'shop', '--apply']);
      expect({ code: deployed.code, stderr: deployed.code === 0 ? '' : deployed.err }).toEqual({ code: 0, stderr: '' });
    });
    expect((await onB('cat /opt/2server/apps/shop/current')).trim()).toBe('green');
    expect((await request(b, hostOf('shop'))).code).toBe(200);
  }, 900_000);
});
