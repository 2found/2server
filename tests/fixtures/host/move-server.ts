// The server the runtime test moves, and what the test looks at around it.
import { writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../../../src/modules/config/application/config';
import { acquire, fetchSnapshot, release, storeSnapshot } from '../../../src/modules/control/application/snapshot';
import { domainSchema } from '../../../src/modules/domains/domain/schema';
import { installDomains } from '../../../src/modules/domains/infrastructure/edge';
import { pgbackrestVersion } from '../../../src/modules/extensions/infrastructure/templates/postgres/pgbackrest';
import type { TestHost, TestHosts } from './hosts';

export const server = 'bs5jmove', host = 'api.example.test';
export const engines = { postgres: `two-${server}-postgres`, redis: `two-${server}-redis`, api: `two-${server}-api-blue` };
export const volume = `two-${server}-api-data-blue`, volumeData = `/var/lib/docker/volumes/${volume}/_data`;
export const disk = '/mnt/data', region = 'test-one-1';
export const trees = [volumeData, `${disk}/postgres`, '/opt/2server/data/redis'];
export const disks = [{ name: 'data', provider: { kind: 'gcp', project: 'test', zone: 'z-1', disk: 'data' }, device: '/dev/bs5j-data', mountPath: disk }];
// An App that was deleted before the move and left its volume behind.
export const removed = { volume: `two-${server}-gone-files-blue`, item: `volume:two-${server}-gone-files-blue` };

// Gives a host its own ext4 disk, mounted before Docker at every boot.
export const attachDisk = `truncate -s 3G /var/lib/docker/bs5j-disk.img; mkfs.ext4 -q /var/lib/docker/bs5j-disk.img
cat > /usr/local/sbin/bs5j-disk <<'SH'
#!/bin/sh
set -eu
for n in $(seq 0 31); do [ -e /dev/loop$n ] || mknod /dev/loop$n b 7 $n; done
mkdir -p ${disk}
mountpoint -q ${disk} || mount -o loop /var/lib/docker/bs5j-disk.img ${disk}
ln -sfn "$(findmnt -n -o SOURCE ${disk})" /dev/bs5j-data
SH
cat > /etc/systemd/system/bs5j-disk.service <<'UNIT'
[Unit]
Before=docker.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh /usr/local/sbin/bs5j-disk
[Install]
WantedBy=docker.service
UNIT
systemctl daemon-reload; systemctl enable -q --now bs5j-disk.service; mountpoint -q ${disk}`;

// Postgres with pgBackRest in it, told by its environment to find S3 at `address`.
// The product still writes the configuration for the real endpoint.
export async function repositoryImage(run: string, address: string): Promise<string> {
  const base = 'bs5j-postgres-base:18-bookworm', tag = `postgres:18-bs5j-${run}-bookworm`;
  const build = async (name: string, text: string) => {
    const p = Bun.spawn(['docker', 'build', '-q', '--label', 'two.exp=bs-5j1ldk4b', '-t', name, '-'], { stdin: new Blob([text]), stdout: 'ignore', stderr: 'pipe' });
    if (await p.exited !== 0) throw new Error(`building ${name} failed: ${(await new Response(p.stderr).text()).slice(-1500)}`);
  };
  if (await Bun.spawn(['docker', 'image', 'inspect', base], { stdout: 'ignore', stderr: 'ignore' }).exited !== 0)
    // The live repository only keeps the newest versions; its archive has the pinned one.
    await build(base, `FROM postgres:18.6-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \\
 && sed 's|http://apt.postgresql.org|https://apt-archive.postgresql.org|; s|bookworm-pgdg|bookworm-pgdg-archive|' /etc/apt/sources.list.d/pgdg.list > /etc/apt/sources.list.d/archive.list \\
 && apt-get update && apt-get install -y --no-install-recommends pgbackrest=${pgbackrestVersion} \\
 && rm -rf /etc/apt/sources.list.d/archive.list /var/lib/apt/lists/*
`);
  await build(tag, `FROM ${base}
ENV PGBACKREST_REPO1_STORAGE_HOST=${address} PGBACKREST_REPO1_STORAGE_VERIFY_TLS=n PGBACKREST_REPO1_S3_KEY_TYPE=shared PGBACKREST_REPO1_S3_KEY=test PGBACKREST_REPO1_S3_KEY_SECRET=test
`);
  return tag;
}

export interface Run { code: number | null; signal: string | null; out: string; err: string; json?: any }
// One CLI process. A hung one is killed, so it fails here and not as a test timeout.
export async function cli(script: string, cwd: string, env: Record<string, string | undefined>, args: string[]): Promise<Run> {
  const p = Bun.spawn([process.execPath, script, ...args], { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 480_000, killSignal: 'SIGTERM' });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  let json: unknown;
  if (args.includes('--json')) { try { json = JSON.parse(out); } catch { /* the assertion on `json` reports it */ } }
  return { code: p.signalCode ? null : p.exitCode, signal: p.signalCode, out, err, json };
}
// The CLI as an operator runs it: its own home, no provider credentials, and the
// product's own SSH connection reuse.
export function operatorEnv(home: string, extra: Record<string, string>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, DOCKER_CONFIG: join(homedir(), '.docker'), ...extra };
  delete env.TWO_SERVER_SSH_MUX;
  for (const key of Object.keys(env)) if (/^(CLOUDFLARE|CF_)/.test(key)) delete env[key];
  return env;
}
export async function local(args: string[], cwd?: string): Promise<string> {
  const p = Bun.spawn(args, { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${args.slice(0, 3).join(' ')} failed: ${err.slice(-2000)}`);
  return out;
}

const secret = () => crypto.randomUUID().replaceAll('-', '');
export const secrets = () => ({ POSTGRES_PASSWORD: secret(), POSTGRES_ADMIN_PASSWORD: secret(), POSTGRES_MIGRATION_PASSWORD: secret(),
  REDIS_PASSWORD: secret(), API_TOKEN: secret() });

// The App: busybox httpd with one CGI that appends to the volume and one that reads it.
const appCommand = ['sh', '-c', `mkdir -p /tmp/www/cgi-bin && echo ok > /tmp/www/index.html
cat > /tmp/www/cgi-bin/write <<'CGI'
#!/bin/sh
printf '%s\\n' "$QUERY_STRING" >> /data/writes.log && printf 'Content-Type: text/plain\\r\\n\\r\\nwrote\\n'
CGI
cat > /tmp/www/cgi-bin/read <<'CGI'
#!/bin/sh
printf 'Content-Type: text/plain\\r\\n\\r\\n'
printf 'token %s\\n' "$(printf %s "$API_TOKEN" | sha256sum | cut -c1-64)"
cat /data/seed.txt /data/writes.log
CGI
chmod +x /tmp/www/cgi-bin/write /tmp/www/cgi-bin/read
exec httpd -f -p 8080 -h /tmp/www`];

const doc = (kind: string, name: string, more: object) => ({ apiVersion: '2server.app/v1', kind, metadata: { name }, ...more });
const refs = (...keys: string[]) => Object.fromEntries(keys.map(key => [key, { provider: 'vm', key }]));
const documents = (postgresImage: string) => ({
  postgres: doc('Extension', 'postgres', { template: 'postgres',
    spec: { image: postgresImage, disk: 'data', dataPath: `${disk}/postgres`,
      backup: { engine: 'pgbackrest', destination: `s3://bs5j-backup/pgbackrest/${server}`, region }, passwordEnv: 'POSTGRES_PASSWORD', adminPasswordEnv: 'POSTGRES_ADMIN_PASSWORD',
      migrationPasswordEnv: 'POSTGRES_MIGRATION_PASSWORD', memoryMb: 256, cpus: 1 },
    secrets: refs('POSTGRES_PASSWORD', 'POSTGRES_ADMIN_PASSWORD', 'POSTGRES_MIGRATION_PASSWORD') }),
  redis: doc('Extension', 'redis', { template: 'redis',
    spec: { image: 'redis:8.2-alpine', passwordEnv: 'REDIS_PASSWORD', memoryMb: 128, maxmemoryMb: 32, cpus: 0.5 },
    secrets: refs('REDIS_PASSWORD') }),
  api: doc('App', 'api', { spec: { image: 'busybox:1.37', port: 8080, healthPath: '/', memoryMb: 64, cpus: 0.5, stopTimeoutSeconds: 10,
    drainSeconds: 0, secrets: refs('API_TOKEN'), volumeMounts: [{ name: 'data', mountPath: '/data' }], command: appCommand } }),
});
const gone = doc('App', 'gone', { spec: { image: 'busybox:1.37', port: 8080, healthPath: '/', memoryMb: 32, cpus: 0.2, stopTimeoutSeconds: 10, drainSeconds: 0,
  volumeMounts: [{ name: 'files', mountPath: '/files' }],
  command: ['sh', '-c', 'mkdir -p /tmp/www; echo ok > /tmp/www/index.html; echo invoice > /files/invoice.txt; exec httpd -f -p 8080 -h /tmp/www'] } });

