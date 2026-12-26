// What runs on the temporary VMs. Commands go through the real CLI, as an
// operator types them; `sh` looks at a VM directly.
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../../src/modules/config/application/config';
import { ensureLinkHost, setLinkPeers, waitForHandshake } from '../../src/modules/cluster/infrastructure/link';
import type { Image } from './gcp';

export interface Vm { role: string; image: Image; ssh: Config['ssh']; originIp: string }
export interface Session {
  root: string;
  cli(cwd: string, args: string[], bin?: string): Promise<{ out: string; json?: any }>;   // `bin` leads PATH; throws unless the command exits 0
  sh(vm: Vm, script: string): Promise<string>;                              // as root
  step<T>(label: string, work: () => Promise<T>): Promise<T>;
  check(): void;                                                            // throws after Ctrl-C
  results: { machines: Record<string, string>; proven: string[]; downtime: { move: string; expectedSeconds: number | null; actualSeconds: number | null }[] };
}
type Vms = Record<string, Vm>;

export async function until(s: Session, label: string, seconds: number, probe: () => Promise<boolean>, pause = 5000): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  let why = 'the check stayed false';
  for (;;) {
    s.check();
    try {
      // A command over a connection that a reboot cut must not wait for ever.
      let timer: Timer | undefined;
      const hung = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('no answer in 90 s')), 90_000); });
      try { if (await Promise.race([probe(), hung])) return; }
      finally { clearTimeout(timer); }
    } catch (error) { why = (error as Error).message; }
    if (Date.now() > deadline) throw new Error(`${label}: not reached in ${seconds}s: ${why.slice(-500)}`);
    await Bun.sleep(pause);
  }
}

async function ready(s: Session, vm: Vm) {
  await until(s, `SSH to ${vm.role}`, 420, async () => {
    s.results.machines[vm.role] = (await s.sh(vm, '. /etc/os-release; echo "$PRETTY_NAME, kernel $(uname -r), $(uname -m)"')).trim();
    return true;
  });
}

async function reboot(s: Session, vm: Vm) {
  const boot = () => s.sh(vm, 'cat /proc/sys/kernel/random/boot_id');
  const before = await boot();
  await s.sh(vm, 'systemd-run --on-active=2 systemctl reboot >/dev/null 2>&1');
  await until(s, `${vm.role} boots again`, 420, async () => await boot() !== before);
}

// --- what is put on a server ---

const doc = (kind: string, name: string, more: object) => ({ apiVersion: '2server.app/v1', kind, metadata: { name }, ...more });
const refs = (...keys: string[]) => Object.fromEntries(keys.map(key => [key, { provider: 'vm', key }]));
const postgres = doc('Extension', 'postgres', { template: 'postgres', spec: { passwordEnv: 'POSTGRES_PASSWORD', memoryMb: 256, cpus: 0.5 },
  secrets: refs('POSTGRES_PASSWORD', 'POSTGRES_ADMIN_PASSWORD', 'POSTGRES_MIGRATION_PASSWORD') });
const redis = (exposed: boolean) => doc('Extension', 'redis', { template: 'redis', ...(exposed ? { expose: { cluster: 6379 } } : {}),
  spec: { image: 'redis:8.2-alpine', passwordEnv: 'REDIS_PASSWORD', memoryMb: 128, maxmemoryMb: 32, cpus: 0.25 }, secrets: refs('REDIS_PASSWORD') });
const app = (command: string, more: object) => doc('App', 'api', { spec: { image: 'busybox:1.37', port: 8080, healthPath: '/',
  memoryMb: 64, cpus: 0.25, stopTimeoutSeconds: 10, drainSeconds: 3, command: ['sh', '-c', command], ...more } });
