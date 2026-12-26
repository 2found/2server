// Authenticated Origin Pulls against a fake Cloudflare and a VM whose edge
// scripts are the real ones, run by a fake `ssh` on a temporary edge root.
// `docker` is a stub, or (with `container`) the real one in front of a real Caddy.
import { X509Certificate } from 'node:crypto';
import { existsSync,readFileSync,readdirSync } from 'node:fs';
import { chmod,mkdir,mkdtemp,readdir,readFile,readlink,rm,symlink,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema,type Config } from '../../src/modules/config/application/config';
import { originPullOperations,prepareOriginPull } from '../../src/modules/domains/application/origin-pull';
import { domainOperations,reconcileDomains } from '../../src/modules/domains/application/reconcile';
import { cacheRule,Cloudflare,type DomainPlan } from '../../src/modules/domains/infrastructure/cloudflare';
import { caName,loadPull,savePull } from '../../src/modules/domains/infrastructure/origin-pull-pki';
import { run } from '../../src/shared/infrastructure/process';

export const zone = 'example.com';
export const domain = (name: string, hosts: string[], originPull?: boolean) =>
  ({ name, zone, hosts, upstream: { kind: 'proxy' as const, target: 'localhost:8081' }, ...(originPull === undefined ? {} : { originPull }) });
export const config = (domains: ReturnType<typeof domain>[], edge: Record<string, unknown> = {}) =>
  configSchema.parse({ version: 1, name: 'prod', ssh: { kind: 'ssh', host: '192.0.2.10', user: 'operator' }, edge: { mode: 'managed', ...edge }, domains });

export async function selfSigned(dir: string, hosts: string[]) {
  await run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '90', '-keyout', join(dir, 'key'), '-out', join(dir, 'cert'),
    '-subj', `/CN=${hosts[0]}`, '-addext', `subjectAltName=${hosts.map((h) => 'DNS:' + h).join(',')}`]);
  return { cert: await readFile(join(dir, 'cert'), 'utf8'), key: await readFile(join(dir, 'key'), 'utf8') };
}

type Stored = { id: string; certificate: string; key: string; status: string; polls: number };
type Bound = { cert_id: string; enabled: boolean; status: string; polls: number };
// Per-hostname Authenticated Origin Pulls, with the statuses passing through
// their pending values before "active".
export class FakeCloudflare {
  certificates: Stored[] = [];
  hosts = new Map<string, Bound>();
  calls: string[] = [];
  // Return true to answer this call with a failure.
  fail: (method: string, path: string, body?: any) => boolean = () => false;
  certificateStays?: string;
  associationStays?: string;
  after: () => void = () => {};
  private ids = 0;
  client = new Cloudflare('origin-token', (async (url: string, init: any) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith('/zones')) return new Response(JSON.stringify({ success: true, result: [{ id: 'z1', name: zone, status: 'active' }] }));
    const path = pathname.replace('/client/v4/zones/z1/origin_tls_client_auth/hostnames', '') || '/';
    const body = init.body ? JSON.parse(init.body) : undefined;
    this.calls.push(`${init.method} ${path}`);
    const answer = (result: unknown, status = 200) => new Response(JSON.stringify(
      status === 200 ? { success: true, result } : { success: false, errors: [{ code: 1000 }] }), { status });
    if (this.fail(init.method, path, body)) return answer(null, 500);
    try {
      if (path === '/certificates' && init.method === 'GET') {
        for (const c of this.certificates) if (c.status === 'pending_deployment' && ++c.polls > 1) c.status = this.certificateStays ?? 'active';
        return answer(this.certificates.map(({ id, certificate, status }) => ({ id, certificate, status, private_key: 'never' })));
      }
      if (path === '/certificates') {
        const row = { id: `cert-${++this.ids}`, certificate: body.certificate, key: body.private_key, status: 'pending_deployment', polls: 0 };
        this.certificates.push(row);
        return answer({ id: row.id, status: row.status });
      }
      if (path.startsWith('/certificates/')) {
        const id = path.slice('/certificates/'.length);
        if ([...this.hosts.values()].some((h) => h.cert_id === id)) return answer(null, 400);
        this.certificates = this.certificates.filter((c) => c.id !== id);
        return answer({ id });
      }
      if (init.method === 'PUT') {
        for (const { hostname, cert_id, enabled } of body.config) {
          if (enabled === null) this.hosts.delete(hostname);
          else this.hosts.set(hostname, { cert_id, enabled, status: 'pending_deployment', polls: 0 });
        }
        return answer([]);
      }
      const host = decodeURIComponent(path.slice(1)), bound = this.hosts.get(host);
      if (!bound) return answer(null, 404);
      if (bound.status === 'pending_deployment' && ++bound.polls > 1) bound.status = this.associationStays ?? 'active';
      return answer({ hostname: host, cert_id: bound.cert_id, enabled: bound.enabled, status: bound.status });
    } finally { this.after(); }
  }) as unknown as typeof fetch);
  // What Cloudflare presents to the origin for this host. A new association is
  // sent only once it is active; until then the one before is.
  private sent = new Map<string, Stored>();
  presented(host: string): Stored | undefined {
    const bound = this.hosts.get(host);
    if (!bound?.enabled) { this.sent.delete(host); return undefined; }
    if (bound.status === 'active') this.sent.set(host, this.certificates.find((c) => c.id === bound.cert_id)!);
    return this.sent.get(host);
  }
}