export async function envFile(dir: string, name: string, values: Record<string, string>): Promise<string> {
  const file = join(dir, name);
  await writeFile(file, Object.entries(values).map(([k, v]) => `${k}=${v}\n`).join(''), { mode: 0o600 });
  return file;
}

// Bootstrap, secrets and the deploys through the CLI. The Domain needs
// Cloudflare, so its config entry is published and its edge release installed
// with the product's functions and a self-signed certificate.
export async function buildServer(o: { hosts: TestHosts; old: TestHost; dir: string; values: Record<string, string>; postgresImage: string;
  run: (args: string[]) => Promise<Run> }): Promise<void> {
  const { hosts, old, dir, values, run } = o, docs = documents(o.postgresImage);
  const ok = async (args: string[]) => {
    const result = await run(args);
    if (result.code !== 0) throw new Error(`${args.join(' ')} exited ${result.code}: ${result.err.slice(-3000)}${result.out.slice(-1000)}`);
  };
  const config = { ...hosts.config(old, server), disks } as Config;
  await writeFile(join(dir, 'server.json'), JSON.stringify(config));
  await ok(['server', 'bootstrap', '-f', 'server.json', '--apply']);
  for (const name of ['postgres', 'redis', 'api'] as const) {
    const keys = Object.keys(docs[name].kind === 'App' ? { API_TOKEN: 1 } : (docs[name] as any).secrets);
    await ok(['secret', 'set', '--app', name, '--env-file', await envFile(dir, `${name}.env`, Object.fromEntries(keys.map(k => [k, values[k]!]))), '--apply']);
    await writeFile(join(dir, `${name}.yaml`), JSON.stringify(docs[name]));
    await ok(['deploy', '-f', `${name}.yaml`, '--apply']);
  }
  await writeFile(join(dir, 'gone.yaml'), JSON.stringify(gone));
  await ok(['deploy', '-f', 'gone.yaml', '--apply']);
  await ok(['delete', 'app', 'gone', '--apply']);

  await local(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${host}`,
    '-addext', `subjectAltName=DNS:${host}`, '-keyout', 'key.pem', '-out', 'cert.pem'], dir);
  const domain = domainSchema.parse({ name: 'api', zone: 'example.test', hosts: [host], upstream: { kind: 'import', name: 'up_two_api' } });
  const token = await acquire(config, 'fixture domain');
  let published: Config;
  try {
    const current = await fetchSnapshot(config);
    published = { ...current.config, domains: [domain] };
    await storeSnapshot(config, { ...current, env: { ...current.env, CLOUDFLARE_API_TOKEN: 'fake-cloudflare-token' }, revision: crypto.randomUUID(), config: published }, token, current.revision);
  } finally { await release(config, token); }
  await installDomains({ ...published, ssh: config.ssh },
    { api: { cert: await Bun.file(join(dir, 'cert.pem')).text(), key: await Bun.file(join(dir, 'key.pem')).text() } });
}

export const psql = (query: string) => `docker exec ${engines.postgres} psql -X -U two_admin -d app -v ON_ERROR_STOP=1 -Atc "${query}"`;
export const redis = (command: string) => `docker exec ${engines.redis} sh -ec 'export REDISCLI_AUTH=$(cat /run/secrets/redis-password); redis-cli ${command}'`;
export const rows = psql("select count(*) || ' ' || md5(string_agg(v, '' order by id)) from seed");
export const keys = `${redis('dbsize')}; ${redis('mget k1 k2')}; ${redis('lrange list 0 -1')}`;

// Rows, keys, and files with an ACL, a hard link, a space and a newline, holes.
export async function seed(run: (script: string) => Promise<string>): Promise<void> {
  await run(`${psql('create table seed(id int primary key, v text); insert into seed select g, md5(g::text) from generate_series(1, 20000) g')} >/dev/null
${redis('mset k1 one k2 two')} >/dev/null; ${redis('rpush list a b c')} >/dev/null
cd ${volumeData}
echo seeded > seed.txt; echo trap-one > trap; echo spaced > 'a b'$'\\n''c'; echo linked > linked; ln linked hard
echo private > acl; chmod 640 acl; chown 1234:5678 acl; truncate -s 5M sparse; printf end >> sparse
dd if=/dev/urandom of=random bs=1M count=8 status=none
python3 - <<'PY'
import os, struct
acl = struct.pack('<I', 2) + b''.join(struct.pack('<HHI', *e) for e in [(1, 6, 0xffffffff), (2, 4, 4321), (4, 4, 0xffffffff), (16, 4, 0xffffffff), (32, 0, 0xffffffff)])
os.setxattr('acl', 'system.posix_acl_access', acl)
os.setxattr('acl', 'user.note', b'kept')
PY`);
}

// Per file: checksum, mode, owner, mtime, extended attributes; hard link groups.
export const manifest = `python3 - <<'PY'
import os, stat, hashlib
for root in ${JSON.stringify(trees)}:
    rows, inodes = [], {}
    for path in (os.path.join(folder, name) for folder, dirs, files in os.walk(root) for name in dirs + files):
        rel, s = os.path.relpath(path, root), os.lstat(path)
        extra = sorted((k, os.getxattr(path, k, follow_symlinks=False).hex()) for k in os.listxattr(path, follow_symlinks=False))
        content = os.readlink(path) if stat.S_ISLNK(s.st_mode) else hashlib.sha256(open(path, 'rb').read()).hexdigest() if stat.S_ISREG(s.st_mode) else ''
        if stat.S_ISREG(s.st_mode) and s.st_nlink > 1:
            inodes.setdefault(s.st_ino, []).append(rel)
        rows.append(repr((rel, oct(s.st_mode), s.st_uid, s.st_gid, '' if stat.S_ISDIR(s.st_mode) else s.st_mtime_ns, content, extra)))
    print(root, len(rows), *sorted(rows), *sorted(repr(sorted(g)) for g in inodes.values()), sep='\\n')
PY`;

// What a read-only or refused command must leave alone. Data and metrics change on
// their own; an applying run keeps its lease file, which also dates `control`.
export const untouched = `find /opt/2server/control /opt/2server/edge /opt/2server/apps /opt/2server/extensions /etc/wireguard /etc/systemd/system ! -path /opt/2server/control/move.flock ! -path /opt/2server/control -printf '%p %y %s %T@\\n' 2>/dev/null | sort
docker ps -a --format '{{.ID}} {{.Names}} {{.State}}' | sort; docker volume ls -q | sort; docker images -q | sort; docker network ls -q | sort
dpkg-query -W | sha256sum`;
// What a closed move must not leave running or lying on either VM.
export const leftovers = `ls -d /sys/class/net/two0 /etc/wireguard/two0.* /opt/2server/security/link-guard.sh /run/2server-move /var/tmp/2server-move* /opt/2server/control/move-origin.json 2>/dev/null || true
systemctl list-units --all --no-legend 'two-move*'; iptables -t raw -S | grep -F 10.213. || true`;
export const policies = `docker inspect -f '{{.Name}} {{.HostConfig.RestartPolicy.Name}} {{.State.Running}}' $(docker ps -aq) | sort`;

// A visitor that writes through the App at both VMs until stopped.
export async function visit(run: (script: string) => Promise<string>, tag: string, addresses: { old: string; new: string }) {
  await run(`cat > /tmp/visit-${tag}.sh <<'SH'
n=0
while [ ! -e /tmp/stop-${tag} ]; do
  n=$((n+1))
  for target in old:${addresses.old} new:${addresses.new}; do
    side=\${target%%:*}
    code=$(curl -sk --max-time 20 -o /dev/null -w '%{http_code}' --resolve "${host}:443:\${target#*:}" "https://${host}/cgi-bin/write?${tag}-$side-$n") || true
    echo "$(date +%s.%N) $side $n $code" >> /tmp/visit-${tag}.log
  done
  sleep 0.2
done
touch /tmp/done-${tag}
SH
setsid bash /tmp/visit-${tag}.sh >/dev/null 2>&1 < /dev/null &`);
  return async () => {
    const log = await run(`touch /tmp/stop-${tag}; until [ -e /tmp/done-${tag} ]; do sleep 0.1; done; cat /tmp/visit-${tag}.log`);
    return log.trim().split('\n').map(line => {
      const [time, side, n, code] = line.split(' ');
      return { time: Number(time), side: side as 'old' | 'new', id: `${tag}-${side}-${n}`, code: Number(code) };
    });
  };
}
export type Visit = Awaited<ReturnType<Awaited<ReturnType<typeof visit>>>>[number];