const serve = 'mkdir -p /tmp/www/cgi-bin && echo ok > /tmp/www/index.html\nexec httpd -f -p 8080 -h /tmp/www';
// Answers with what Redis, reached through the binding, replied.
const who = `mkdir -p /tmp/www/cgi-bin && echo ok > /tmp/www/index.html
cat > /tmp/www/cgi-bin/who <<'CGI'
#!/bin/sh
u=\${REDIS_URL#*://}; pass=\${u#*:}; pass=\${pass%@*}; at=\${u#*@}; at=\${at%%/*}
printf 'Content-Type: text/plain\\r\\n\\r\\n%s\\n' "$(printf 'AUTH %s\\r\\nPING\\r\\nQUIT\\r\\n' "$pass" | nc -w 2 \${at%:*} \${at#*:} | tr -d '\\r' | tr '\\n' ,)"
CGI
chmod +x /tmp/www/cgi-bin/who
exec httpd -f -p 8080 -h /tmp/www`;

async function write(dir: string, name: string, data: unknown): Promise<string> {
  await writeFile(join(dir, name), typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600 });
  return name;
}
const hostFile = (dir: string, name: string, vm: Vm) => write(dir, name, { ssh: vm.ssh, originIp: vm.originIp });

// An operator's folder with a server of one VM.
async function server(s: Session, name: string, vm: Vm): Promise<string> {
  const dir = join(s.root, name);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await write(dir, 'server.json', { version: 1, name, ssh: vm.ssh, originIp: vm.originIp, edge: { mode: 'managed' } });
  await s.cli(dir, ['server', 'bootstrap', '-f', 'server.json', '--apply']);
  return dir;
}

async function deploy(s: Session, dir: string, document: ReturnType<typeof doc> & { secrets?: object; spec?: { secrets?: object } }) {
  const name = document.metadata.name;
  const keys = Object.keys(document.secrets ?? document.spec?.secrets ?? {});
  if (keys.length) {
    // Throwaway values, different for every run.
    const env = await write(dir, `${name}.env`, keys.map(k => `${k}=${randomUUID().replaceAll('-', '')}\n`).join(''));
    await s.cli(dir, ['secret', 'set', '--app', name, '--env-file', env, '--apply']);
  }
  await s.cli(dir, ['deploy', '-f', await write(dir, `${name}.yaml`, document), '--apply']);
}

const apiContainer = (name: string) => `api=$(docker ps -q --filter name=two-${name}-api- | head -1); test -n "$api"`;

async function move(s: Session, dir: string, label: string, next: Vm, copyFirst: boolean) {
  const args = ['server', 'move', '--to', await hostFile(dir, 'new.json', next)];
  await s.cli(dir, [...args, '--json']);   // the preview fails here on a blocker
  if (copyFirst) await s.step(`${label}: copy while running`, () => s.cli(dir, [...args, '--copy-only', '--apply', '--json']));
  const moved = await s.step(`${label}: move`, () => s.cli(dir, [...args, '--apply', '--json']));
  s.results.downtime.push({ move: label, expectedSeconds: moved.json?.data.expectedDowntimeSeconds ?? null, actualSeconds: moved.json?.data.downtimeSeconds ?? null });
}

// --- the scenarios ---

// The least that proves what Docker cannot: SSH through IAP, and the link
// through GCP's firewall with no rule that lets it in.
async function smoke(s: Session, { a, b }: Vms) {
  const cidr = '10.213.0.0/24', port = 51820;
  const config = (vm: Vm) => ({ ssh: vm.ssh, originIp: vm.originIp }) as Config;
  await s.step('wireguard link', async () => {
    const keyA = await ensureLinkHost(config(a!), { address: '10.213.0.1', port, cidr });
    const keyB = await ensureLinkHost(config(b!), { address: '10.213.0.2', port, cidr });
    await setLinkPeers(config(a!), [{ publicKey: keyB.publicKey, address: '10.213.0.2', endpoint: b!.originIp, port }]);
    await setLinkPeers(config(b!), [{ publicKey: keyA.publicKey, address: '10.213.0.1', endpoint: a!.originIp, port }]);
    await waitForHandshake(config(a!), '10.213.0.2');
    await waitForHandshake(config(b!), '10.213.0.1');
  });
  // sshd greets first, so four bytes show the tunnel carries TCP both ways.
  const greeting = await s.sh(b!, 'timeout 20 bash -c "head -c 4 </dev/tcp/10.213.0.1/22"');
  if (greeting !== 'SSH-') throw new Error('The link is up but carries no TCP traffic');
  s.results.proven.push('WireGuard handshake and TCP through the GCP firewall with no inbound rule for it');
}

