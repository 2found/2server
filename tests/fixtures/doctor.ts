// A fake VM for the doctor probe: a root with the state files 2server writes, and
// stub commands that answer from `state/` and log every call. Healthy as built;
// a test breaks one thing. The product has no test switch: paths, the clock and
// statvfs are replaced in the generated text or by the Python driver.
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DoctorReport } from '../../src/modules/server/domain/doctor';
import { doctorSource } from '../../src/modules/server/infrastructure/doctor-probe';
import { postgresDoctorCheck } from '../../src/modules/extensions/infrastructure/templates/postgres/health';
import { sshdBaseline, sysctlBaseline } from '../../src/modules/server/infrastructure/hardening';

export const NOW = Date.parse('2026-12-26T00:00:00Z') / 1000;
export const nodeKey = 'B'.repeat(43) + '=';
// Planted wherever a secret lives; none may reach output, a log or an argument.
export const secret = 'marker-9f3c-not-for-output';

export const sshdAnswer = sshdBaseline.map(s => `${s.key.toLowerCase()} ${s.value}`).join('\n') + '\n';
const sysctlAnswer = sysctlBaseline.map(s => `${s.key}=${s.value}`).join('\n') + '\n';
const utc = (seconds: number) => new Date(seconds * 1000).toISOString();
// The answer of `openssl x509 -enddate`.
export function enddate(seconds: number): string {
  const [, day, month, year, time] = new Date(seconds * 1000).toUTCString().split(' ');
  return `notAfter=${month} ${String(Number(day)).padStart(2, ' ')} ${time} ${year} GMT\n`;
}

export interface Container {
  name: string; running?: boolean; status?: string; health?: string; startedAt?: string; owner?: string; ip?: string;
  extra?: Record<string, unknown>;
}
const record = (c: Container) => ({
  Id: c.name, Name: `/${c.name}`, RestartCount: 0,
  State: { Running: c.running ?? true, Status: c.status ?? (c.running === false ? 'exited' : 'running'), StartedAt: c.startedAt ?? utc(NOW - 3600),
    ...(c.health === undefined ? {} : { Health: { Status: c.health } }) },
  Config: { Labels: c.owner === '' ? {} : { 'io.2server.owner': c.owner ?? 'prod' }, Env: [`TOKEN=${secret}`] },
  NetworkSettings: { Networks: { edge: { IPAddress: c.ip ?? '127.0.0.1' } }, Ports: {} },
  HostConfig: { Privileged: false, NetworkMode: 'edge' }, Mounts: [], ...c.extra,
});

export function metrics(app: string, values: { at?: number; success?: number; failed?: number; limit?: number } = {}) {
  const label = app ? `{app="${app}"}` : '';
  return [['two_postgres_metrics_timestamp_seconds', values.at ?? NOW - 30], ['two_postgres_backup_required', 1],
    ['two_postgres_backup_max_age_seconds', values.limit ?? 93600], ['two_postgres_backup_last_success_seconds', values.success ?? NOW - 3600],
    ['two_postgres_backup_failed', values.failed ?? 0]].map(([name, value]) => `${name}${label} ${value}`).join('\n') + '\n';
}

