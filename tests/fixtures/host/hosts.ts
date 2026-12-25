// Disposable VMs in local Docker: systemd, sshd and Docker on a private network,
// reached over real SSH through a mapped port on 127.0.0.1.
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { type Config, configSchema } from '../../../src/modules/config/application/config';
import { sysctlBaseline } from '../../../src/modules/server/infrastructure/hardening';

export type HostOs = 'debian-12' | 'debian-13' | 'ubuntu-22.04' | 'ubuntu-24.04';
export interface TestHost { name: string; os: HostOs; container: string; address: string; port: number }

const label = 'two.exp=bs-5j1ldk4b';

// A privileged container shares the kernel.* and fs.* sysctls with the whole Docker
// VM, and `2srv` hardening writes them (one cannot be undone until the VM restarts).
// A file over each key takes the write instead. Read-only would not do: sysctl on
// Debian 12 fails on it. The unit repeats this before a later boot applies sysctl.d.
// `vm.overcommit_memory` is what deploying the redis template writes.
const shared = [...sysctlBaseline.map((s) => s.key).filter((key) => !key.startsWith('net.')), 'vm.overcommit_memory']
  .map((key) => key.replaceAll('.', '/'));
const shieldKernel = `cat > /usr/local/sbin/bs5j-sysctl-shadow <<'SH'
#!/bin/sh
set -eu
for key in ${shared.join(' ')}; do
  [ -e /proc/sys/$key ] || continue
  shadow=/run/bs5j-sysctl-$(echo $key | tr / .)
  cat /proc/sys/$key > $shadow
  mount --bind $shadow /proc/sys/$key
done
SH
cat > /etc/systemd/system/bs5j-sysctl-shadow.service <<'UNIT'
[Unit]
DefaultDependencies=no
Before=systemd-sysctl.service sysinit.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh /usr/local/sbin/bs5j-sysctl-shadow
[Install]
WantedBy=sysinit.target
UNIT
systemctl daemon-reload
systemctl enable -q --now bs5j-sysctl-shadow.service`;

