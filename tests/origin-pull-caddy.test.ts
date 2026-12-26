// Authenticated Origin Pulls against the real caddy:2.10.2-alpine (DOCKER_TESTS=1).
// Cloudflare is the fake; "through Cloudflare" means a request that shows the
// certificate the fake would send.
import { afterAll,afterEach,beforeAll,expect,test } from 'bun:test';
import { X509Certificate } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { clearMaintenance,setMaintenance } from '../src/modules/domains/application/maintenance';
import { verifyOrigin } from '../src/modules/domains/infrastructure/edge';
import { generatePull,loadPull } from '../src/modules/domains/infrastructure/origin-pull-pki';
import { baseCaddyfile } from '../src/modules/domains/infrastructure/render';
import { run } from '../src/shared/infrastructure/process';
import { age,config,domain,restoreSpawn,selfSigned,shellTools,vm,zone,type Vm } from './fixtures/origin-pull';

const docker = process.env.DOCKER_TESTS === '1' && shellTools ? test : test.skip;
const saved = process.env.TWO_SERVER_SSH_MUX;
beforeAll(() => { process.env.TWO_SERVER_SSH_MUX = '0'; });
afterAll(() => { if (saved === undefined) delete process.env.TWO_SERVER_SSH_MUX; else process.env.TWO_SERVER_SSH_MUX = saved; });
let cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  restoreSpawn();
  for (const close of cleanup.splice(0).reverse()) await close().catch(() => {});
});