const mv = process.platform === 'darwin' ? 'gmv' : 'mv';
export const shellTools = ['bash', 'jq', 'flock', mv, 'openssl'].every((tool) => !!Bun.which(tool));
const spawn = Bun.spawn;
export const restoreSpawn = () => { Bun.spawn = spawn; };

export async function vm(c: Config, options: { container?: string } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'two-origin-pull-'));
  const root = join(dir, 'edge'), bin = join(dir, 'bin'), state = join(dir, 'state'), log = join(dir, 'docker.log');
  await mkdir(join(root, 'releases/initial/sites'), { recursive: true });
  await mkdir(join(root, 'apps'), { recursive: true });
  await mkdir(bin);
  await mkdir(state);
  await writeFile(join(root, 'owner'), c.name + '\n');
  await symlink('releases/initial', join(root, 'current'));
  const script = async (name: string, body: string) => { await writeFile(join(bin, name), `#!/bin/bash\n${body}\n`); await chmod(join(bin, name), 0o755); };
  await script('ssh', `cmd="\${@: -1}"
rewrite() { sed -e 's#/opt/2server/edge#${root}#g' -e 's#/var/lock/2server-edge.lock#${root}/edge.lock#g' -e 's#/var/lock/2server-move.lock#${root}/move.lock#g' -e 's#mv -Tf#${mv} -Tf#g' -e 's#sudo -n ##'; }
if [ "$cmd" = "sudo -n bash -se" ]; then rewrite | bash -se; else bash -c "$(printf '%s' "$cmd" | rewrite)"; fi`);
  if (options.container) {
    const docker = Bun.which('docker');
    // The tree is copied in before each validate, not bind-mounted: Docker
    // Desktop keeps serving a switched symlink from its cache.
    await script('sync-edge', `'${docker}' exec ${options.container} sh -c 'rm -rf /etc/2server/*' && '${docker}' cp '${root}/.' ${options.container}:/etc/2server/`);
    await script('docker', `echo "$*" >> '${log}'
# The host cannot reach a container's address on every platform.
case "$1 $2" in "inspect -f") exit 1 ;; esac
case "$*" in *"caddy validate"*|*"caddy reload"*) '${join(bin, 'sync-edge')}' ;; esac
exec '${docker}' "$@"`);
  } else {
    // curl in a container: refused when the site demands a certificate and none
    // is shown; a shown one is checked against what that site trusts.
    await script('docker', `echo "$*" >> '${log}'
case "$*" in
  *"caddy validate"*) [ ! -e '${dir}/invalid' ] ;;
  *curlimages/curl*)
    [ ! -e '${dir}/unreachable' ] || { printf 000; exit 7; }
    [ ! -e '${dir}/bare-accepted' ] || { printf 200; exit 0; }
    host=; mount=; cert=client.pem; args=("$@")
    for ((i=0; i<\${#args[@]}; i++)); do
      case "\${args[i]}" in --connect-to) host=\${args[i+1]%%:*} ;; -v) mount=\${args[i+1]%%:/two-client:ro} ;; --cert) cert=\${args[i+1]##*/} ;; esac
    done
    for f in '${root}'/current/sites/*.caddy; do
      head -n1 "$f" | tr -d '{' | tr ', ' '\\n\\n' | grep -qxF "$host" || continue
      name=$(basename "$f" .caddy)
      if grep -q '^      mode require_and_verify$' "$f"; then
        [ -n "$mount" ] || { printf 000; exit 56; }
        openssl verify -CAfile '${root}'/current/tls/"$name"/client-ca.pem -purpose sslclient "$mount/$cert" >/dev/null 2>&1 || { printf 000; exit 56; }
      fi
    done
    printf 200 ;;
esac`);
  }
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const cf = new FakeCloudflare();
  // Never a moment where the origin demands a certificate Cloudflare does not send.
  const broken: string[] = [];
  const check = (when: string) => {
    const sites = join(root, 'current/sites');
    for (const file of existsSync(sites) ? readdirSync(sites).filter((f) => f.endsWith('.caddy')) : []) {
      const text = readFileSync(join(sites, file), 'utf8');
      if (!text.includes('mode require_and_verify')) continue;
      const tls = join(root, 'current/tls', file.slice(0, -'.caddy'.length));
      const bundle = readFileSync(join(tls, 'client-ca.pem'), 'utf8').split(/(?<=-----END CERTIFICATE-----\n)/).filter((p) => p.trim());
      // Hosts no visitor reaches yet have no DNS record.
      for (const host of text.split('\n')[0]!.replace(/\s*\{$/, '').split(', ').filter((h) => world.live.has(h))) {
        const sent = cf.presented(host);
        if (!sent || !bundle.some((ca) => new X509Certificate(sent.certificate).verify(new X509Certificate(ca).publicKey)))
          broken.push(`${when}: ${host} demands a certificate Cloudflare does not send`);
      }
    }
  };
  cf.after = () => check(`after ${cf.calls.at(-1)}`);
  let sshCalls = 0;
  Bun.spawn = ((args: string[], opts: any) => {
    if (args[0] !== 'ssh') return spawn(args, opts);
    const n = ++sshCalls;
    const child = spawn([join(bin, 'ssh'), ...args.slice(1)], { ...opts, env });
    void child.exited.then(() => check(`after ssh ${n}`));
    return child;
  }) as typeof Bun.spawn;

  const pairs: Record<string, { cert: string; key: string }> = {};
  const events: string[] = [];
  const world = { dir, root, state, bin, cf, events, broken, pairs, now: () => Date.now(),
    // Hosts that already have a proxied DNS record.
    live: new Set<string>(),
    publicFails: false, dnsFails: false,
    public: async (_c: Config) => {},
    current: (path: string) => readFile(join(root, 'current', path), 'utf8'),
    release: () => readlink(join(root, 'current')),
    dockerLog: () => readFile(log, 'utf8').catch(() => ''),
    sync: () => run([join(bin, 'sync-edge')]),
    close: () => rm(dir, { recursive: true, force: true }),
    pullOperations: () => ({ ...originPullOperations, sleep: async () => {}, now: () => world.now() }),
    plans: (cfg: Config): DomainPlan[] => cfg.domains.map((d) => ({
      domain: d, zoneId: 'z1', sslChange: false, rule: cacheRule(cfg.name, d),
      dns: d.hosts.map((host) => ({ host, change: !world.live.has(host) })),
    })),
    apply: async (cfg: Config, merge = false) => {
      for (const d of cfg.domains) pairs[d.name] ??= await selfSigned(dir, d.hosts);
      const ops: typeof domainOperations = {
        ...domainOperations,
        certificate: async (_cf, d) => pairs[d.name]!,
        originPull: (c2, s, plans) => prepareOriginPull(c2, s, plans, cf.client, world.pullOperations()),
        applyPolicies: async () => {},
        publishDns: async (_cf, c2) => {
          events.push('dns');
          if (world.dnsFails) throw Error('DNS publish failed');
          for (const d of c2.domains) for (const h of d.hosts) world.live.add(h);
          check('after DNS');
        },
        verifyPublic: async (c2) => {
          events.push('public');
          if (world.publicFails) throw Error('public verification failed');
          await world.public(c2);
        },
      };
      process.env[cfg.cloudflare.originTokenEnv] = 'origin-token';
      return reconcileDomains(cfg, state, cf.client, world.plans(cfg), {}, merge, ops);
    },
  };
  return world;
}
export type Vm = Awaited<ReturnType<typeof vm>>;