// `docker ps` and the three forms of `docker inspect` that reach it.
const dockerStub = (state: string) => `
all=${state}/containers.json
case "$1 $2" in
  'ps -q'|'ps -a') jq -r '.[].Id' "$all"; exit 0;;
  'inspect --format') format=$3; shift 3;;
  'inspect -f') format=$3; shift 3;;
  inspect*) shift; jq -c '[.[] | select(.Id as $i | $ARGS.positional | index($i))]' --args "$@" < "$all"; exit 0;;
  *) exit 1;;
esac
for name in "$@"; do
  jq -e --arg n "$name" 'any(.[]; .Id == $n)' "$all" >/dev/null || exit 1
  case "$format" in
    '{{.Id}}') echo "$name";;
    '{{json .NetworkSettings.Networks}}') jq -c --arg n "$name" '.[] | select(.Id == $n) | .NetworkSettings.Networks' "$all";;
    *'"state":{{json .State}}'*) jq -c --arg n "$name" '.[] | select(.Id == $n) | {name: .Name, state: .State, restarts: .RestartCount, owner: (.Config.Labels["io.2server.owner"] // ""), networks: .NetworkSettings.Networks}' "$all";;
    *) env=false; [[ "$format" == *Config.Env* || "$format" == *'json .Config}}'* ]] && env=true
      jq -c --arg n "$name" --argjson env "$env" '.[] | select(.Id == $n) | {name: .Name, running: .State.Running, status: .State.Status, health: (.State.Health.Status // ""), startedAt: .State.StartedAt, restarts: .RestartCount, owner: (.Config.Labels["io.2server.owner"] // ""), networks: .NetworkSettings.Networks} + (if $env then {env: .Config.Env} else {} end)' "$all";;
  esac
done
# What changes between two reads, such as a release that switches.
if [ -f ${state}/after-inspect ] && [[ "$format" != '{{.Id}}' ]]; then mv ${state}/after-inspect ${state}/after-inspect.done; bash ${state}/after-inspect.done; fi`;

function stubs(state: string): Record<string, string> {
  return {
    timeout: '[ "$1" = -k ] && shift 2; shift; exec "$@"',
    sshd: `cat ${state}/sshd`,
    sysctl: `v=$(awk -F= -v k="$2" '$1 == k { print $2 }' ${state}/sysctl); [ -n "$v" ] || exit 255; echo "$v"`,
    'fail2ban-client': `printf 'Status for the jail: sshd\\n   |- Currently banned:\\t0\\n'`,
    'apt-config': `echo "unattended='1'"`,
    'apt-get': `case "$*" in *--ignore-hold*) cat ${state}/apt;; *) while read -r verb name rest; do grep -qxF "$name" ${state}/held || echo "$verb $name $rest"; done < ${state}/apt;; esac`,
    dpkg: `while read -r name; do printf '%s\\t\\t\\t\\t\\thold\\n' "$name"; done < ${state}/held`,
    stat: `cat ${state}/stamp`,
    uname: 'echo 6.1.0-28-cloud-amd64',
    ip: `echo '5: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0'`,
    ss: `cat ${state}/ss`,
    systemctl: 'exit 0',
    iptables: `[ -e ${state}/no-metadata-rule ] && exit 1; exit 0`,
    resolvectl: `printf 'Global\\n       Protocols: -LLMNR -mDNS\\n'`,
    wg: `[ "$*" = 'show two0 listen-port' ] && { echo 51820; exit 0; }; cat ${state}/wg`,
    openssl: `for last; do :; done; name=\${last%/cert.pem}; cat "${state}/cert-\${name##*/}"`,
    curl: 'printf 200',
    docker: dockerStub(state),
  };
}

const driver = String.raw`import json, os, sys, types
opened = []
sys.addaudithook(lambda event, args: event == 'open' and opened.append(str(args[0])))
source, options = sys.argv[1], json.loads(sys.argv[2])
namespace = {'__name__': 'doctor'}
with open(source) as handle:
    program = handle.read()
exec(compile(program, 'doctor', 'exec'), namespace)
namespace['CONFIRM_SECONDS'] = 0

def statvfs(path):
    if path not in options['statvfs']:
        raise OSError('not mounted')
    blocks, available, files, free = options['statvfs'][path]
    return types.SimpleNamespace(f_blocks=blocks, f_bavail=available, f_files=files, f_ffree=free)

os.statvfs = statvfs
opened.clear()
exec(options['script'], namespace)
with open(options['opened'], 'w') as handle:
    handle.write('\n'.join(opened[:-1]))
`;

export interface Run { report: DoctorReport; stdout: string; stderr: string; calls: string[]; opened: string[] }
export type DoctorVm = Awaited<ReturnType<typeof doctorVm>>;

