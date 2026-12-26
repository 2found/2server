// The read key against a real sshd and sudo on a disposable VM: what a hostile
// holder tries, and what the operator's commands leave behind. DOCKER_TESTS=1.
import { describe,expect,test } from 'bun:test';
import { chmod,mkdir,mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkReadKeys,exportReadKeys,forgetReadKeys,installReadKeys,removeReadKeys } from '../src/modules/access/application/manage';
import { handOver } from '../src/modules/access/domain/connection';
import { afterAllWithin,beforeAllWithin } from './fixtures/host/hooks';
import { TestHosts,type TestHost } from './fixtures/host/hosts';
import { cli,operatorEnv } from './fixtures/host/move-server';

const enabled = process.env.DOCKER_TESTS === '1' && process.env.HOST_TESTS !== '0';
const entry = new URL('../src/cli.ts', import.meta.url).pathname;
const server = 'bs5jread';
const secret = 'S3cret-token-5f1c9a7e2b4d8c6a1e3f';
// Docker hands logs over 16 KB at a time; the second copy straddles that cut.
const app = `apiVersion: 2server.app/v1
kind: App
metadata:
  name: web
spec:
  image: busybox:1.37
  port: 8080
  memoryMb: 64
  cpus: 0.25
  env:
    APP_MODE: visible-plain-value
  secrets:
    API_TOKEN: {provider: vm, key: API_TOKEN}
  command:
    - sh
    - -c
    - echo "token=$API_TOKEN"; printf '%16370s' ''; echo "$API_TOKEN"; echo "b64 $(printf %s "$API_TOKEN" | base64)"; echo READY; echo ok > /tmp/healthz; exec httpd -f -p 8080 -h /tmp
`;