async function movePair(s: Session, name: string, old: Vm, next: Vm) {
  const label = `${old.image} to ${next.image}`;
  const dir = await s.step(`${label}: setup`, async () => {
    const dir = await server(s, name, old);
    await deploy(s, dir, postgres);
    await deploy(s, dir, redis(false));
    await deploy(s, dir, app(serve, { volumeMounts: [{ name: 'data', mountPath: '/data' }] }));
    return dir;
  });
  const psql = (query: string) => `docker exec --user postgres two-${name}-postgres psql -X -U two_admin -d app -v ON_ERROR_STOP=1 -Atc "${query}"`;
  const redisCli = (command: string) => `docker exec two-${name}-redis sh -ec 'export REDISCLI_AUTH=$(cat /run/secrets/redis-password); redis-cli ${command}'`;
  await s.sh(old, `${psql('create table seed(id int primary key, v text); insert into seed select g, md5(g::text) from generate_series(1, 50000) g')} >/dev/null
${redisCli('mset k1 one k2 two')} >/dev/null
${apiContainer(name)}
docker exec "$api" sh -c 'dd if=/dev/urandom of=/data/random bs=1M count=64 2>/dev/null; echo seeded > /data/seed.txt'`);
  const fingerprint = `${psql("select count(*) || ' ' || md5(string_agg(v, '' order by id)) from seed")}
${redisCli('mget k1 k2')}
${apiContainer(name)}
docker exec "$api" sh -c 'sha256sum /data/random /data/seed.txt'`;
  const before = await s.sh(old, fingerprint);

  await move(s, dir, label, next, true);
  if (await s.sh(next, fingerprint) !== before) throw new Error(`${label}: the data differs on the new VM`);
  s.results.proven.push(`${label}: Postgres, Redis and volume data identical after the move`);
  await s.step(`${label}: reboot the old VM`, () => reboot(s, old));
  if ((await s.sh(old, 'docker ps -q')).trim()) throw new Error(`${label}: the fenced VM started containers after a reboot`);
  s.results.proven.push(`${label}: the fenced old VM starts nothing after a real reboot`);
  await s.cli(dir, ['server', 'move', 'finish', '--connection', await write(dir, 'old.json', old.ssh), '--apply']);
  await s.step(`${label}: reboot the new VM`, async () => {
    await reboot(s, next);
    await until(s, `${label}: data after the reboot`, 420, async () => await s.sh(next, fingerprint) === before);
  });
  s.results.proven.push(`${label}: the new VM serves the same data after a real reboot`);
}