export async function doctorVm() {
  const base = await mkdtemp(join(tmpdir(), 'two-doctor-'));
  const root = join(base, 'vm'), srv = join(root, 'srv'), state = join(base, 'state'), bin = join(base, 'bin'), log = join(base, 'calls.log');
  // Ready on /healthz, not on anything else.
  const app = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => new URL(request.url).pathname === '/healthz' ? new Response('ok') : new Response('no', { status: 503 }) });
  const port = app.port!;
  async function write(path: string, body: unknown) {
    await mkdir(dirname(join(base, path)), { recursive: true });
    // Replacing a stub must not write through its link into the others.
    if (path.startsWith('bin/')) await rm(join(base, path), { force: true });
    await writeFile(join(base, path), typeof body === 'string' ? body : JSON.stringify(body));
  }
  await mkdir(bin);
  await mkdir(state);
  // One script under many names: macOS checks each new executable once, ~0.3 s a file.
  const commands = stubs(state);
  await write('bin/stub', `#!/bin/bash\nname=\${0##*/}\nprintf '%s\\n' "$name $*" >> ${log}\n[ -e ${state}/fail-$name ] && exit 1\ncase "$name" in\n${
    Object.entries(commands).map(([name, body]) => `${name})\n${body}\n;;`).join('\n')}\nesac\n`);
  await chmod(join(bin, 'stub'), 0o755);
  for (const name of Object.keys(commands)) await symlink('stub', join(bin, name));

  const server = {
    version: 1, name: 'prod', edge: { container: 'caddy', network: 'edge' },
    extensions: { monitoring: true, postgres: { backup: { engine: 'dump' } }, webhooks: [], services: {} },
    extensionApps: { db: { template: 'postgres', spec: { backup: {} } } },
    cluster: { nodes: [{ name: 'w1', address: '127.0.0.1', publicKey: nodeKey }] },
  };
  const containers: Container[] = [
    { name: 'caddy', owner: '' }, { name: 'two-prod-web-blue', health: 'healthy' }, { name: 'two-prod-postgres', health: 'healthy' },
    { name: 'two-prod-db' }, { name: 'two-prod-prometheus' },
  ];
  const setContainers = (list: Container[]) => write('state/containers.json', list.map(record));
  await setContainers(containers);
  await write('state/sshd', sshdAnswer);
  await write('state/sysctl', sysctlAnswer);
  await write('state/apt', '');
  await write('state/held', '');
  await write('state/stamp', `${NOW - 3600}\n`);
  await write('state/ss', 'tcp LISTEN 0 4096 0.0.0.0:22 0.0.0.0:*\n');
  await write('state/wg', `${nodeKey}\t${NOW - 20}\n`);
  await write('state/cert-web', enddate(NOW + 365 * 86400));

  await write('vm/os-release', 'ID=debian\nVERSION_ID="13"\n');
  await write('vm/mounts', 'overlay / overlay rw 0 0\n/dev/sda1 / ext4 rw 0 0\n/dev/sda1 /var/lib/docker ext4 rw 0 0\n/dev/loop0 /snap/x squashfs ro 0 0\n/dev/sr0 /media iso9660 ro 0 0\n/dev/sdb1 /mnt/data\\040disk xfs rw 0 0\ntmpfs /run tmpfs rw 0 0\n');
  await write('vm/fs/boot/vmlinuz-6.1.0-28-cloud-amd64', '');
  await write('vm/srv/control/current/server.json', server);
  await write('vm/srv/control/current/snapshot.json', { env: { DATABASE_URL: secret }, config: {} });
  await write('vm/srv/control/current/.env', `TOKEN=${secret}\n`);
  await write('vm/srv/edge/owner', 'prod\n');
  await write('vm/srv/edge/current/sites/web.caddy', `web.example.com {\n  tls /etc/2server/current/tls/web/cert.pem /etc/2server/current/tls/web/key.pem\n  basic_auth { admin ${secret} }\n}\n`);
  await write('vm/srv/edge/current/sites/.keep', '');
  for (const name of ['web', 'retired']) {
    await write(`vm/srv/edge/current/tls/${name}/cert.pem`, 'certificate\n');
    await write(`vm/srv/edge/current/tls/${name}/key.pem`, `${secret}\n`);
  }
  await write('vm/srv/apps/ports.json', {});
  await write('vm/srv/apps/web/current', 'blue\n');
  await write('vm/srv/apps/web/blue.json', { name: 'web', kind: 'service', port, healthPath: '/healthz', replicas: 1, env: { TOKEN: secret } });
  await write('vm/srv/apps/web/releases/one/app.env', `TOKEN=${secret}\n`);
  const bundle = (name: string) => ({ services: { [name]: { container_name: name, environment: { TOKEN: secret } } } });
  for (const name of ['postgres', 'db']) {
    await write(`vm/srv/extensions/${name}/current/compose.json`, bundle(`two-prod-${name}`));
    await write(`vm/srv/extensions/${name}/current/extension.json`, {});
    await write(`vm/srv/extensions/${name}/current/app-password`, secret);
  }
  await write('vm/srv/monitoring/compose.json', bundle('two-prod-prometheus'));
  await write('vm/srv/monitoring/alertmanager.yml', `webhook_url: https://discord.com/api/webhooks/1/${secret}\n`);
  await write('vm/srv/metrics/postgres.prom', metrics(''));
  await write('vm/srv/metrics/db.prom', metrics('db'));

  const statvfs: Record<string, number[]> = { '/': [1000, 500, 1000, 900], '/mnt/data disk': [1000, 500, 1000, 900] };
  const relocate = (source: string) => source.replaceAll('/opt/2server', srv).replaceAll('/etc/os-release', join(root, 'os-release')).replaceAll('/proc/mounts', join(root, 'mounts'));

  // `script` is Python run beside the program. The default checks are the core's
  // and PostgreSQL's: monitoring's ask a Prometheus and have their own tests.
  async function python(script: string, options: { now?: number; checks?: string[] } = {}) {
    await write('program.py', relocate(doctorSource(options.checks ?? [postgresDoctorCheck])));
    await write('driver.py', driver);
    await rm(log, { force: true });
    const child = Bun.spawn(['python3', '-I', '-B', join(base, 'driver.py'), join(base, 'program.py'),
      JSON.stringify({ script: script.replaceAll('NOW', String(options.now ?? NOW)), statvfs, opened: join(base, 'opened') })], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SECURITY_AUDIT_ROOT: join(root, 'fs'), SECURITY_ALLOWED_PORTS: '', SECURITY_ALLOWED_CONTAINERS: '' },
      stdout: 'pipe', stderr: 'pipe',
    });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (await child.exited) throw new Error(`doctor driver failed: ${stderr}`);
    const lines = async (path: string) => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean);
    return { stdout, stderr, calls: await lines(log), opened: await lines(join(base, 'opened')) };
  }
  return {
    base, root, srv, state, bin, port, server, containers, statvfs, write, setContainers, relocate, python,
    setServer: (value: unknown) => write('vm/srv/control/current/server.json', value),
    remove: (path: string) => rm(join(base, path), { recursive: true, force: true }),
    // `only` keeps the named checks, so a threshold case costs no host audit.
    async run(options: { now?: number; checks?: string[]; only?: string[] } = {}): Promise<Run> {
      const keep = options.only ? `CHECKS[:] = [c for c in CHECKS if c[1] in ${JSON.stringify(options.only)}]\n` : '';
      const out = await python(`${keep}print(json.dumps(probe(now=NOW)))`, options);
      return { ...out, report: JSON.parse(out.stdout) };
    },
    async close() { app.stop(true); await rm(base, { recursive: true, force: true }); },
  };
}

// Every path with its mode, mtime and content.
export async function snapshot(dir: string): Promise<string> {
  const entries: string[] = [];
  async function walk(path: string) {
    const info = await lstat(path);
    const content = info.isFile() ? createHash('sha256').update(await readFile(path)).digest('hex') : '';
    entries.push(`${path.slice(dir.length)} ${info.mode} ${info.mtimeMs} ${content}`);
    if (info.isDirectory()) for (const name of (await readdir(path)).sort()) await walk(join(path, name));
  }
  await walk(dir);
  return entries.join('\n');
}