// A certificate with little time left, in place of the one just made.
export async function age(w: Vm, days: number) {
  const dir = join(w.dir, 'old');
  await run(['mkdir', '-p', dir]);
  await writeFile(join(dir, 'ext'), 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n');
  await writeFile(join(dir, 'leaf'), 'basicConstraints=critical,CA:FALSE\nextendedKeyUsage=clientAuth\n');
  const at = (f: string) => join(dir, f);
  for (const [name, subject] of [['ca', caName('prod', zone)], ['key', 'leaf']])
    await run(['openssl', 'req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', at(`${name}.pem`), '-out', at(`${name}.csr`), '-subj', `/CN=${subject}`]);
  await run(['openssl', 'x509', '-req', '-sha256', '-in', at('ca.csr'), '-signkey', at('ca.pem'), '-days', '3650', '-extfile', at('ext'), '-out', at('ca.crt')]);
  await run(['openssl', 'x509', '-req', '-sha256', '-in', at('key.csr'), '-CA', at('ca.crt'), '-CAkey', at('ca.pem'), '-set_serial', '7', '-days', String(days), '-extfile', at('leaf'), '-out', at('leaf.crt')]);
  const value = (await loadPull(w.state, zone))!;
  const old = { ca: await readFile(at('ca.crt'), 'utf8'), cert: await readFile(at('leaf.crt'), 'utf8'), key: await readFile(at('key.pem'), 'utf8'), id: value.current.id! };
  await savePull(w.state, { ...value, current: old });
  // As if this older certificate had been the one in place all along.
  const row = w.cf.certificates.find((c) => c.id === old.id)!;
  Object.assign(row, { certificate: old.cert, key: old.key });
  for (const d of await readdir(join(w.root, 'current/tls'))) {
    if (!(await readdir(join(w.root, 'current/tls', d))).includes('client.pem')) continue;
    await writeFile(join(w.root, 'current/tls', d, 'client-ca.pem'), old.ca);
    await writeFile(join(w.root, 'current/tls', d, 'client.pem'), old.cert);
    await writeFile(join(w.root, 'current/tls', d, 'client-key.pem'), old.key);
  }
  return old;
}