async function cluster(s: Session, { master, worker1, worker2, next }: Vms) {
  const name = 'clus';
  const dir = await s.step('cluster: setup', async () => {
    const dir = await server(s, name, master!);
    await deploy(s, dir, redis(false));
    await s.cli(dir, ['node', 'add', 'worker-1', '--to', await hostFile(dir, 'worker-1.json', worker1!), '--apply']);
    await s.cli(dir, ['node', 'add', 'worker-2', '--to', await hostFile(dir, 'worker-2.json', worker2!), '--apply']);
    await s.cli(dir, ['deploy', '-f', await write(dir, 'redis.yaml', redis(true)), '--apply']);
    await deploy(s, dir, app(who, { placement: { master: 1, 'worker-1': 1, 'worker-2': 1 }, bindings: { REDIS_URL: { app: 'redis', output: 'url' } } }));
    return dir;
  });
  const pong = async (vm: Vm) => (await s.sh(vm, `${apiContainer(name)}\ndocker exec "$api" wget -qO- http://127.0.0.1:8080/cgi-bin/who`)).includes('+PONG');
  const nodes = async () => (await s.cli(dir, ['node', 'status', '--json'])).json!.data.nodes as { name: string; problem?: string }[];
  const healthy = async (...vms: Vm[]) => {
    for (const vm of vms) if (!await pong(vm)) return false;
    return (await nodes()).every(n => !n.problem);
  };
  await until(s, 'replicas on three VMs reach Redis on the master', 120, () => healthy(master!, worker1!, worker2!));
  s.results.proven.push('two workers linked; replicas on three VMs use the master Redis over the link');

  await s.step('cluster: reboot worker-1', async () => {
    await reboot(s, worker1!);
    await until(s, 'worker-1 rejoins', 420, () => healthy(master!, worker1!, worker2!));
  });
  s.results.proven.push('a worker rejoins the link and serves after a real reboot');

  await s.step('cluster: worker-2 dies', async () => {
    await s.sh(worker2!, 'systemd-run --on-active=2 systemctl poweroff >/dev/null 2>&1');
    await until(s, 'status names the dead node', 420, async () => (await nodes()).some(n => n.name === 'worker-2' && !!n.problem));
    await s.cli(dir, ['node', 'remove', 'worker-2', '--lost', '--apply']);
    await deploy(s, dir, app(who, { placement: { master: 1, 'worker-1': 1 }, bindings: { REDIS_URL: { app: 'redis', output: 'url' } } }));
  });
  s.results.proven.push('status names a powered-off worker; it is removed and the App redeployed');

  await move(s, dir, 'master with a worker attached', next!, false);
  await until(s, 'the worker follows the new master', 180, () => healthy(next!, worker1!));
  s.results.proven.push('the master moves and the worker reaches the new master');
}

// An App with a network of its own, on a real kernel with the distribution's own
// iptables: what it reaches, what reaches it, a reboot, and a server set up by an
// earlier CLI.
async function isolatedServer(s: Session, name: string, vm: Vm) {
  const label = vm.image;
  const bound = { bindings: { REDIS_URL: { app: 'redis', output: 'url' } } };
  const named = (app_: string, command: string, more: object) => ({ ...app(command, more), metadata: { name: app_ } });
  const dir = await s.step(`${label}: setup`, async () => {
    const dir = await server(s, name, vm);
    await deploy(s, dir, redis(false));
    await deploy(s, dir, named('web', serve, {}));
    await deploy(s, dir, app(who, { isolated: true, ...bound }));
    return dir;
  });
  // One line for each thing that is not as it should be. The two reachable
  // answers come first: without them a closed path would prove nothing.
  const check = (api: string) => `of() { docker ps -q --filter "name=two-${name}-$1-" | head -1; }
ip() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$1" | cut -d' ' -f1; }
api=$(of ${api}); web=$(of web); test -n "$api" && test -n "$web" || { echo 'an App is not running'; exit 0; }
edge=$(docker ps -q --filter label=com.docker.compose.project=two-server-edge)
apiName=$(docker inspect -f '{{.Name}}' "$api" | tr -d /)
get() { docker exec "$1" wget -q -T 4 -O- "$2" 2>/dev/null; }
get "$edge" "http://$apiName:8080/" | grep -qx ok || echo 'the web server does not reach the App'
get "$api" http://127.0.0.1:8080/cgi-bin/who | grep -q +PONG || echo 'the App does not reach its bound Redis'
docker exec "$web" wget -q -T 4 -O- http://127.0.0.1:8080/ 2>/dev/null | grep -qx ok || echo 'the other App does not answer itself'
docker exec "$api" nslookup example.com >/dev/null 2>&1 || echo 'the App has no DNS'
get "$web" "http://$(ip "$api"):8080/" >/dev/null && echo 'another App reaches the App by address'
get "$web" "http://$apiName:8080/" >/dev/null && echo 'another App reaches the App by name'
get "$api" "http://$(ip "$web"):8080/" >/dev/null && echo 'the App reaches another App'
for c in "$api" "$web"; do get "$c" http://169.254.169.254/ >/dev/null && echo 'an App reaches the cloud metadata'; done
true`;
  const holds = async (api = 'api') => {
    const wrong = (await s.sh(vm, check(api))).trim();
    if (wrong) throw new Error(`${label}: ${wrong.replaceAll('\n', '; ')}`);
    return true;
  };
  await until(s, `${label}: isolation after the deploy`, 60, holds);
  s.results.proven.push(`${label}: only the web server and the bound Redis reach the isolated App; it reaches no other App and no cloud metadata`);

  await s.step(`${label}: reboot`, async () => {
    await reboot(s, vm);
    await until(s, `${label}: isolation after the reboot`, 420, holds);
  });
  s.results.proven.push(`${label}: isolation and serving hold after a real reboot`);

  await s.step(`${label}: a server set up by an earlier CLI`, async () => {
    // What such a server has: the metadata firewall without the network program.
    await s.sh(vm, `cd /opt/2server/security && rm app-networks.py
sed -i '/app-networks/d' metadata-events.sh 2server-metadata.service 20-2server-metadata.conf
cp 2server-metadata.service /etc/systemd/system/; cp 20-2server-metadata.conf /etc/systemd/system/docker.service.d/
systemctl daemon-reload; systemctl restart 2server-metadata-events.service`);
    const late = named('late', who, { isolated: true, ...bound });
    const refused = await deploy(s, dir, late).then(() => '', error => (error as Error).message);
    if (!refused.includes('server harden --apply')) throw new Error(`${label}: the deploy should name server harden: ${refused.slice(-300) || 'it was accepted'}`);
    await s.cli(dir, ['server', 'harden', '--apply', '--json']);
    await deploy(s, dir, late);
    await until(s, `${label}: isolation after the upgrade`, 60, () => holds('late'));
    await holds();
  });
  s.results.proven.push(`${label}: an older server refuses an isolated App, and takes it after server harden --apply`);
}