docker('real Caddy: enable, refuse, renew with overlap, maintain, disable', async () => {
  const id = 'two-bsov-aop-' + crypto.randomUUID().slice(0, 8);
  const edge = { container: id, network: id };
  const api = (on?: boolean) => domain('api', ['api.example.com'], on), web = domain('web', ['www.example.com']);
  const off = config([api(), web], edge), on = config([api(true), web], edge);
  const w = await vm(off, { container: id });
  cleanup.push(() => w.close());
  // The managed Caddyfile plus a local upstream standing in for the App.
  await writeFile(join(w.dir, 'Caddyfile'), baseCaddyfile + ':8081 {\n  respond "ok"\n}\n');
  cleanup.push(() => run(['docker', 'network', 'rm', id]));
  await run(['docker', 'network', 'create', id]);
  cleanup.push(() => run(['docker', 'rm', '-f', id]));
  await run(['docker', 'run', '-d', '--name', id, '--network', id, '-p', '127.0.0.1::443', '-v', `${w.dir}/Caddyfile:/etc/caddy/Caddyfile:ro`,
    'caddy:2.10.2-alpine', 'sh', '-c', 'mkdir -p /etc/2server && exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile']);
  const port = (await run(['docker', 'port', id, '443/tcp'])).trim().split(':').at(-1)!;
  for (let i = 0; ; i++) {
    try { await run(['docker', 'exec', id, 'wget', '-qO-', 'http://127.0.0.1:2019/config/']); break; }
    catch (e) { if (i > 80) throw e; await Bun.sleep(100); }
  }
  await w.sync();

  type Pair = { certificate: string; key: string };
  let files = 0;
  // The HTTP status, or "refused" when the TLS handshake does not finish.
  const ask = async (sni: string, pair?: Pair, host = sni) => {
    const args = ['curl', '-sk', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '10', '--connect-to', `${sni}:443:127.0.0.1:${port}`];
    if (pair) {
      const base = join(w.dir, `client-${++files}`);
      await writeFile(`${base}.pem`, pair.certificate, { mode: 0o600 });
      await writeFile(`${base}.key`, pair.key, { mode: 0o600 });
      args.push('--cert', `${base}.pem`, '--key', `${base}.key`);
    }
    if (host !== sni) args.push('-H', `Host: ${host}`);
    try { return (await run([...args, `https://${sni}/`])).trim(); } catch { return 'refused'; }
  };
  const sent = () => w.cf.presented('api.example.com')!;
  const throughCloudflare = () => ask('api.example.com', w.cf.presented('api.example.com'));
  const served = () => new Promise<string>((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port: Number(port), servername: 'www.example.com', rejectUnauthorized: false }, () => {
      resolve(socket.getPeerX509Certificate()!.fingerprint256);
      socket.end();
    });
    socket.on('error', reject);
  });

  await w.apply(off);
  expect(await ask('api.example.com')).toBe('200');

  // A failed enable leaves the origin open again, on a running Caddy.
  w.publicFails = true;
  await expect(w.apply(on)).rejects.toThrow('public verification failed');
  expect(await ask('api.example.com')).toBe('200');
  w.publicFails = false;

  w.public = async () => { expect(await throughCloudflare()).toBe('200'); };
  await w.apply(on);
  expect(await throughCloudflare()).toBe('200');
  expect(await ask('api.example.com')).toBe('refused');
  const other = await generatePull('other-server', zone), twin = await generatePull('prod', zone);
  expect(await ask('api.example.com', { certificate: other.cert, key: other.key })).toBe('refused');
  // Same names, another CA key: the name alone is worth nothing.
  expect(await ask('api.example.com', { certificate: twin.cert, key: twin.key })).toBe('refused');
  // The unprotected site of the same edge is unchanged and cannot be used to
  // reach the protected one.
  expect(await ask('www.example.com')).toBe('200');
  expect(await ask('www.example.com', undefined, 'api.example.com')).toBe('421');
  expect(await ask('www.example.com', sent(), 'api.example.com')).toBe('421');
  expect(await ask('unknown.example.com', undefined, 'api.example.com')).toBe('refused');
  expect(await ask('127.0.0.1', undefined, 'api.example.com')).toBe('refused');
  await verifyOrigin(on);

  // Renewal: Caddy accepts the old and the new certificate while Cloudflare switches.
  await age(w, 30);
  await w.sync();
  await run(['docker', 'exec', id, 'caddy', 'reload', '--force', '--config', '/etc/caddy/Caddyfile']);
  const old = { ...w.cf.certificates.find((c) => c.id === (w.cf.hosts.get('api.example.com')!.cert_id))! };
  expect(await ask('api.example.com', old)).toBe('200');
  const during: string[] = [];
  w.public = async () => {
    const value = (await loadPull(w.state, zone))!;
    during.push(await ask('api.example.com', old), await ask('api.example.com', { certificate: value.next!.cert, key: value.next!.key }));
  };
  await w.apply(on);
  expect(during).toEqual(['200', '200']);
  const renewed = sent();
  expect(renewed.certificate).not.toBe(old.certificate);
  expect(new X509Certificate(renewed.certificate).fingerprint256).not.toBe(new X509Certificate(old.certificate).fingerprint256);
  expect(await ask('api.example.com', old)).toBe('200');
  w.public = async () => {};
  w.now = () => Date.now() + 2 * 3600_000;
  await w.apply(on);
  expect(await ask('api.example.com', old)).toBe('refused');
  expect(await throughCloudflare()).toBe('200');

  // A renewed server certificate is served, though the Caddyfile text is the same.
  const before = await served();
  w.pairs.web = await selfSigned(w.dir, ['www.example.com']);
  await w.apply(on);
  expect(await served()).toBe(new X509Certificate(w.pairs.web.cert).fingerprint256);
  expect(await served()).not.toBe(before);

  // Maintenance keeps the requirement, and the origin check still shows the certificate.
  await setMaintenance(on, { domains: 'all', retryAfterSeconds: 60 });
  expect(await throughCloudflare()).toBe('503');
  expect(await ask('api.example.com')).toBe('refused');
  await verifyOrigin(on);
  await clearMaintenance(on);
  expect(await throughCloudflare()).toBe('200');

  await w.apply(off);
  expect(await ask('api.example.com')).toBe('200');
  expect(w.broken).toEqual([]);
}, 600_000);