describe.skipIf(!enabled)('read-only access on a real VM', () => {
  let hosts: TestHosts, host: TestHost, dir: string, operator: string, reader: string;
  let agent: {pid: number; sock: string} | undefined;
  const env = (home: string) => operatorEnv(home, {TWO_SERVER_SSH_MUX: '0'});
  const op = (...args: string[]) => cli(entry, operator, env(operator), args);
  const read = (...args: string[]) => cli(entry, reader, env(reader), args);
  const ok = async (run: ReturnType<typeof op>) => { const done = await run; if (done.code !== 0) throw new Error(`exit ${done.code}: ${done.err}\n${done.out}`); return done; };

  // The holder of the key, with a plain ssh and nothing of the test's own keys.
  const sshArgs = (extra: string[], command: string[] = []) => ['/usr/bin/ssh', '-F', '/dev/null', '-i', join(dir, 'ci'), '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
    '-o', `UserKnownHostsFile=${join(dir, 'known')}`, '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10',
    '-p', String(host.port), ...extra, 'two-read@127.0.0.1', ...command];
  async function raw(argv: string[], input: string | Uint8Array<ArrayBuffer> = '', extraEnv: Record<string, string> = {}) {
    const p = Bun.spawn(argv, {stdin: new Blob([input]), stdout: 'pipe', stderr: 'pipe', env: {...process.env, ...extraEnv}, timeout: 60_000});
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return {out, err, code};
  }
  const holder = (input: string | Uint8Array<ArrayBuffer> = '', extra: string[] = [], command: string[] = [], extraEnv = {}) => raw(sshArgs(extra, command), input, extraEnv);
  const ask = async (request: unknown) => {
    const {out, err} = await holder(`${JSON.stringify(request)}\n`);
    const line = out.trim();
    if (!line.startsWith('2srv-read/1 ')) throw new Error(`no answer: ${out}${err}`);
    return {raw: out, ...JSON.parse(line.slice(line.indexOf('{'))) as {ok: boolean; data?: any; error?: {code: string; message: string}}};
  };
  const vm = (script: string) => hosts.exec(host, script);

  beforeAllWithin(async () => {
    hosts = await TestHosts.create();
    dir = await mkdtemp(join(tmpdir(), 'two-access-host-'));
    operator = join(dir, 'operator');
    reader = join(dir, 'reader');
    await mkdir(operator);
    await mkdir(join(reader, '.2server'), {recursive: true});
    host = await hosts.start('read', 'debian-13');
    await Bun.write(join(operator, 'server.json'), JSON.stringify(hosts.config(host, server)));
    await Bun.write(join(operator, 'web.yaml'), app);
    await Bun.write(join(operator, 'secrets.env'), `API_TOKEN=${secret}\n`);
    for (const key of ['ci', 'other']) await raw(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', key, '-f', join(dir, key)]);
    await ok(op('server', 'bootstrap', '-f', 'server.json', '--apply'));
    await ok(op('secret', 'set', '--app', 'web', '--env-file', 'secrets.env', '--apply'));
    await ok(op('deploy', '-f', 'web.yaml', '--apply'));
  }, 600_000);

  afterAllWithin(async () => {
    if (agent) process.kill(agent.pid);
    await hosts?.remove();
    if (dir) await rm(dir, {recursive: true, force: true});
  }, 120_000);

  test('sshd must admit the user, and add says why it would not', async () => {
    for (const [setting, reason] of [['AllowUsers root', 'AllowUsers'], ['ForceCommand /bin/false', 'ForceCommand'], ['AllowGroups root', 'AllowGroups']]) {
      await vm(`echo '${setting}' > /etc/ssh/sshd_config.d/01-test.conf; systemctl reload ssh`);
      const refused = await op('server', 'access', 'add', 'ci', '--public-key', join(dir, 'ci.pub'), '--apply');
      await vm('rm /etc/ssh/sshd_config.d/01-test.conf; systemctl reload ssh');
      expect([setting, refused.code, refused.err.includes(reason!)]).toEqual([setting, 1, true]);
    }
    expect(await vm('ls /opt/2server/access/keys; test -e /etc/sudoers.d/2server-access && echo sudo || echo none')).toBe('none\n');
  }, 120_000);

  test('add hands over a connection, and refuses a key that already opens a shell', async () => {
    const plan = await ok(op('server', 'access', 'add', 'ci', '--public-key', join(dir, 'ci.pub')));
    expect(plan.out).toContain('Pass --apply');
    const full = await vm('head -n 1 /root/.ssh/authorized_keys');
    await Bun.write(join(dir, 'full.pub'), full);
    const refused = await op('server', 'access', 'add', 'full', '--public-key', join(dir, 'full.pub'), '--apply');
    expect(refused.err).toContain('already logs in as root');
    const added = await ok(op('server', 'access', 'add', 'ci', '--public-key', join(dir, 'ci.pub'), '--apply', '--json'));
    const {connection, knownHosts} = added.json.data;
    expect(connection).toContain('access: read');
    await Bun.write(join(dir, 'known'), `${knownHosts}\n`);
    await Bun.write(join(reader, '.2server/connection.yaml'), `${connection}identityFile: ${join(dir, 'ci')}\n`);
    expect((await ok(op('server', 'access', 'list'))).out).toMatch(/ci +ssh-ed25519 +SHA256:/);
    expect(await vm('cat /var/lib/2server-read/.ssh/authorized_keys')).toStartWith('restrict,command="/usr/bin/sudo -n /usr/bin/python3 -I /opt/2server/access/read.py ci" ssh-ed25519 ');
    expect(await vm('stat -c "%U %a" /var/lib/2server-read /var/lib/2server-read/.ssh/authorized_keys /etc/sudoers.d/2server-access /opt/2server/access/read.py'))
      .toBe('root 755\nroot 644\nroot 440\nroot 600\n');
  }, 120_000);

  test('sudo runs exactly that command line and nothing else', async () => {
    const as = (command: string) => vm(`cd /tmp; su two-read -s /bin/sh -c '${command}' >/dev/null 2>&1 && echo ran || echo refused`);
    const program = 'sudo -n /usr/bin/python3 -I /opt/2server/access/read.py';
    for (const command of ['sudo -n cat /etc/shadow', 'sudo -n /usr/bin/python3 -I -c 1', `${program} other`, `${program} ci extra`, program,
      'sudo -n /usr/bin/python3 /opt/2server/access/read.py ci', `sudo -n -E /usr/bin/python3 -I /opt/2server/access/read.py ci`,
      `sudo -n PYTHONPATH=/tmp /usr/bin/python3 -I /opt/2server/access/read.py ci`, 'cat /opt/2server/access/read.py', 'ls /opt/2server'])
      expect([command, await as(command)]).toEqual([command, 'refused\n']);
    expect(await as(`echo | ${program} ci`)).toBe('ran\n');
  }, 60_000);

  test('no shell, no command, no file, no terminal', async () => {
    const touched = async () => expect(await vm('ls /tmp/pwned* 2>/dev/null || true')).toBe('');
    for (const command of [['id'], ['cat /etc/shadow'], ['sh', '-c', 'id'], ['touch /tmp/pwned1'], ['sudo -n id']]) {
      const done = await holder('', [], command);
      expect(done.out).toStartWith('2srv-read/1 - {"ok":false');
      expect(done.out + done.err).not.toMatch(/uid=|root:/);
    }
    const shell = await holder('id\ntouch /tmp/pwned2\ncat /etc/shadow\n');
    expect(shell.out).toStartWith('2srv-read/1 - {"ok":false,"error":{"code":"usage"');
    expect(shell.out + shell.err).not.toMatch(/uid=|root:/);
    const terminal = await holder('id\n', ['-tt']);
    expect(terminal.out + terminal.err).toContain('PTY allocation request failed');
    expect(terminal.out).not.toContain('uid=');
    const options = ['-F', '/dev/null', '-i', join(dir, 'ci'), '-o', 'IdentitiesOnly=yes', '-o', `UserKnownHostsFile=${join(dir, 'known')}`, '-o', 'BatchMode=yes', '-P', String(host.port)];
    await Bun.write(join(dir, 'upload'), 'x');
    for (const argv of [
      ['/usr/bin/sftp', ...options, '-b', join(dir, 'batch'), 'two-read@127.0.0.1'],
      ['/usr/bin/scp', ...options, 'two-read@127.0.0.1:/etc/hostname', join(dir, 'got')],
      ['/usr/bin/scp', '-O', ...options, 'two-read@127.0.0.1:/etc/hostname', join(dir, 'got')],
      ['/usr/bin/scp', ...options, join(dir, 'upload'), 'two-read@127.0.0.1:/tmp/pwned3'],
      ['/usr/bin/scp', '-O', ...options, join(dir, 'upload'), 'two-read@127.0.0.1:/tmp/pwned4'],
    ]) {
      await Bun.write(join(dir, 'batch'), 'ls /etc\nget /etc/shadow\nput ' + join(dir, 'upload') + ' /tmp/pwned5\n');
      expect([argv[0], (await raw(argv)).code === 0]).toEqual([argv[0]!, false]);
    }
    expect(await Bun.file(join(dir, 'got')).exists()).toBe(false);
    // The client's environment reaches neither Python nor Docker.
    await vm('printf "raise SystemExit(\\"planted\\")\\n" > /tmp/json.py');
    const hostile = await holder('{"v":1,"op":"state"}\n', ['-o', 'SetEnv=PYTHONPATH=/tmp LD_PRELOAD=/tmp/x.so DOCKER_HOST=tcp://192.0.2.1:1']);
    expect(hostile.out).toStartWith('2srv-read/1 state {"ok":true');
    await vm('rm /tmp/json.py');
    await touched();
  }, 180_000);

  test('no port, agent or X11 forwarding', async () => {
    const remote = await holder('', ['-o', 'ExitOnForwardFailure=yes', '-R', '45999:127.0.0.1:1', '-N']);
    expect(remote.code).not.toBe(0);
    expect(remote.err).toContain('remote port forwarding failed');
    const local = 40_000 + Math.floor(Math.random() * 10_000);
    const forward = Bun.spawn(sshArgs(['-N', '-L', `${local}:127.0.0.1:22`, '-D', String(local + 1)]), {stdin: 'ignore', stdout: 'ignore', stderr: 'pipe'});
    try {
      let banner = '';
      for (let attempt = 0; attempt < 100; attempt++) {
        const through = await raw(['/bin/sh', '-c', `nc -w 2 127.0.0.1 ${local} </dev/null; echo "nc=$?"`]);
        banner = through.out;
        if (banner.includes('nc=0')) break;
        await Bun.sleep(100);
      }
      expect(banner).toBe('nc=0\n');
    } finally { forward.kill(); }
    expect(await new Response(forward.stderr).text()).toContain('administratively prohibited');

    const sock = join(dir, 'agent.sock');
    const started = await raw(['ssh-agent', '-a', sock]);
    agent = {pid: +/SSH_AGENT_PID=(\d+)/.exec(started.out)![1]!, sock};
    // A session that sends nothing yet, so its processes can be looked at.
    const open = Bun.spawn(sshArgs(['-v', '-o', `ForwardAgent=${sock}`, '-X']), {stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: {...process.env, DISPLAY: ':99', SSH_AUTH_SOCK: sock}});
    const seen = await vm(`for i in $(seq 1 80); do pgrep -f 'python3 -I /opt/2server/access/read.py ci$' >/dev/null && break; sleep 0.1; done
for p in $(pgrep -f '/opt/2server/access/read.py ci'); do tr '\\0' '\\n' < /proc/$p/environ; done`);
    expect(seen).toContain('PATH=');
    expect(seen).not.toMatch(/SSH_AUTH_SOCK|DISPLAY/);
    open.stdin.end();
    await open.exited;
  }, 120_000);

  test('what arrives on stdin is bounded and checked', async () => {
    const started = Date.now();
    const big = await holder(new Uint8Array(5 * 1024 * 1024).fill(120));
    expect(big.out).toContain('"code":"usage"');
    expect(Date.now() - started).toBeLessThan(20_000);
    for (const request of ['{', '[]', '{"v":"1","op":"state"}', '{"v":1,"op":"shell"}', '{"v":1,"op":"logs","pod":"-f","tail":1}',
      '{"v":1,"op":"logs","app":"../../../etc","tail":1}', '{"v":1,"op":"logs","pod":"a;id","tail":1}', '{"v":1,"op":"state","x":1}'])
      expect([request, (await holder(`${request}\n`)).out.includes('"code":"usage"')]).toEqual([request, true]);
    // A silent session is ended, and only two run at once.
    const idle = [1, 2].map(() => Bun.spawn(sshArgs([]), {stdin: 'pipe', stdout: 'pipe', stderr: 'ignore'}));
    try {
      await vm(`for i in $(seq 1 80); do [ $(pgrep -cf '^/usr/bin/python3 -I /opt/2server/access/read.py') -ge 2 ] && exit 0; sleep 0.1; done; exit 1`);
      expect((await ask({v: 1, op: 'state'})).error?.code).toBe('busy');
      // What bounds the number of sessions a holder can keep open.
      expect(await vm(`for p in $(pgrep -u two-read); do grep '^Max processes' /proc/$p/limits | awk '{print $3}'; done | sort -u`)).toBe('64\n');
      for (const p of idle) expect(await new Response(p.stdout).text()).toContain('no request arrived in time');
    } finally { for (const p of idle) { p.stdin.end(); p.kill(); } }
  }, 120_000);

  test('only this server’s containers, and their logs without the secret', async () => {
    await vm(`docker run -d --name two-other-db-1 --label io.2server.owner=other busybox:1.37 echo theirs-only
printf 'FROM busybox:1.37\\nLABEL io.2server.owner=${server}\\n' | docker build -q -t forged - >/dev/null
docker run -d --name forged forged echo forged-output
docker run -d --name unlabelled busybox:1.37 echo plain-output`);
    const pods = await ask({v: 1, op: 'pods'});
    const names = pods.data.rows.map((r: any) => r.name);
    expect(names).toContain(`two-${server}-web-blue`);
    for (const name of ['two-other-db-1', 'forged', 'unlabelled']) {
      expect(names).not.toContain(name);
      const answer = await ask({v: 1, op: 'logs', pod: name, tail: 10});
      expect([name, answer.error?.code]).toEqual([name, 'not_found']);
    }
    for (const request of [{v: 1, op: 'logs', app: 'web', tail: 2000}, {v: 1, op: 'logs', pod: `two-${server}-web-blue`, tail: 2000}]) {
      const logs = await ask(request);
      expect(logs.data.output).toContain('token=[redacted]');
      expect(logs.data.output).toContain('READY');
      for (const hidden of [secret, secret.slice(0, 16), secret.slice(-16), Buffer.from(secret).toString('base64').slice(0, 20)]) expect(logs.raw).not.toContain(hidden);
    }
    const state = await ask({v: 1, op: 'state'});
    for (const hidden of [secret, 'visible-plain-value', 'PRIVATE KEY']) expect(state.raw).not.toContain(hidden);
    await vm('docker rm -f two-other-db-1 forged unlabelled >/dev/null; docker rmi forged >/dev/null');
  }, 120_000);

  test('a linked snapshot and a moved server are refused', async () => {
    const snapshot = '/opt/2server/control/current/snapshot.json';
    await vm(`cp -p ${snapshot} /root/kept; rm ${snapshot}; ln -s /etc/shadow ${snapshot}`);
    const linked = await ask({v: 1, op: 'state'});
    await vm(`rm ${snapshot}; cp -p /root/kept ${snapshot}`);
    expect(linked.error?.code).toBe('refused');
    expect(linked.raw).not.toContain('root:');
    await vm(`echo ${server}:moved > /opt/2server/edge/owner`);
    const moved = await ask({v: 1, op: 'logs', app: 'web', tail: 1});
    await vm(`echo ${server} > /opt/2server/edge/owner`);
    expect(moved.error?.code).toBe('moved');
  }, 60_000);

  test('the CLI with the read connection', async () => {
    expect((await ok(read('get', 'app', '--json'))).json.data).toEqual([expect.objectContaining({name: 'web', envKeys: ['APP_MODE']})]);
    expect((await ok(read('get', 'pod'))).out).toContain(`two-${server}-web-blue`);
    expect((await ok(read('describe', 'app', 'web'))).out).toContain('"name": "web"');
    const logs = await ok(read('logs', 'app', 'web'));
    expect(logs.out).toContain('READY');
    expect(logs.out).not.toContain(secret);
    const history = await ok(read('history', '--json'));
    expect(history.json.data.records.map((r: any) => r.action)).toContain('server access add');
    const doctor = await ok(read('doctor', '--json'));
    expect(doctor.json.data.server).toBe(server);
    expect(doctor.json.data.findings.map((f: any) => f.id)).not.toContain('access-outdated');
    expect(doctor.out).not.toContain(secret);
    const refused = await read('deploy', '-f', join(operator, 'web.yaml'), '--apply', '--json');
    expect([refused.code, refused.json.error.code]).toEqual([4, 'E_READ_ONLY']);
  }, 300_000);

  test('the hardening audit passes with the user, and a changed program is named and refreshed', async () => {
    const audit = await ok(op('server', 'harden'));
    expect(audit.out).toContain('the host baseline already holds');
    expect(audit.out).not.toContain('two-read');
    await vm(`echo ${'0'.repeat(64)} > /opt/2server/access/digest`);
    const before = await op('doctor', '--json');
    expect(before.json.data.findings.map((f: any) => f.id)).toContain('access-outdated');
    await ok(op('server', 'access', 'refresh', '--apply'));
    const after = await op('doctor', '--json');
    expect(after.json.data.findings.map((f: any) => f.id)).not.toContain('access-outdated');
    expect((await ask({v: 1, op: 'state'})).ok).toBe(true);
  }, 300_000);

  // The holder of an IAP connection: the printed known_hosts line is all ssh may
  // trust, and a fake gcloud pipes the tunnel to this VM's sshd.
  test('a read key through an IAP tunnel, with strict host keys under the alias', async () => {
    const plain = await ok(op('server', 'access', 'show', 'ci', '--json'));
    const hostKey = plain.json.data.knownHosts.split(' ').slice(1).join(' ');
    const {file, knownHosts} = handOver({kind: 'gcp', instance: 'two-vm', project: 'proj-1', zone: 'zone-a', iap: true}, undefined, hostKey);
    const bin = join(dir, 'iap-bin');
    await mkdir(bin);
    await Bun.write(join(bin, 'gcloud'), `#!/bin/sh\nprintf '%s ' "$@" > ${join(dir, 'gcloud.argv')}\nexec nc 127.0.0.1 ${host.port}\n`);
    await Bun.write(join(bin, 'ssh'), `#!/bin/sh\nexec /usr/bin/ssh -F /dev/null -o UserKnownHostsFile=${join(dir, 'iap-known')} -o GlobalKnownHostsFile=/dev/null -o IdentitiesOnly=yes -o IdentityAgent=none "$@"\n`);
    for (const name of ['gcloud', 'ssh']) await chmod(join(bin, name), 0o755);
    await Bun.write(join(dir, 'iap.yaml'), `${file}identityFile: ${join(dir, 'ci')}\n`);
    const tunneled = () => cli(entry, reader, {...env(reader), PATH: `${bin}:${process.env.PATH}`, SHELL: '/bin/sh'}, ['get', 'app', '--connection', join(dir, 'iap.yaml'), '--json']);
    await Bun.write(join(dir, 'iap-known'), `${knownHosts}\n`);
    expect((await ok(tunneled())).json.data).toEqual([expect.objectContaining({name: 'web'})]);
    expect(await Bun.file(join(dir, 'gcloud.argv')).text()).toContain('start-iap-tunnel two-vm 22 --listen-on-stdin --project=proj-1 --zone=zone-a');
    // These end without a login, and sshd would drop the connections after them.
    await vm("echo 'PerSourcePenalties no' > /etc/ssh/sshd_config.d/02-test.conf; systemctl reload ssh");
    try {
      for (const known of ['', `iap.two-vm.zone-a.proj-1 ${(await Bun.file(join(dir, 'other.pub')).text())}`]) {
        await Bun.write(join(dir, 'iap-known'), known);
        expect((await tunneled()).json.error.code).toBe('E_SSH_HOST_KEY');
      }
    } finally { await vm('rm /etc/ssh/sshd_config.d/02-test.conf; systemctl reload ssh'); }
  }, 180_000);

  test('what a server move does with the keys: export, check, remove everything, install', async () => {
    const c = hosts.config(host, server);
    const exported = await exportReadKeys(c);
    expect(exported.map(k => k.name)).toEqual(['ci']);
    expect(await checkReadKeys(c, exported)).toEqual([]);
    const rootKey = (await vm('head -n 1 /root/.ssh/authorized_keys')).split(' ').slice(0, 2).join(' ');
    expect(await checkReadKeys(c, [{name: 'full', key: rootKey, addedAt: 0}])).toEqual([{name: 'full', reason: expect.stringContaining('as root')}]);
    const left = 'getent passwd two-read || true; ls -d /var/lib/2server-read /opt/2server/access /etc/sudoers.d/2server-access /etc/security/limits.d/2server-access.conf 2>/dev/null || true';
    await removeReadKeys(c);
    await removeReadKeys(c);
    // Checked on the VM: failed logins would make sshd drop the next connections.
    expect(await vm(left)).toBe('');
    // Asked before the user exists, as on a new VM.
    await vm("echo 'AllowGroups root' > /etc/ssh/sshd_config.d/01-test.conf");
    await expect(checkReadKeys(c, exported)).rejects.toThrow('AllowGroups');
    await expect(installReadKeys(c, server, exported)).rejects.toThrow('AllowGroups');
    await vm('rm /etc/ssh/sshd_config.d/01-test.conf');
    expect(await vm('test -e /var/lib/2server-read/.ssh/authorized_keys && echo key || echo none')).toBe('none\n');
    await expect(installReadKeys(c, 'another', exported)).rejects.toThrow();
    // A key left from an earlier life of the VM does not stay.
    const other = (await Bun.file(join(dir, 'other.pub')).text()).split(' ').slice(0, 2).join(' ');
    await installReadKeys(c, server, [...exported, {name: 'revoked', key: other, addedAt: 0}]);
    expect(await installReadKeys(c, server, exported)).toEqual([]);
    expect(await installReadKeys(c, server, exported)).toEqual([]);
    expect(await exportReadKeys(c)).toEqual(exported);
    await installReadKeys(c, server, [...exported, {name: 'revoked', key: other, addedAt: 0}]);
    await forgetReadKeys(c, ['revoked', 'never-there']);
    expect(await exportReadKeys(c)).toEqual(exported);
    expect(await vm('cat /var/lib/2server-read/.ssh/authorized_keys | wc -l')).toBe('1\n');
    expect((await ask({v: 1, op: 'state'})).ok).toBe(true);
  }, 180_000);

  test('after remove the key opens nothing, not even a connection it had', async () => {
    const control = join(tmpdir(), `two-cm-${host.port}`);
    const master = await holder('', ['-M', '-S', control, '-N', '-f']);
    expect(master.code).toBe(0);
    expect((await raw(sshArgs(['-O', 'check', '-S', control]))).code).toBe(0);
    await ok(op('server', 'access', 'remove', 'ci', '--apply'));
    const reused = await holder('{"v":1,"op":"state"}\n', ['-S', control]);
    expect(reused.out).toBe('');
    expect(reused.err).toContain('Permission denied');
    expect((await raw(sshArgs(['-O', 'check', '-S', control]))).code).not.toBe(0);
    const gone = await read('get', 'app', '--json');
    expect(gone.json.error.code).toBe('E_SSH_AUTH');
    expect(await vm('test -e /etc/sudoers.d/2server-access && echo sudo || echo none; cat /var/lib/2server-read/.ssh/authorized_keys')).toBe('none\n');
    expect((await ok(op('server', 'access', 'list'))).out).toContain('No read-only keys.');
  }, 120_000);
});