// A read key as its holder uses it: the printed file and host key line, their own
// ssh trust, port 22 closed to all but IAP. Then across a move and a rollback.
async function access(s: Session, { old, next }: Vms) {
  const dir = await s.step('access: setup', async () => {
    const dir = await server(s, 'reads', old!);
    await deploy(s, dir, app(serve, {}));
    for (const name of ['ci', 'agent']) {
      const made = Bun.spawn(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', join(dir, name)], { stdout: 'ignore', stderr: 'ignore' });
      if (await made.exited !== 0) throw new Error('ssh-keygen failed');
    }
    return dir;
  });
  // ssh reads known_hosts from the account's home, whatever HOME says.
  const bin = join(dir, 'holder-bin'), known = join(dir, 'holder-known');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'ssh'), `#!/bin/sh\nexec /usr/bin/ssh -F /dev/null -o UserKnownHostsFile='${known}' -o GlobalKnownHostsFile=/dev/null -o IdentitiesOnly=yes -o IdentityAgent=none "$@"\n`, { mode: 0o755 });
  const accept = async (name: string, data: { connection: string; knownHosts: string }) => {
    if (!data.connection.includes('\niap:\n')) throw new Error(`access: the connection file has no iap: ${data.connection}`);
    await write(dir, `${name}.read.yaml`, `${data.connection}identityFile: ./${name}\n`);
    await writeFile(known, `${data.knownHosts}\n`, { mode: 0o600 });
  };
  const read = (name: string, ...args: string[]) => s.cli(dir, [...args, '--connection', `${name}.read.yaml`, '--json'], bin);
  const refused = (what: string, code: string, work: Promise<unknown>) => work.then(() => { throw new Error(`access: ${what} was accepted`); },
    error => { if (!(error as Error).message.includes(code)) throw error; });
  const serves = async (name: string) => {
    const { json } = await read(name, 'get', 'app');
    if (json.data[0]?.name !== 'api') throw new Error(`access: unexpected answer ${JSON.stringify(json.data)}`);
  };

  await s.step('access: read through IAP', async () => {
    for (const name of ['ci', 'agent'])
      await accept(name, (await s.cli(dir, ['server', 'access', 'add', name, '--public-key', `${name}.pub`, '--apply', '--json'])).json.data);
    await serves('ci');
    await read('ci', 'doctor');
    await read('ci', 'history');
    await refused('a deploy with a read key', 'E_READ_ONLY', read('ci', 'deploy', '-f', 'api.yaml', '--apply'));
    await writeFile(known, '');
    await refused('an unknown host key', 'E_SSH_HOST_KEY', read('ci', 'get', 'app'));
  });
  s.results.proven.push('A read key works through a real IAP tunnel with strict host keys, and cannot deploy');

  await move(s, dir, 'access', next!, false);
  await s.step('access: after the move', async () => {
    for (const name of ['ci', 'agent']) await accept(name, (await s.cli(dir, ['server', 'access', 'show', name, '--json'])).json.data);
    for (const name of ['ci', 'agent']) await serves(name);
  });
  s.results.proven.push('Read keys follow a server move and work with the new connection file');

  await s.step('access: revoke, then roll back', async () => {
    await s.cli(dir, ['server', 'access', 'remove', 'ci', '--apply']);
    const { json } = await s.cli(dir, ['server', 'move', 'status', '--json']);
    await s.cli(dir, ['server', 'move', 'rollback', '--discard-since', json.data.openedAt, '--apply', '--json']);
    await accept('agent', (await s.cli(dir, ['server', 'access', 'show', 'agent', '--json'])).json.data);
    await serves('agent');
    await accept('ci', (await s.cli(dir, ['server', 'access', 'show', 'agent', '--json'])).json.data);
    await refused('a key revoked before the rollback', 'E_SSH_AUTH', read('ci', 'get', 'app'));
  });
  s.results.proven.push('A key revoked on the new VM stays revoked after a rollback');
}

