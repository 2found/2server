// Authenticated Origin Pulls: the order of the two sides, rollback at every
// step, renewal and removal. The fixture checks after every SSH and Cloudflare
// call that the origin never demands a certificate Cloudflare is not sending.
import { afterAll,afterEach,beforeAll,expect,test } from 'bun:test';
import { X509Certificate } from 'node:crypto';
import { readdir,readFile,stat,writeFile,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { associationsStale,originPullOperations,releaseOriginPull } from '../src/modules/domains/application/origin-pull';
import { setMaintenance,clearMaintenance } from '../src/modules/domains/application/maintenance';
import { domainChanges,unchangedOperations } from '../src/modules/domains/application/unchanged';
import { domainSchema } from '../src/modules/domains/domain/schema';
import { cacheRule,policiesCurrent,type DomainPlan } from '../src/modules/domains/infrastructure/cloudflare';
import { readEdgeDigests } from '../src/modules/domains/infrastructure/edge';
import { caName,generatePull,loadPull } from '../src/modules/domains/infrastructure/origin-pull-pki';
import { configSchema } from '../src/modules/config/application/config';
import { edgeAnswersMarker } from '../src/modules/move/infrastructure/host';
import { run } from '../src/shared/infrastructure/process';
import { doctorVm,enddate,NOW } from './fixtures/doctor';
import { age,config,domain,restoreSpawn,shellTools,vm,zone,type Vm } from './fixtures/origin-pull';

const shell = shellTools ? test : test.skip;
let worlds: Vm[] = [];
let cleanup: (() => Promise<unknown>)[] = [];
const saved = process.env.TWO_SERVER_SSH_MUX;
beforeAll(() => { process.env.TWO_SERVER_SSH_MUX = '0'; });
afterAll(() => { if (saved === undefined) delete process.env.TWO_SERVER_SSH_MUX; else process.env.TWO_SERVER_SSH_MUX = saved; });
afterEach(async () => {
  restoreSpawn();
  for (const w of worlds.splice(0)) await w.close();
  for (const close of cleanup.splice(0)) await close();
});

const api = (on?: boolean) => domain('api', ['api.example.com', 'v2.example.com'], on);
const web = (on?: boolean) => domain('web', ['www.example.com'], on);
async function world(domains = [api(true)]) {
  const c = config(domains), w = await vm(c);
  worlds.push(w);
  return { c, w };
}
// The domain published without the feature, as before this release.
async function published(domains = [api()]) {
  const made = await world(domains);
  await made.w.apply(made.c);
  made.w.cf.calls.length = 0;
  made.w.events.length = 0;
  return made;
}
const enforced = async (w: Vm, name = 'api') => (await w.current(`sites/${name}.caddy`)).includes('mode require_and_verify');
const writes = (w: Vm) => w.cf.calls.filter((call) => !call.startsWith('GET'));
const pullDirs = async (w: Vm) => (await readdir(join(w.state, 'certificates')).catch(() => [])).filter((n) => n.startsWith('aop-'));
const cas = async (w: Vm, name = 'api') => (await w.current(`tls/${name}/client-ca.pem`)).split('-----BEGIN CERTIFICATE-----').length - 1;

test('originPull is written only when used', () => {
  const off = domainSchema.parse(api(false));
  expect('originPull' in off).toBe(false);
  expect('originPull' in domainSchema.parse(api())).toBe(false);
  expect(domainSchema.parse(api(true)).originPull).toBe(true);
});

test('the certificate is a CA with one client leaf, made without keeping the CA key', async () => {
  const made = await generatePull('prod', zone);
  const ca = new X509Certificate(made.ca), leaf = new X509Certificate(made.cert);
  expect(ca.ca).toBe(true);
  expect(leaf.ca).toBe(false);
  expect(leaf.issuer).toBe(`CN=${caName('prod', zone)}`);
  expect(leaf.keyUsage).toEqual(['1.3.6.1.5.5.7.3.2']);
  expect(leaf.publicKey.asymmetricKeyType).toBe('rsa');
  const days = (c: X509Certificate) => Math.round((Date.parse(c.validTo) - Date.now()) / 86400_000);
  expect(days(leaf)).toBe(365);
  expect(days(ca)).toBe(3650);
  expect(Object.keys(made).sort()).toEqual(['ca', 'cert', 'key']);
});

shell('a server that does not use it sends nothing to Cloudflare and asks the VM nothing new', async () => {
  const { c, w } = await world([api()]);
  let reads = 0;
  const original = originPullOperations.readProtected;
  originPullOperations.readProtected = async (...a) => { reads++; return original(...a); };
  try { await w.apply(c); } finally { originPullOperations.readProtected = original; }
  expect(w.cf.calls).toEqual([]);
  expect(reads).toBe(0);
  expect(await w.current('sites/api.caddy')).not.toContain('client_auth');
  expect(await pullDirs(w)).toEqual([]);
});

shell('enabling confirms Cloudflare before the edge demands the certificate; a second apply changes nothing', async () => {
  const { w } = await published();
  const c = config([api(true)]);
  await w.apply(c);
  expect(w.broken).toEqual([]);
  expect(writes(w)).toEqual(['POST /certificates', 'PUT /']);
  expect(await enforced(w)).toBe(true);
  for (const host of c.domains[0]!.hosts) expect(w.cf.presented(host)?.id).toBe('cert-1');
  // The pair is root-only in the release, and in the portable state.
  for (const file of ['client-ca.pem', 'client.pem', 'client-key.pem'])
    expect((await stat(join(w.root, 'current/tls/api', file))).mode & 0o777).toBe(0o600);
  const [dir] = await pullDirs(w);
  expect((await stat(join(w.state, 'certificates', dir!, 'pair.json'))).mode & 0o777).toBe(0o600);
  const value = (await loadPull(w.state, zone))!;
  expect(value.current.id).toBe('cert-1');
  expect(value.next).toBeUndefined();
  // Probes show the certificate by file, never by value, and ask once without it.
  const log = await w.dockerLog();
  expect(log).toContain('--cert /two-client/client.pem --key /two-client/client-key.pem');
  expect(log).not.toContain('PRIVATE KEY');

  w.cf.calls.length = 0;
  await w.apply(c);
  expect(writes(w)).toEqual([]);
  expect(await enforced(w)).toBe(true);
  expect(w.broken).toEqual([]);
});

shell('a new domain is associated before its first release and its DNS record', async () => {
  const { c, w } = await world();
  await w.apply(c);
  expect(w.broken).toEqual([]);
  expect(await enforced(w)).toBe(true);
});

const before = async (w: Vm) => ({ site: await w.current('sites/api.caddy'), hosts: [...w.cf.hosts.keys()] });
const steps: [string, (w: Vm) => Promise<void> | void, RegExp][] = [
  ['the upload fails', (w) => { w.cf.fail = (m, p) => m === 'POST' && p === '/certificates'; }, /Cloudflare POST/],
  ['the certificate never becomes active', (w) => { w.cf.certificateStays = 'deployment_timed_out'; }, /did not activate/],
  ['the association fails', (w) => { w.cf.fail = (m) => m === 'PUT'; }, /Cloudflare PUT/],
  ['a hostname never becomes active', (w) => { w.cf.associationStays = 'deployment_timed_out'; }, /did not activate/],
  ['the release is invalid', (w) => writeFile(join(w.dir, 'invalid'), ''), /./],
  ['the origin accepts a request without the certificate', (w) => writeFile(join(w.dir, 'bare-accepted'), ''), /without the client certificate/],
  ['the origin does not answer', (w) => writeFile(join(w.dir, 'unreachable'), ''), /./],
  ['DNS publication fails', (w) => { w.dnsFails = true; }, /DNS publish failed/],
  ['the public check fails', (w) => { w.publicFails = true; }, /public verification failed/],
];
for (const [name, break_, message] of steps)
  shell(`enable rolls back when ${name}`, async () => {
    const { w } = await published();
    const was = await before(w);
    await break_(w);
    await expect(w.apply(config([api(true)]))).rejects.toThrow(message);
    expect(w.broken).toEqual([]);
    expect(await before(w)).toEqual(was);
    for (const host of ['api.example.com', 'v2.example.com']) expect(w.cf.presented(host)).toBeUndefined();
  });

shell('a retry after a failure reuses the uploaded certificate', async () => {
  const { w } = await published();
  w.publicFails = true;
  await expect(w.apply(config([api(true)]))).rejects.toThrow('public');
  w.publicFails = false;
  await w.apply(config([api(true)]));
  expect(w.cf.certificates.map((c) => c.id)).toEqual(['cert-1']);
  expect(await enforced(w)).toBe(true);
  expect(w.broken).toEqual([]);
});

shell('a copy Cloudflare gave up on is uploaded again, not waited for', async () => {
  const { w } = await published();
  w.cf.certificateStays = 'deployment_timed_out';
  await expect(w.apply(config([api(true)]))).rejects.toThrow('did not activate');
  delete w.cf.certificateStays;
  await w.apply(config([api(true)]));
  expect(w.cf.presented('api.example.com')?.id).toBe('cert-2');
  expect(w.broken).toEqual([]);
});

shell('disabling stops demanding first, then voids the association and removes the certificate', async () => {
  const { w } = await published();
  await w.apply(config([api(true)]));
  w.cf.calls.length = 0;
  const order: string[] = [];
  w.cf.after = () => { const call = w.cf.calls.at(-1)!; if (!call.startsWith('GET')) order.push(call); };
  w.public = async () => { order.push(`public, edge demands: ${await enforced(w)}`); };
  await w.apply(config([api()]));
  expect(order).toEqual(['public, edge demands: false', 'PUT /', 'DELETE /certificates/cert-1']);
  expect([...w.cf.hosts.keys()]).toEqual([]);
  expect(await pullDirs(w)).toEqual([]);
  expect(await readdir(join(w.root, 'current/tls/api'))).not.toContain('client-key.pem');
});

shell('disabling one domain of a zone keeps the certificate for the other', async () => {
  const { w } = await published([api(), web()]);
  await w.apply(config([api(true), web(true)]));
  // As "create domain" does: only the selected domain, merged into the release.
  await w.apply(config([web()]), true);
  expect(w.broken).toEqual([]);
  expect(await enforced(w, 'api')).toBe(true);
  expect(await enforced(w, 'web')).toBe(false);
  expect([...w.cf.hosts.keys()].sort()).toEqual(['api.example.com', 'v2.example.com']);
  expect(w.cf.certificates).toHaveLength(1);
  expect(await pullDirs(w)).toHaveLength(1);
});

shell('a failed disable demands the certificate again and leaves Cloudflare sending it', async () => {
  const { w } = await published();
  await w.apply(config([api(true)]));
  w.cf.calls.length = 0;
  w.publicFails = true;
  await expect(w.apply(config([api()]))).rejects.toThrow('public');
  expect(await enforced(w)).toBe(true);
  expect(writes(w)).toEqual([]);
  expect(w.broken).toEqual([]);
});

shell('a Cloudflare failure after the edge stopped demanding is a warning, and the next apply finishes', async () => {
  const { w } = await published();
  await w.apply(config([api(true)]));
  w.cf.fail = (m) => m === 'PUT';
  await w.apply(config([api()]));
  expect(await enforced(w)).toBe(false);
  expect(w.cf.hosts.size).toBe(2);
  expect(await pullDirs(w)).toHaveLength(1);
  w.cf.fail = () => false;
  await w.apply(config([api()]));
  expect(w.cf.hosts.size).toBe(0);
  expect(await pullDirs(w)).toEqual([]);
});

async function renewing(domains = [api(true)], days = 59) {
  const { w } = await published(domains.map((d) => ({ ...d, originPull: undefined as unknown as boolean })));
  await w.apply(config(domains));
  const old = await age(w, days);
  w.cf.calls.length = 0;
  return { w, old };
}

shell('a certificate with 61 days left stays', async () => {
  const { w, old } = await renewing([api(true)], 61);
  await w.apply(config([api(true)]));
  expect(writes(w)).toEqual([]);
  expect((await loadPull(w.state, zone))!.current.cert).toBe(old.cert);
});

shell('renewal trusts both CAs before Cloudflare switches, and drops the old one a later apply', async () => {
  const { w, old } = await renewing();
  const seen: string[] = [];
  w.cf.after = () => {
    const call = w.cf.calls.at(-1)!;
    if (call === 'PUT /') seen.push(call);
  };
  const original = originPullOperations.probeOrigin;
  originPullOperations.probeOrigin = async (...a) => { seen.push(`probe ${a[1].map((x) => x.host).join(',')} trusting ${await cas(w)}`); return original(...a); };
  try { await w.apply(config([api(true)])); } finally { originPullOperations.probeOrigin = original; }
  expect(seen).toEqual(['probe api.example.com,v2.example.com trusting 2', 'PUT /']);
  expect(w.broken).toEqual([]);
  expect(await cas(w)).toBe(2);
  expect((await w.dockerLog()).includes('--cert /two-client/client-next.pem')).toBe(true);
  expect(await readdir(join(w.root, 'current/tls/api'))).not.toContain('client-next-key.pem');
  const value = (await loadPull(w.state, zone))!;
  expect(value.current.cert).not.toBe(old.cert);
  expect(value.retired).toEqual(['cert-1']);
  expect(w.cf.presented('api.example.com')?.id).toBe('cert-2');
  expect(w.cf.certificates.map((c) => c.id)).toEqual(['cert-1', 'cert-2']);

  w.now = () => Date.now() + 2 * 3600_000;
  await w.apply(config([api(true)]));
  expect(await cas(w)).toBe(1);
  expect(w.cf.certificates.map((c) => c.id)).toEqual(['cert-2']);
  expect((await loadPull(w.state, zone))!.retired).toEqual([]);
  expect(w.broken).toEqual([]);
});

shell('renewal from one domain also moves the other protected domains of the zone', async () => {
  const { w } = await renewing([api(true), web(true)]);
  await w.apply(config([web(true)]), true);
  expect(w.broken).toEqual([]);
  expect(await cas(w, 'api')).toBe(2);
  for (const host of ['api.example.com', 'v2.example.com', 'www.example.com']) expect(w.cf.presented(host)?.id).toBe('cert-2');
});

for (const [name, break_] of [
  ['the new certificate does not work at the origin', (w: Vm) => writeFile(join(w.dir, 'unreachable'), '')],
  ['the upload fails', (w: Vm) => { w.cf.fail = (m, p) => m === 'POST' && p === '/certificates'; }],
  ['the association never becomes active', (w: Vm) => { w.cf.associationStays = 'deployment_timed_out'; }],
  ['the public check fails', (w: Vm) => { w.publicFails = true; }],
] as const)
  shell(`renewal keeps Cloudflare and the origin agreeing when ${name}`, async () => {
    const { w, old } = await renewing();
    await break_(w);
    await expect(w.apply(config([api(true)]))).rejects.toThrow();
    expect(w.broken).toEqual([]);
    expect(await enforced(w)).toBe(true);
    // Written back to the old certificate; while that deploys, the edge still trusts both.
    for (const host of ['api.example.com', 'v2.example.com']) expect(w.cf.hosts.get(host)).toMatchObject({ cert_id: old.id, enabled: true });
    expect((await loadPull(w.state, zone))!.current.cert).toBe(old.cert);
    // The leaf doctor reads is still the one Cloudflare is meant to send.
    expect(await w.current('tls/api/client.pem')).toBe(old.cert);
  });

shell('a lost state file is recovered from without refusing Cloudflare', async () => {
  const { w } = await published();
  await w.apply(config([api(true)]));
  await rm(join(w.state, 'certificates'), { recursive: true });
  await w.apply(config([api(true)]));
  expect(w.broken).toEqual([]);
  expect(await cas(w)).toBe(2);
  expect(w.cf.presented('api.example.com')?.id).toBe('cert-2');
});

shell('an association 2server did not make is refused before anything changes', async () => {
  const { w } = await published();
  const other = await generatePull('other-server', zone);
  w.cf.certificates.push({ id: 'theirs', certificate: other.cert, key: other.key, status: 'active', polls: 0 });
  w.cf.hosts.set('api.example.com', { cert_id: 'theirs', enabled: true, status: 'active', polls: 0 });
  const was = await w.release();
  await expect(w.apply(config([api(true)]))).rejects.toThrow('did not make');
  expect(writes(w)).toEqual([]);
  expect(await w.release()).toBe(was);
  expect(await pullDirs(w)).toEqual([]);
});

shell('a DNS-only record is refused: visitors would reach the origin without a certificate', async () => {
  const { w } = await published();
  const plans = w.plans;
  w.plans = (cfg) => plans(cfg).map((p) => ({ ...p, dns: p.dns.map((d) => ({ ...d, existing: { id: 'r', name: d.host, type: 'A', content: '192.0.2.10', proxied: false } })) }));
  const was = await w.release();
  await expect(w.apply(config([api(true)]))).rejects.toThrow('DNS only');
  expect(w.cf.calls).toEqual([]);
  expect(await w.release()).toBe(was);
});

shell('retiring the last protected domain of a zone removes its association and certificate', async () => {
  const { w } = await published([api(), web()]);
  await w.apply(config([api(true), web(true)]));
  const remove = async (name: string) => {
    // What retireDomain leaves: the site is gone from the edge.
    await rm(join(w.root, 'current/sites', `${name}.caddy`));
    const all = config([api(true), web(true)]);
    await releaseOriginPull(all, all.domains.find((d) => d.name === name)!, w.state, () => w.cf.client, w.pullOperations());
  };
  const both = await remove('web').then(() => [...w.cf.hosts.keys()].sort());
  expect(both).toEqual(['api.example.com', 'v2.example.com']);
  expect(w.cf.certificates).toHaveLength(1);
  await rm(join(w.root, 'current/sites/api.caddy'));
  const last = config([api(true)]);
  await releaseOriginPull(last, last.domains[0]!, w.state, () => w.cf.client, w.pullOperations());
  expect(w.cf.hosts.size).toBe(0);
  expect(w.cf.certificates).toEqual([]);
  expect(await pullDirs(w)).toEqual([]);
});

shell('maintenance keeps demanding the certificate, through a deploy that turns the feature on', async () => {
  const { w } = await published();
  const off = config([api()]);
  await setMaintenance(off, { domains: 'all', retryAfterSeconds: 60 });
  await w.apply(config([api(true)]));
  expect(w.broken).toEqual([]);
  const held = await w.current('sites/api.caddy');
  expect(held).toContain('status 503');
  expect(held).toContain('mode require_and_verify');
  expect(held.match(/^  tls /gm)).toHaveLength(1);
  await clearMaintenance(config([api(true)]));
  expect(await enforced(w)).toBe(true);
  // And a plain held site is what it was before this release.
  await w.apply(config([api()]));
  await setMaintenance(off, { domains: 'all', retryAfterSeconds: 60 });
  const plain = await w.current('sites/api.caddy');
  expect(plain).not.toContain('client_auth');
  expect(plain).toContain('tls /etc/2server/current/tls/api/cert.pem');
});

shell('the unchanged check notices every side that is not in place', async () => {
  const { w } = await published();
  const c = config([api(true)]);
  await w.apply(c);
  // The server certificate is where certificate() would have stored it.
  await run(['mkdir', '-p', join(w.state, 'certificates/api')]);
  await writeFile(join(w.state, 'certificates/api/pair.json'), JSON.stringify(w.pairs.api));
  const d = c.domains[0]!;
  const rule = { ...cacheRule(c.name, d), id: 'r' };
  const plan: DomainPlan = { domain: d, zoneId: 'z1', sslChange: false, rule: cacheRule(c.name, d), ruleset: { id: 's', rules: [rule] },
    dns: d.hosts.map((host) => ({ host, change: false })) };
  expect(policiesCurrent(plan)).toBe(true);
  const ops = { ...unchangedOperations, auth: async () => ({}), inspect: async () => [plan],
    readEdge: readEdgeDigests,
    associations: (_c: unknown, plans: DomainPlan[], pulls: Parameters<typeof associationsStale>[2]) => associationsStale(w.cf.client, plans, pulls) };
  const reason = async () => { const r = await domainChanges(c, [d], w.state, ops); return 'reason' in r ? r.reason : 'unchanged'; };
  expect(await reason()).toBe('unchanged');
  await writeFile(join(w.root, 'current/tls/api/client.pem'), 'other');
  expect(await reason()).toBe('edge tls/api/client.pem differs');
  await w.apply(c);
  w.cf.hosts.delete('v2.example.com');
  expect(await reason()).toBe('api client certificate is not active at Cloudflare');
  await w.apply(c);
  expect(await reason()).toBe('unchanged');
  await age(w, 40);
  expect(await reason()).toBe('api origin-pull certificate needs issuing or renewal');
});

test('a source file with originPull passes validation of the whole configuration', () => {
  const parsed = configSchema.parse({ version: 1, name: 'prod', ssh: { kind: 'ssh', host: '192.0.2.10', user: 'u' }, edge: { mode: 'managed' }, domains: [api(false)] });
  expect(JSON.stringify(parsed)).not.toContain('originPull');
});

shell('the move check shows the client certificate to the sites that require it', async () => {
  const { w } = await published([api(), web()]);
  await w.apply(config([api(true)]));
  await writeFile(join(w.bin, 'curl'), `#!/bin/bash\necho "$*" >> '${w.dir}/curl.log'\nprintf 'HTTP/2 503\\r\\nx-2server-maintenance: 1f2e3d4c\\r\\n'\n`, { mode: 0o755 });
  const to = config([api(true), web()]);
  await edgeAnswersMarker(to, ['api.example.com', 'www.example.com'], '1f2e3d4c');
  const [first, second] = (await readFile(join(w.dir, 'curl.log'), 'utf8')).split('\n');
  expect(first).toContain(`--cert ${w.root}/current/tls/api/client.pem --key ${w.root}/current/tls/api/client-key.pem`);
  expect(second).not.toContain('--cert');
});

test('doctor warns when the client certificate the edge holds is near its end', async () => {
  const machine = await doctorVm();
  cleanup.push(() => machine.close());
  const run = async () => (await machine.run({ only: ['origin-pull'] })).report;
  // No protected domain: not a check this server has.
  expect(await run()).toMatchObject({ findings: [], checked: [] });
  await machine.write('vm/srv/edge/current/tls/web/client.pem', 'certificate\n');
  const at = async (days: number) => {
    await machine.write('state/cert-client.pem', enddate(NOW + days * 86400));
    return (await run()).findings.map((f) => `${f.severity} ${f.id} ${f.subject}`);
  };
  expect(await at(31)).toEqual([]);
  expect(await at(29)).toEqual(['warning origin-pull-expiry web']);
  expect(await at(6)).toEqual(['critical origin-pull-expiry web']);
});