async function sh(args: string[], input?: string): Promise<string> {
  const p = Bun.spawn(args, { stdin: input === undefined ? 'ignore' : new Blob([input]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  // Test hosts hold only throwaway values, so their stderr may be shown.
  if (code !== 0) throw new Error(`${args.slice(0, 3).join(' ')} failed (exit ${code}): ${(err || out).slice(-2000)}`);
  return out;
}
const succeeds = (args: string[]) => sh(args).then(() => true, () => false);
const spawn = Bun.spawn;

async function image(os: HostOs): Promise<string> {
  const tag = `bs5j-host:${os}`;
  if (!await succeeds(['docker', 'image', 'inspect', tag]))
    await sh(['docker', 'build', '-q', '--label', label, '--build-arg', `BASE=${os.replace('-', ':')}`, '-t', tag, import.meta.dir]);
  return tag;
}

function freePort(): number {
  const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  server.stop(true);
  return server.port;
}

export class TestHosts {
  private next = 11;
  private readonly previous = { PATH: process.env.PATH, TWO_SERVER_SSH_MUX: process.env.TWO_SERVER_SSH_MUX };

  private constructor(private readonly run: string, private readonly directory: string,
    private readonly prefix: string, private readonly publicKey: string) {}

  // Puts an `ssh` wrapper with its own key and known_hosts first on PATH, which a
  // CLI started with `env: process.env` uses. Bun resolves a command against the
  // PATH it started with, so `Bun.spawn(['ssh', …])` in this process (what `remote`
  // does) is redirected too; `Bun.$` is not. One instance at a time per process.
  static async create(): Promise<TestHosts> {
    const run = crypto.randomUUID().slice(0, 8), network = `bs5j-${run}`;
    const directory = await mkdtemp(join(tmpdir(), 'bs5j-hosts-'));
    const real = Bun.which('ssh');
    if (!real) throw new Error('ssh is required for host tests');
    await sh(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', join(directory, 'id')]);
    await writeFile(join(directory, 'known_hosts'), '', { mode: 0o600 });
    await writeFile(join(directory, 'ssh'), `#!/bin/sh
exec '${real}' -F /dev/null -o UserKnownHostsFile='${directory}/known_hosts' -o GlobalKnownHostsFile=/dev/null -o IdentitiesOnly=yes -o IdentityAgent=none -i '${directory}/id' "$@"
`);
    await chmod(join(directory, 'ssh'), 0o700);
    // Fixed addresses (stable across a reboot) need a subnet of our own choosing,
    // so take the one Docker picks and create the network again with it.
    const create = ['docker', 'network', 'create', '--label', label, '--label', `two.run=${run}`];
    await sh([...create, network]);
    const subnet = (await sh(['docker', 'network', 'inspect', '-f', '{{(index .IPAM.Config 0).Subnet}}', network])).trim();
    await sh(['docker', 'network', 'rm', network]);
    await sh([...create, '--subnet', subnet, network]);
    const hosts = new TestHosts(run, directory, subnet.replace(/\d+\/\d+$/, ''), (await Bun.file(join(directory, 'id.pub')).text()));
    process.env.PATH = `${directory}${delimiter}${process.env.PATH}`;
    process.env.TWO_SERVER_SSH_MUX = '0';
    Bun.spawn = ((command: unknown, options?: object) =>
      spawn((Array.isArray(command) && command[0] === 'ssh' ? [join(directory, 'ssh'), ...command.slice(1)] : command) as string[], options)) as typeof Bun.spawn;
    return hosts;
  }

  // An address on the private network that no container has.
  unusedAddress(): string { return `${this.prefix}250`; }

  private async container(name: string, os: HostOs, extra: string[], command: string[] = []) {
    const container = `bs5j-${this.run}-${name}`, address = `${this.prefix}${this.next++}`;
    await sh(['docker', 'run', '-d', '--label', label, '--label', `two.run=${this.run}`, '--name', container,
      '--hostname', name, '--network', `bs5j-${this.run}`, '--ip', address, ...extra, await image(os), ...command]);
    return { container, address };
  }

  async start(name: string, os: HostOs): Promise<TestHost> {
    const volumes: string[] = [];
    for (const directory of ['docker', 'containerd']) {
      const volume = `bs5j-${this.run}-${name}-${directory}`;
      await sh(['docker', 'volume', 'create', '--label', label, '--label', `two.run=${this.run}`, volume]);
      volumes.push('-v', `${volume}:/var/lib/${directory}`);
    }
    // Chosen here, not by Docker, which would pick another one after a restart.
    const port = freePort();
    const host = { name, os, port, ...await this.container(name, os, ['--privileged', '--cgroupns=private',
      '--tmpfs', '/run:exec,mode=755', '--tmpfs', '/run/lock', '-p', `127.0.0.1:${port}:22`, ...volumes]) };
    await this.exec(host, `cat > /root/.ssh/authorized_keys <<'KEY'\n${this.publicKey}KEY\nchmod 600 /root/.ssh/authorized_keys`);
    const hostKey = (await this.exec(host, 'until [ -s /etc/ssh/ssh_host_ed25519_key.pub ]; do sleep 0.2; done; cat /etc/ssh/ssh_host_ed25519_key.pub')).split(' ');
    await writeFile(join(this.directory, 'known_hosts'), `[127.0.0.1]:${port} ${hostKey[0]} ${hostKey[1]!.trim()}\n`, { flag: 'a' });
    await this.ready(host);
    await this.exec(host, shieldKernel);
    return host;
  }

  // A plain neighbour on the same network, with NET_ADMIN to add routes.
  async neighbour(name: string, os: HostOs, seconds = 900): Promise<{ container: string; address: string }> {
    // tmpfs, so the image's VOLUME lines create no unlabelled volumes here.
    return this.container(name, os, ['--cap-add', 'NET_ADMIN', '--tmpfs', '/var/lib/docker', '--tmpfs', '/var/lib/containerd'], ['sleep', String(seconds)]);
  }

  // Booted, Docker answering and SSH letting us in. `degraded` is a finished boot
  // with a failed unit, which a fresh image has before setup configures fail2ban.
  private async ready(host: TestHost): Promise<void> {
    const deadline = Date.now() + 90_000;
    const check = `case "$(systemctl is-system-running)" in running|degraded) ;; *) exit 1;; esac; docker info >/dev/null`;
    const ssh = ['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5',
      '-p', String(host.port), 'root@127.0.0.1', 'true'];
    for (;;) {
      try {
        await this.exec(host, check);
        await sh(ssh);
        return;
      } catch (error) {
        if (Date.now() > deadline) throw new Error(`${host.name} did not become ready`, { cause: error });
        await Bun.sleep(500);
      }
    }
  }

  config(host: TestHost, name = 'bs5j'): Config {
    return configSchema.parse({ version: 1, name, originIp: host.address,
      ssh: { kind: 'ssh', host: '127.0.0.1', port: host.port, user: 'root' }, edge: { mode: 'managed' } });
  }

  // Root shell script through `docker exec`, so it works while SSH does not.
  async exec(host: { container: string }, script: string): Promise<string> {
    return sh(['docker', 'exec', '-i', host.container, 'bash', '-se'], `{\n${script}\n} </dev/null\n`);
  }

  async loadImage(host: TestHost, name: string): Promise<void> {
    if (!await succeeds(['docker', 'image', 'inspect', name])) await sh(['docker', 'pull', '-q', name]);
    const save = Bun.spawn(['docker', 'save', name], { stdout: 'pipe', stderr: 'ignore' });
    const load = Bun.spawn(['docker', 'exec', '-i', host.container, 'docker', 'load', '-q'], { stdin: save.stdout, stdout: 'ignore', stderr: 'ignore' });
    if ((await Promise.all([save.exited, load.exited])).some((code) => code !== 0)) throw new Error(`Loading ${name} into ${host.name} failed`);
  }

  // Lets `hosts` pull an official-looking `name` that only this machine has: a
  // mirror asked before Docker Hub, which still answers for every other image.
  async mirrorImage(name: string, hosts: TestHost[]): Promise<void> {
    const port = freePort(), address = `${this.prefix}${this.next++}`, pushed = `127.0.0.1:${port}/library/${name}`;
    await sh(['docker', 'run', '-d', '--label', label, '--label', `two.run=${this.run}`, '--name', `bs5j-${this.run}-registry`,
      '--network', `bs5j-${this.run}`, '--ip', address, '-p', `127.0.0.1:${port}:5000`, '--tmpfs', '/var/lib/registry', 'registry:2']);
    await sh(['docker', 'tag', name, pushed]);
    try {
      for (let attempt = 0; !await succeeds(['docker', 'push', '-q', pushed]); attempt++) {
        if (attempt === 20) throw new Error(`Pushing ${name} to the test mirror failed`);
        await Bun.sleep(500);
      }
    } finally { await sh(['docker', 'rmi', pushed]); }
    await Promise.all(hosts.map((host) => this.exec(host, `python3 - <<'PY'
import json
path = '/etc/docker/daemon.json'
config = json.load(open(path))
config['registry-mirrors'] = ['http://${address}:5000']
json.dump(config, open(path, 'w'))
PY
systemctl restart docker`)));
  }

  // A clean shutdown and boot: /run is empty again, disks and addresses stay.
  async restart(host: TestHost): Promise<void> {
    await sh(['docker', 'restart', '-t', '30', host.container]);
    await this.ready(host);
  }

  // Removes only what carries this run's label.
  async remove(): Promise<void> {
    const mine = ['--filter', `label=two.run=${this.run}`];
    const list = async (args: string[]) => (await sh(['docker', ...args, ...mine])).split('\n').filter(Boolean);
    const containers = await list(['ps', '-aq']);
    if (containers.length) await sh(['docker', 'rm', '-f', '-v', ...containers]);
    const volumes = await list(['volume', 'ls', '-q']);
    if (volumes.length) await sh(['docker', 'volume', 'rm', ...volumes]);
    for (const network of await list(['network', 'ls', '-q'])) await sh(['docker', 'network', 'rm', network]);
    await rm(this.directory, { recursive: true, force: true });
    Bun.spawn = spawn;
    for (const [key, value] of Object.entries(this.previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