export interface Scenario { vms: Record<string, Image>; run(s: Session, vms: Vms): Promise<void> }
export const scenarios: Record<'smoke' | 'move' | 'cluster' | 'isolated' | 'access', Scenario> = {
  smoke: { vms: { a: 'debian-12', b: 'debian-13' }, run: smoke },
  move: {
    vms: { 'old-deb': 'debian-12', 'new-deb': 'debian-13', 'old-ubu': 'ubuntu-22.04', 'new-ubu': 'ubuntu-24.04' },
    async run(s, vms) {
      await movePair(s, 'mdeb', vms['old-deb']!, vms['new-deb']!);
      await movePair(s, 'mubu', vms['old-ubu']!, vms['new-ubu']!);
    },
  },
  isolated: {
    vms: { deb12: 'debian-12', deb13: 'debian-13', ubu22: 'ubuntu-22.04', ubu24: 'ubuntu-24.04' },
    async run(s, vms) {
      // All end before the first failure is reported: the VMs are torn down after it.
      const done = await Promise.allSettled(Object.entries(vms).map(([name, vm]) => isolatedServer(s, name, vm)));
      const failed = done.flatMap(d => d.status === 'rejected' ? [(d.reason as Error).message] : []);
      if (failed.length) throw new Error(failed.join('\n'));
    },
  },
  access: { vms: { old: 'debian-12', next: 'debian-13' }, run: access },
  cluster: { vms: { master: 'debian-12', worker1: 'debian-13', worker2: 'ubuntu-24.04', next: 'debian-13' }, run: cluster },
};
export type ScenarioName = keyof typeof scenarios;

export async function run(s: Session, scenario: Scenario, vms: Vms): Promise<void> {
  await s.step('boot and SSH', () => Promise.all(Object.values(vms).map(vm => ready(s, vm))));
  s.results.proven.push('SSH and passwordless sudo on every VM');
  await scenario.run(s, vms);
}
