import { describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ensureLinkHost, setLinkPeers, waitForHandshake } from '../src/modules/cluster/infrastructure/link';
import type { Config } from '../src/modules/config/application/config';
import { acquire, fetchRevision, fetchSnapshot, release, storeSnapshot, type Snapshot, type Tombstone } from '../src/modules/control/application/snapshot';
import type { MoveUnit } from '../src/modules/extensions/domain/move';
import type { Tree } from '../src/modules/move/domain/host';
import type { MoveJournal } from '../src/modules/move/domain/journal';
import { moveTrees, unsafePath } from '../src/modules/move/domain/trees';
import { closeDoor, fence, removeContainers, resetFinished, uncopied, unfence, updateTombstone, wipe, withdrawControl } from '../src/modules/move/infrastructure/fence';
import {
  changedSince, copyRegistryLogins, edgeAnswersMarker, installPackages, measureTrees, missingMounts, readHost,
  readUnits, removeOrigin, runUnitScript, setTimers, takeLease, writeJournal, writeOrigin, writeUnits,
} from '../src/modules/move/infrastructure/host';
import { copyPass, ensureVolumes, missingImages, pullImage, sendImage, startSource, stopSource } from '../src/modules/move/infrastructure/transfer';
import { afterAllWithin, beforeAllWithin } from './fixtures/host/hooks';
import { type TestHost, TestHosts } from './fixtures/host/hosts';

const integration = process.env.DOCKER_TESTS === '1' && process.env.HOST_TESTS !== '0' ? describe : describe.skip;

const unit = (more: Partial<MoveUnit> = {}): MoveUnit => ({ name: 'api', kind: 'app', start: 'after-open', paths: [], volumes: [],
  timers: [], images: [], scripts: { stop: 'true', resume: 'true', start: 'true', verify: 'true' }, ...more });

test('trees are the unit paths and volumes plus the shared directories, without nested ones', () => {
  const trees = moveTrees([unit({ paths: ['/opt/2server/data/api/', '/opt/2server/apps/api', '/srv/x', '/srv/x/y'], volumes: ['v', 'v'] }),
    unit({ paths: ['/srv/xy'], volumes: ['w'] })]);
  expect(trees.filter(t => t.kind === 'path').map(t => t.name)).toEqual([
    ...['apps', 'edge', 'backups', 'metrics', 'webhooks', 'security/allowed.d'].map(d => `/opt/2server/${d}`),
    '/opt/2server/data/api', '/srv/x', '/srv/xy']);
  expect(trees.filter(t => t.kind === 'volume').map(t => t.name)).toEqual(['v', 'w']);
});

test('protected, shallow and unnormalised paths are never a tree', () => {
  for (const path of ['', '/', 'opt/data', '/opt', '/data', '/etc', '/etc/nginx', '/var', '/var/lib', '/usr', '/usr/local', '/home', '/root', '/root/x',
    '/opt/2server', '/opt/2server/control', '/opt/2server/control/x', '/opt/2server/runtime', '/opt/2server/edge/owner', '/opt/2server/security',
    '/var/lib/docker', '/var/lib/docker/volumes/x', '/proc/1', '/opt/2server/data/../control', '/opt//data', '/opt/data/.', '/opt/data/',
    '/opt/data\nmore', '/opt/%HOME%', '/opt/a\\'])
    expect([path, unsafePath(path) !== undefined]).toEqual([path, true]);
  for (const path of ['/opt/2server/data', '/opt/2server/apps', '/opt/2server/security/allowed.d', '/home/app', '/mnt/disk', '/srv/my data'])
    expect([path, unsafePath(path)]).toEqual([path, undefined]);
});

const scope = { trees: [] as Tree[], copied: [] as Tree[], keep: [] as string[], discard: [] as string[] };
test('an unsafe tree, volume or name is refused before anything reaches a host', async () => {
  // Nothing answers here: a call that reached SSH would fail with another error.
  const host = { ssh: { kind: 'ssh', host: 'unused.invalid', user: 'x', port: 22 } } as Config;
  const bad: Tree[][] = [[{ kind: 'path', name: '/opt/2server/data' }, { kind: 'path', name: '/etc' }], [{ kind: 'path', name: '/opt/2server' }],
    [{ kind: 'volume', name: '../etc' }]];
  for (const trees of bad) {
    for (const attempt of [() => wipe(host, 'prod', { ...scope, trees }), () => startSource(host, '10.213.0.1', trees),
      () => measureTrees(host, trees), () => copyPass(host, host, { address: '10.213.0.1', password: 'a'.repeat(64), trees })])
      await expect(attempt()).rejects.toThrow('Refusing');
  }
  await expect(wipe(host, 'prod', { ...scope, keep: ['a;reboot'] })).rejects.toThrow('Invalid container name');
  await expect(setTimers(host, ['x; reboot'], false)).rejects.toThrow('invalid timer');
  await expect(edgeAnswersMarker(host, ["a'b"], '1f2e3d4c')).rejects.toThrow('Invalid host');
  await expect(missingImages(host, ['--all'])).rejects.toThrow('Invalid image');
});

integration('move scripts on two hosts', () => {
  const image = 'alpine:3.19', caddy = 'caddy:2.10.2-alpine', cidr = '10.213.0.0/24', oldAddress = '10.213.0.1';
  const volume = 'claim-data-blue', data = '/opt/2server/data/app', volumeData = `/var/lib/docker/volumes/${volume}/_data`;
  const units = [unit({ paths: [data, '/opt/2server/data/missing'], volumes: [volume], timers: ['bs5j-job'] })];
  const trees = moveTrees(units), unitTrees: Tree[] = [{ kind: 'path', name: data }, { kind: 'volume', name: volume }];
  const own = { trees: unitTrees, copied: trees, keep: ['kept'], discard: [] as string[] };
  let hosts: TestHosts, a: TestHost, b: TestHost, old: Config, to: Config, snapshot: Snapshot, temp: string;
  const id = crypto.randomUUID();
  const onA = (script: string) => hosts.exec(a, script), onB = (script: string) => hosts.exec(b, script);

  const journal = (more: Partial<MoveJournal> = {}): MoveJournal => ({ version: 1, id, server: 'bs5j', startedAt: new Date().toISOString(),
    to: { ssh: to.ssh, disks: [] }, done: {}, leaveBehind: [], measured: { bytes: 0 }, ...more });
  const tombstone = (more: Partial<Tombstone['moved']> = {}): Tombstone => ({ version: 1, revision: crypto.randomUUID(),
    config: { version: 1, name: 'bs5j', ssh: old.ssh, edge: old.edge }, env: {}, state: {},
    moved: { id, to: { ssh: to.ssh }, at: new Date().toISOString(), ...more } });

  async function publish(host: Config, revision: Snapshot): Promise<void> {
    const token = await acquire(host, 'test');
    try { expect(await storeSnapshot(host, revision, token)).toBe(true); } finally { await release(host, token); }
  }

  // Everything a copy must preserve, as one comparable text per host.
  const manifest = (run: (script: string) => Promise<string>) => run(`python3 - <<'PY'
import os, stat, hashlib
for root in ['${data}', '${volumeData}', '/opt/2server/apps', '/opt/2server/edge']:
    rows, inodes = [], {}
    for path in (os.path.join(folder, name) for folder, dirs, files in os.walk(root) for name in dirs + files):
        rel, s = os.path.relpath(path, root), os.lstat(path)
        if root.endswith('/edge') and (rel in ('owner', 'current.next') or rel.startswith('previous.')):
            continue
        extra = sorted((k, os.getxattr(path, k, follow_symlinks=False).hex()) for k in os.listxattr(path, follow_symlinks=False))
        content = os.readlink(path) if stat.S_ISLNK(s.st_mode) else hashlib.sha256(open(path, 'rb').read()).hexdigest() if stat.S_ISREG(s.st_mode) else ''
        if stat.S_ISREG(s.st_mode) and s.st_nlink > 1:
            inodes.setdefault(s.st_ino, []).append(rel)
        rows.append(repr((rel, oct(s.st_mode), s.st_uid, s.st_gid, content, extra)))
    print(root, *sorted(rows), *sorted(repr(sorted(g)) for g in inodes.values()), sep='\\n')
PY`);
  // A same-size edit that puts the old mtime back: only its ctime gives it away.
  const sneak = (file: string) => onA(`cd ${data}; cp -p ${file} /tmp/ref; printf Z | dd of=${file} bs=1 seek=3 conv=notrunc status=none; touch -r /tmp/ref ${file}`);

  // Every argv on both hosts while `work` runs.
  async function watched<T>(work: () => Promise<T>): Promise<{ result: T; seen: string }> {
    const sampler = `rm -f /tmp/stop /tmp/argv; setsid python3 - >/dev/null 2>&1 <<'PY' &
import os, time
seen = set()
while not os.path.exists('/tmp/stop'):
    for p in filter(str.isdigit, os.listdir('/proc')):
        try: seen.add(open('/proc/' + p + '/cmdline', 'rb').read().replace(b'\\0', b' '))
        except OSError: pass
    time.sleep(0.005)
open('/tmp/argv.tmp', 'wb').write(b'\\n'.join(seen))
os.replace('/tmp/argv.tmp', '/tmp/argv')
PY
sleep 0.3`;
    await Promise.all([onA(sampler), onB(sampler)]);
    const result = await work();
    const collect = 'touch /tmp/stop; until [ -f /tmp/argv ]; do sleep 0.05; done; cat /tmp/argv';
    return { result, seen: (await Promise.all([onA(collect), onB(collect)])).join('\n') };
  }

  beforeAllWithin(async () => {
    temp = await mkdtemp(join(tmpdir(), 'bs5j-move-'));
    hosts = await TestHosts.create();
    [a, b] = await Promise.all([hosts.start('old', 'debian-12'), hosts.start('new', 'debian-13')]);
    [old, to] = [hosts.config(a), hosts.config(b)];
    await Promise.all([hosts.loadImage(a, image), hosts.loadImage(a, caddy), hosts.loadImage(b, caddy)]);
    const [oldKey, newKey] = await Promise.all([ensureLinkHost(old, { address: oldAddress, port: 51820, cidr }),
      ensureLinkHost(to, { address: '10.213.0.254', port: 51820, cidr })]);
    await setLinkPeers(old, [{ publicKey: newKey.publicKey, address: '10.213.0.254', endpoint: b.address, port: 51820 }]);
    await setLinkPeers(to, [{ publicKey: oldKey.publicKey, address: oldAddress, endpoint: a.address, port: 51820 }]);
    await waitForHandshake(to, oldAddress);

    snapshot = { version: 1, revision: crypto.randomUUID(), config: old, env: {}, state: {} };
    await onA(`install -d -m 700 /opt/2server; mkdir -p /opt/2server/edge; echo bs5j > /opt/2server/edge/owner`);
    await publish(old, snapshot);
    await onA(`mkdir -p /opt/2server/{apps/api,edge/releases/one/tls,edge/apps,runtime,backups,data/app/'dir with space'}
echo env > /opt/2server/apps/api/app.env; echo key > /opt/2server/edge/releases/one/tls/key.pem; echo runtime > /opt/2server/runtime/only-old
ln -s releases/one /opt/2server/edge/current; ln -s releases/one /opt/2server/edge/current.next; echo old > /opt/2server/edge/previous.next
cd ${data}; echo plain > plain; echo spaced > 'dir with space/a b'; echo newline > $'new\\nline'
echo trap-one > trap1; echo trap-two > trap2; echo gone > gone; echo owned > owned; chown 1234:5678 owned; chmod 640 owned
ln plain hard; ln -s plain relative; ln -s /etc/hostname absolute; ln -s ../../../../etc up
truncate -s 30M sparse; printf end >> sparse; dd if=/dev/urandom of=random bs=1M count=48 status=none
docker volume create --label io.2server.owner=bs5j --label io.2server.app=api ${volume} >/dev/null
echo in-volume > ${volumeData}/file; chown 999:999 ${volumeData}
python3 - <<'PY'
import os, struct
acl = struct.pack('<I', 2) + b''.join(struct.pack('<HHI', *e) for e in [(1, 6, 0xffffffff), (2, 4, 4321), (4, 4, 0xffffffff), (16, 4, 0xffffffff), (32, 0, 0xffffffff)])
for path in ['${data}/owned', '${volumeData}/file']:
    os.setxattr(path, 'system.posix_acl_access', acl)
    os.setxattr(path, 'user.note', b'kept')
PY`);
    // What the new VM keeps: its own owner file, and a tree the old one lacks.
    await onB(`install -d -m 700 /opt/2server; mkdir -p /opt/2server/{edge,data/missing}; echo bs5j-new > /opt/2server/edge/owner; echo mine > /opt/2server/data/missing/keep`);
  }, 600_000);
  afterAllWithin(async () => {
    await hosts?.remove();
    await rm(temp, { recursive: true, force: true });
  }, 90_000);

  test('state, journal and units are stored and read back, and an open journal is not replaced', async () => {
    const before = await readHost(old);
    expect(before).toMatchObject({ root: true, os: 'debian-12', osName: 'Debian 12', control: 'live', revision: snapshot.revision, owner: 'bs5j', containers: [] });
    expect(Math.abs(Date.parse(before.currentSince!) - Date.now())).toBeLessThan(600_000);
    expect(await readHost(to)).toMatchObject({ os: 'debian-13', control: 'none', containers: [] });
    await expect(writeJournal(old, journal())).rejects.toMatchObject({ code: 'E_MOVE_INCOMPLETE' });
    const first = journal();
    await writeJournal(old, first, true);
    await writeJournal(old, { ...first, done: { prepare: first.startedAt } }, true);
    await expect(writeJournal(old, journal({ id: crypto.randomUUID() }), true)).rejects.toMatchObject({ code: 'E_MOVE_INCOMPLETE', options: { exit: 3 } });
    expect((await readHost(old)).journal).toMatchObject({ id, done: { prepare: first.startedAt } });
    await expect(readUnits(old)).rejects.toThrow('no saved move units');
    const saved = [unit({ scripts: { ...units[0]!.scripts, stop: "echo \"a'b\"\n$(true)" } })];
    await writeUnits(old, saved);
    expect(await readUnits(old)).toEqual(saved);
    expect((await onA('stat -c %a /opt/2server/control/move.json /opt/2server/control/move-units.json')).trim()).toBe('600\n600');
    await writeOrigin(to, { version: 1, id, from: old.ssh });
    expect((await readHost(to)).origin).toEqual({ version: 1, id, from: old.ssh });
    await onB('echo "{" > /opt/2server/control/move.json');
    await expect(readHost(to)).rejects.toThrow('move journal on the VM is unreadable');
    await onB('rm /opt/2server/control/move.json');
    await removeOrigin(to); await removeOrigin(to);
    expect((await readHost(to)).origin).toBeUndefined();
  });

  test('one lease at a time, free again after the holder is killed', async () => {
    const lease = await takeLease(old);
    expect(lease.alive()).toBe(true);
    await expect(takeLease(old)).rejects.toMatchObject({ code: 'E_LOCKED', options: { retryable: true, details: { pid: process.pid } } });
    await lease.end();
    const holder = join(temp, 'holder.ts');
    await writeFile(holder, `import { takeLease } from ${JSON.stringify(resolve(import.meta.dir, '../src/modules/move/infrastructure/host'))};
await takeLease(JSON.parse(process.argv[2]!));
console.log('held');
setInterval(() => {}, 1000);`);
    const child = Bun.spawn([process.execPath, holder, JSON.stringify(old)], { env: process.env, stdout: 'pipe', stderr: 'inherit' });
    expect(new TextDecoder().decode((await child.stdout.getReader().read()).value)).toContain('held');
    await expect(takeLease(old)).rejects.toMatchObject({ code: 'E_LOCKED', options: { details: { pid: child.pid } } });
    child.kill(9);
    await child.exited;
    const deadline = Date.now() + 15_000;
    let next;
    while (!next) next = await takeLease(old).catch(error => { if (Date.now() > deadline) throw error; return undefined; });
    await next.end();
    // A script a killed CLI left running ends before the next one starts.
    await onA('setsid flock /var/lock/2server-move.lock sh -c "sleep 3; touch /tmp/done" >/dev/null 2>&1 & sleep 0.2');
    await readHost(old);
    expect((await onA('ls /tmp/done')).trim()).toBe('/tmp/done');
  }, 60_000);

  test('unit scripts, packages, disks, sizes, timers and registry logins', async () => {
    expect(await runUnitScript(to, 'start x', 'cat; echo "$((1+1)) lines"\necho two # trailing comment')).toBe('2 lines\ntwo\n');
    for (const script of ['echo SECRET-OUT; false', 'echo "$UNSET_SECRET-OUT"', 'false | true', 'exit 255']) {
      const error = await runUnitScript(to, 'stop redis', script).catch(e => e as Error);
      expect(error).toMatchObject({ code: 'E_FAILED', message: 'stop redis failed on the VM' });
    }
    // What a unit leaves running must not keep the host lock.
    await runUnitScript(to, 'start x', 'setsid sleep 30 >/dev/null 2>&1 &');
    await onB('flock -n /var/lock/2server-move.lock true');

    await onB('rm -f /usr/bin/wg; dpkg --purge wireguard-tools >/dev/null 2>&1 || true');
    await installPackages(to); await installPackages(to);
    await onB('command -v rsync wg >/dev/null');

    const sizes = await measureTrees(old, trees);
    expect(sizes.find(s => s.key === `path:${data}`)).toMatchObject({ exists: true, filesystem: '/' });
    // Sparse data counts what it occupies.
    expect(sizes.find(s => s.key === `path:${data}`)!.bytes).toBeGreaterThan(48e6);
    expect(sizes.find(s => s.key === `path:${data}`)!.bytes).toBeLessThan(60e6);
    expect(sizes.find(s => s.key === 'path:/opt/2server/data/missing')).toMatchObject({ exists: false, bytes: 0 });
    expect(sizes.find(s => s.key === `volume:${volume}`)).toMatchObject({ exists: true, filesystem: '/var/lib/docker' });
    expect(await measureTrees(to, [{ kind: 'volume', name: volume }])).toMatchObject([{ exists: false, filesystem: '/var/lib/docker' }]);
    expect(await missingMounts(to, ['/var/lib/docker', '/mnt/nope', '/opt/2server'])).toEqual(['/mnt/nope', '/opt/2server']);

    await onB(`printf '[Service]\\nType=oneshot\\nExecStart=/bin/sleep 60\\n' > /etc/systemd/system/bs5j-job.service
printf '[Timer]\\nOnActiveSec=600\\n[Install]\\nWantedBy=timers.target\\n' > /etc/systemd/system/bs5j-job.timer`);
    await setTimers(to, ['bs5j-job'], true);
    await onB('systemctl start --no-block bs5j-job.service; systemctl is-enabled bs5j-job.timer');
    await setTimers(to, ['bs5j-job.timer', 'bs5j-absent'], false);
    // A job cut short counts as failed; what matters is that neither runs.
    expect((await onB('systemctl is-active bs5j-job.timer bs5j-job.service || true')).trim()).toMatch(/^inactive\n(inactive|failed)$/);

    await onA(`mkdir -p /root/.docker; printf '{"auths":{"one.example":{"auth":"T25l"},"two.example":{"auth":"b2xk"},"helper.example":{}},"credHelpers":{"gcp.example":"gcr"}}' > /root/.docker/config.json`);
    await onB(`mkdir -p /root/.docker; printf '{"auths":{"two.example":{"auth":"bmV3"}}}' > /root/.docker/config.json`);
    expect(await copyRegistryLogins(old, to)).toEqual(['gcp.example', 'one.example']);
    expect(JSON.parse(await onB('cat /root/.docker/config.json'))).toEqual({ auths: { 'two.example': { auth: 'bmV3' }, 'one.example': { auth: 'T25l' } }, credHelpers: { 'gcp.example': 'gcr' } });
    expect((await onB('stat -c %a /root/.docker/config.json')).trim()).toBe('600');
    await onB('rm /root/.docker/config.json');
  }, 90_000);

  test('the copy serves only the trees, and every pass with a time leaves older files equal', async () => {
    await ensureVolumes(old, to, [volume]); await ensureVolumes(old, to, [volume]);
    expect((await onB(`docker volume inspect -f '{{.Driver}} {{json .Labels}}' ${volume}`)).trim()).toBe('local {"io.2server.app":"api","io.2server.owner":"bs5j"}');
    await onB(`docker volume create --label io.2server.owner=other foreign >/dev/null`);
    await onA(`docker volume create foreign >/dev/null; docker volume create -o type=tmpfs -o device=tmpfs bound >/dev/null`);
    await expect(ensureVolumes(old, to, ['foreign'])).rejects.toThrow('belongs to something else');
    await expect(ensureVolumes(old, to, ['bound'])).rejects.toThrow('mount options');
    await expect(measureTrees(old, [{ kind: 'volume', name: 'bound' }])).rejects.toThrow('mount options');

    // A server that cannot listen leaves no password behind.
    await expect(startSource(old, '224.0.0.1', trees)).rejects.toThrow('did not start');
    expect((await onA('ls /run/2server-move 2>/dev/null || echo gone')).trim()).toBe('gone');
    const source = await startSource(old, oldAddress, trees);
    expect(source.trees.map(t => t.name)).toEqual(['/opt/2server/apps', '/opt/2server/edge', '/opt/2server/backups', data, volume]);
    expect((await onA('ss -H -ltn | grep 8873 | awk \'{print $4}\'')).trim()).toBe(`${oldAddress}:8873`);
    expect((await onA('stat -c %a /run/2server-move /run/2server-move/secrets')).trim()).toBe('700\n600');
    const config = await onA('cat /run/2server-move/rsyncd.conf');
    expect(config.match(/^path = .*/gm)!.length).toBe(source.trees.length + 1);
    expect(config).not.toContain(source.password);
    const ask = (password: string, args: string) => onB(`RSYNC_PASSWORD=${password} rsync ${args} >/dev/null 2>&1 && echo ok || echo no`);
    const apps = `rsync://move@${oldAddress}:8873/${config.match(/\[(t[a-f0-9]{16})\]\npath = \/opt\/2server\/apps\n/)![1]}/`;
    expect((await ask(source.password, `-r ${apps} /tmp/probe/`)).trim()).toBe('ok');
    expect((await ask('wrong', `-r ${apps} /tmp/probe2/`)).trim()).toBe('no');
    expect((await ask(source.password, `/etc/hostname ${apps}`)).trim()).toBe('no');

    const { result: first, seen } = await watched(() => copyPass(old, to, source));
    expect(seen).toContain('--password-file=/run/2server-move/password');
    expect(seen).toContain('--daemon');
    expect(seen).not.toContain(source.password);
    expect(first).toMatchObject({ checked: 0, fixed: 0 });
    expect(first.bytes).toBeGreaterThan(48e6);
    expect(await manifest(onB)).toBe(await manifest(onA));
    expect((await onB(`cat /opt/2server/edge/owner /opt/2server/data/missing/keep; ls /opt/2server; ls /opt/2server/edge
test $(($(stat -c %b ${data}/sparse) * 512)) -lt 5000000; test ! -e /run/2server-move`)).trim())
      .toBe('bs5j-new\nmine\napps\nbackups\ncontrol\ndata\nedge\nsecurity\napps\ncurrent\nowner\nreleases');

    await sneak('trap1');
    await onA(`cd ${data}; rm gone; echo more > added`);
    const second = await copyPass(old, to, source, first.startedAt);
    expect(second.fixed).toBe(1);
    expect(second.checked).toBeGreaterThan(0);
    expect(await manifest(onB)).toBe(await manifest(onA));
    await sneak('trap2');
    // The final pass repeats until a comparison has nothing left to fix.
    expect((await copyPass(old, to, source, second.startedAt)).fixed).toBe(1);
    expect((await copyPass(old, to, source, second.startedAt)).fixed).toBe(0);
    expect(await manifest(onB)).toBe(await manifest(onA));

    // A leftover of a killed run: a script holding the copy lock over a running unit.
    await onB(`systemd-run --unit=bs5j-leftover --collect -q flock /var/lock/2server-move-copy.lock systemd-run --unit=two-move-copy --collect --wait -q sleep 600
until systemctl is-active -q two-move-copy; do sleep 0.05; done`);
    expect((await copyPass(old, to, source, second.startedAt)).fixed).toBe(0);

    // rsync's "a file vanished" is normal; any other failure is not.
    const fake = (code: number) => onB(`printf '#!/bin/sh\\n/usr/bin/rsync "$@" || exit\\nexit ${code}\\n' > /usr/local/bin/rsync; chmod +x /usr/local/bin/rsync`);
    await fake(24);
    expect((await copyPass(old, to, source, second.startedAt)).fixed).toBe(1);
    await fake(12);
    await expect(copyPass(old, to, source)).rejects.toThrow('failed (rsync exit 12)');
    await onB('rm /usr/local/bin/rsync');

    // A target that would put the copy, and its deletions, somewhere else.
    await onB(`mv ${data} /srv/parked; mkdir -p /srv/precious; echo precious > /srv/precious/file; ln -s /srv/precious ${data}`);
    await expect(copyPass(old, to, source)).rejects.toThrow('symlink');
    await onB(`test "$(ls /srv/precious)" = file; rm ${data}; mv /srv/parked ${data}`);

    await stopSource(old); await stopSource(old);
    expect((await onA('ss -H -ltn | grep -c 8873 || true; ls /run/2server-move 2>/dev/null || echo gone')).trim()).toBe('0\ngone');
    await expect(copyPass(old, to, source)).rejects.toThrow('copy server is not running');
  }, 90_000);

  test('images are found missing, sent from the old VM and pull failures are named', async () => {
    await onA(`docker tag ${image} bs5j-local:1`);
    expect(await missingImages(to, ['bs5j-local:1', caddy])).toEqual(['bs5j-local:1']);
    await sendImage(old, to, oldAddress, 'bs5j-local:1');
    expect(await missingImages(to, ['bs5j-local:1'])).toEqual([]);
    expect((await onA('ls /var/tmp/2server-move /run/2server-move 2>/dev/null || echo gone; ss -H -ltn | grep -c 8873 || true')).trim()).toBe('gone\n0');
    expect((await onB('ls /var/tmp/2server-move-in /run/2server-move 2>/dev/null || echo gone')).trim()).toBe('gone');
    await expect(pullImage(to, '127.0.0.1:1/none:1')).rejects.toMatchObject({ code: 'E_IMAGE_PULL' });
  }, 60_000);

  test('a closed door refuses a late publish, and only an unopened VM loses its containers', async () => {
    const token = crypto.randomUUID(), next = { ...snapshot, revision: id, config: to };
    await onB('echo bs5j > /opt/2server/edge/owner');
    await acquire(to, 'server move', ['server'], 0, token);
    expect(await closeDoor(to, token)).toBe('closed');
    await expect(storeSnapshot(to, next, token)).rejects.toThrow();
    expect((await readHost(to)).control).toBe('none');
    expect(await closeDoor(to, token)).toBe('closed');

    await publish(to, next);
    await onB(`docker run -d --name web --restart unless-stopped -v ${volume}:/data ${caddy} sleep 600 >/dev/null
docker run -d --name two-server-edge --label com.docker.compose.project=two-server-edge ${caddy} sleep 600 >/dev/null`);
    expect(await closeDoor(to, token)).toBe('open');
    await expect(removeContainers(to)).rejects.toThrow('serves as a master');
    await expect(copyPass(old, to, { address: oldAddress, password: 'a'.repeat(64), trees: unitTrees })).rejects.toThrow();
    await withdrawControl(to); await withdrawControl(to);
    expect((await readHost(to)).control).toBe('none');
    await removeContainers(to); await removeContainers(to);
    expect((await onB(`docker ps -a --format '{{.Names}}'; docker volume ls -q | grep -c ${volume}`)).trim()).toBe('two-server-edge\n1');
    await onB('docker rm -f two-server-edge >/dev/null');
  }, 60_000);

  test('the edge answers 503 with the marker on the VM itself', async () => {
    await onB(`mkdir -p /srv/caddy; cat > /srv/caddy/Caddyfile <<'C'
{
  skip_install_trust
}
a.example.test {
  tls internal
  header X-2server-Maintenance 1f2e3d4c
  respond "maintenance" 503
}
C
docker run -d --name two-probe-edge -p 443:443 -v /srv/caddy:/etc/caddy:ro ${caddy} >/dev/null`);
    await edgeAnswersMarker(to, ['a.example.test'], '1f2e3d4c');
    await expect(edgeAnswersMarker(to, ['a.example.test'], 'deadbeef')).rejects.toThrow('does not answer 503');
    await onB('docker rm -f two-probe-edge >/dev/null');
  }, 60_000);

  test('the fence stops what runs, survives a crash and a reboot, and unfence restores the policies', async () => {
    const run = (name: string, more: string) => `docker run -d --stop-timeout 1 --name ${name} ${more} ${image} sleep 600 >/dev/null`;
    await onA(`${run('api', `--restart unless-stopped -v ${volume}:/data`)}
${run('worker', '--restart always')}
${run('retry', '--restart on-failure:3')}
${run('kept', '--restart unless-stopped')}
${run('two-server-edge', '--restart unless-stopped --label com.docker.compose.project=two-server-edge')}`);
    const policies = () => onA(`docker inspect -f '{{.Name}} {{.HostConfig.RestartPolicy.Name}}:{{.HostConfig.RestartPolicy.MaximumRetryCount}} {{.State.Running}}' api worker retry kept two-server-edge`);
    const original = await policies();
    expect((await readHost(old)).containers).toEqual(['api', 'kept', 'retry', 'worker']);
    await expect(wipe(old, 'bs5j', { ...own, keep: [] })).rejects.toThrow('has locked');

    // Fails after the policies are cleared, before the tombstone is in place.
    await onA('mount --bind /opt/2server/control/revisions /opt/2server/control/revisions; mount -o remount,bind,ro /opt/2server/control/revisions');
    await expect(fence(old, tombstone(), ['kept'])).rejects.toThrow();
    expect((await readHost(old)).control).toBe('live');
    await onA('umount /opt/2server/control/revisions');
    await fence(old, tombstone(), ['kept']); await fence(old, tombstone(), ['kept']);
    expect(await policies()).toBe(`/api no:0 false\n/worker no:0 false\n/retry no:0 false\n/kept no:0 true\n/two-server-edge no:0 true\n`);
    expect(await readHost(old)).toMatchObject({ control: 'tombstone', owner: 'bs5j:moved', movedId: id });
    const bare = { ssh: old.ssh } as Config;
    await expect(fetchSnapshot(bare)).rejects.toMatchObject({ code: 'E_SERVER_MOVED' });
    expect((await fetchRevision(bare, snapshot.revision)).revision).toBe(snapshot.revision);
    await updateTombstone(old, tombstone({ open: true }));
    await expect(fetchSnapshot(bare)).rejects.toThrow('bs5j moved to');
    await expect(fence(old, tombstone({ id: crypto.randomUUID() }), [])).rejects.toThrow('serves something else');

    await hosts.restart(a);
    expect((await onA('docker ps -q | wc -l')).trim()).toBe('0');

    await onA('mount --bind /opt/2server/control /opt/2server/control; mount -o remount,bind,ro /opt/2server/control');
    await expect(unfence(old, 'bs5j', snapshot.revision)).rejects.toThrow();
    await onA('umount /opt/2server/control');
    await unfence(old, 'bs5j', snapshot.revision); await unfence(old, 'bs5j', snapshot.revision);
    // Only the edge runs again: the reboot had stopped it, and the units are started by the rollback.
    expect(await policies()).toBe(original.replaceAll(' true', ' false').replace(/(two-server-edge \S+) false/, '$1 true'));
    expect(await readHost(old)).toMatchObject({ control: 'live', owner: 'bs5j', revision: snapshot.revision });

    await onA('docker start api >/dev/null');
    const since = (await onA('date -u +%Y-%m-%dT%H:%M:%S.%3NZ')).trim();
    await onA(`printf 12345 > ${data}/late; printf 123 > ${volumeData}/late`);
    expect(await changedSince(old, units, since)).toEqual([{ unit: 'api', files: 2, bytes: 8 }]);
  }, 120_000);

  test('wipe checks every tree first, never crosses a mount, and a repeat after a crash finishes', async () => {
    await writeUnits(old, units);
    await writeJournal(old, journal({ originalRevision: snapshot.revision }));
    await onA('docker start two-server-edge kept >/dev/null');
    await fence(old, tombstone(), ['kept']);
    await onA(`docker volume create --label com.docker.compose.project=two-server-edge two-server-edge_caddy >/dev/null
docker volume create unrelated >/dev/null
mkdir -p /srv/foreign ${data}/mnt; echo theirs > /srv/foreign/file; mount --bind /srv/foreign ${data}/mnt
ln -s /etc /srv/sneaky
docker run -d --stop-timeout 1 --name later --restart unless-stopped -v /scratch ${image} sh -c 'echo mine > /scratch/file; sleep 600' >/dev/null`);
    // Kept data of what was removed earlier: a directory, a volume and a loose dump. Empty ones do not count.
    await onA(`mkdir -p /opt/2server/data/gone/sub /opt/2server/data/hollow/sub /opt/2server/extensions/old; echo rows > /opt/2server/data/gone/sub/table; echo dump > '/opt/2server/data/my dump.sql'
docker volume create --label io.2server.owner=bs5j --label io.2server.app=gone two-bs5j-gone-files >/dev/null; echo photo > /var/lib/docker/volumes/two-bs5j-gone-files/_data/a
docker volume create theirs >/dev/null; echo theirs > /var/lib/docker/volumes/theirs/_data/a`);
    const discard = ['container:api', 'container:retry', 'container:worker', 'path:/opt/2server/data/gone', 'path:/opt/2server/data/my dump.sql', 'volume:bound', 'volume:theirs', 'volume:two-bs5j-gone-files'];
    // Read keys move on their own: they are not data to name, and they stay here.
    await onA('mkdir -p /opt/2server/access/keys; echo public > /opt/2server/access/keys/ci.pub');
    const { left: extra, stays } = await uncopied(old, 'bs5j', trees, ['kept']);
    expect(stays.every(i => i.what === 'of container kept')).toBe(true);
    expect((await uncopied(old, 'bs5j', trees, ['api'])).stays.map(i => i.item)).toContain(`volume:${volume}`);
    expect(extra.map(i => i.item)).toEqual(expect.arrayContaining(discard));
    expect(extra.map(i => i.item).filter(i => !discard.includes(i))).toEqual([]);
    expect(extra.find(i => i.item.endsWith('gone-files'))).toEqual({ item: 'volume:two-bs5j-gone-files', bytes: 6, what: 'gone' });
    own.discard = discard;
    const left = () => onA(`ls ${data}/plain ${volumeData}/file /opt/2server/apps/api/app.env | wc -l; ls /opt/2server/control/revisions | wc -l`);
    const before = await left();
    for (const bad of ['/etc', '/opt/2server', '/srv/sneaky'])
      await expect(wipe(old, 'bs5j', { ...own, trees: [...unitTrees, { kind: 'path', name: bad }] })).rejects.toThrow(bad === '/srv/sneaky' ? 'symlink' : 'Refusing');
    await onA('mv /opt/2server/control/move-restart.json /tmp/restarts');
    await expect(wipe(old, 'bs5j', own)).rejects.toThrow('container list saved at the lock is missing');
    await onA('mv /tmp/restarts /opt/2server/control/move-restart.json');
    await expect(wipe(old, 'bs5j', { ...own, discard: discard.filter(i => !i.endsWith('/gone')) })).rejects.toMatchObject({ code: 'E_CONFIRM', message: expect.stringContaining('/opt/2server/data/gone') });
    await expect(wipe(old, 'bs5j', { ...own, discard: [...discard, 'volume:typo'] })).rejects.toMatchObject({ code: 'E_CONFIRM', message: expect.stringContaining('volume:typo') });
    expect(await left()).toBe(before);

    // Fails half way: the old revisions and the containers are already gone.
    await onA(`printf '#!/bin/sh\\n[ "$1 $2" != "volume rm" ] || exit 1\\nexec /usr/bin/docker "$@"\\n' > /usr/local/bin/docker; chmod +x /usr/local/bin/docker`);
    await expect(wipe(old, 'bs5j', own)).rejects.toThrow();
    await expect(fetchRevision({ ssh: old.ssh } as Config, snapshot.revision)).rejects.toThrow();
    await onA('rm /usr/local/bin/docker');
    // What was named before the crash needs no naming again.
    expect((await uncopied(old, 'bs5j', trees, ['kept'])).left).toEqual([]);
    own.discard = [];
    const errors = spyOn(console, 'error');
    try {
      await wipe(old, 'bs5j', own);
      expect(errors.mock.calls.flat().join('\n')).toContain('warning: Container later was not there when the VM was locked');
    } finally { errors.mockRestore(); }
    expect(await readUnits(old)).toEqual([]);
    await wipe(old, 'bs5j', { ...own, trees: [] });

    const files = await onA(`cd /opt/2server; find . ! -type d ! -path './security/*' | sed 's|revisions/[^/]*|revisions/R|' | sort`);
    // Left: control state, the owner, links no wipe names, and the file behind the mount.
    expect(files.trim().split('\n')).toEqual(['./access/keys/ci.pub', './control/current', './control/move.flock', './control/move.json', './control/mutex',
      './control/revisions/R/server.json', './control/revisions/R/snapshot.json', './data/app/mnt/file', './edge/current', './edge/current.next',
      './edge/owner', './edge/previous.next']);
    expect((await onA(`ls -A ${data} ${data}/mnt; cat /srv/foreign/file; mountpoint -q ${data}/mnt && echo mounted
ls /root/.docker/config.json /etc/wireguard/two0.* /sys/class/net/two0 2>/dev/null || echo no-keys
docker ps -a --format '{{.Names}} {{.State}}' | sort; docker exec later cat /scratch/file
docker volume ls -q | grep -cE '^[a-f0-9]{64}$'; docker volume ls -q | grep -vE '^[a-f0-9]{64}$' | sort`)).trim())
      .toBe(`${data}:\nmnt\n\n${data}/mnt:\nfile\ntheirs\nmounted\nno-keys\nkept exited\nlater running\nmine\n1\nforeign\nunrelated`);
    expect(await readHost(old)).toMatchObject({ control: 'tombstone', owner: 'bs5j:moved' });

    await expect(resetFinished(old, 'bs5j')).rejects.toThrow('no finished move');
    await writeJournal(old, journal({ originalRevision: snapshot.revision, closedAt: new Date().toISOString() }));
    await resetFinished(old, 'bs5j'); await resetFinished(old, 'bs5j');
    expect(await readHost(old)).toMatchObject({ control: 'none', owner: 'bs5j' });
  }, 90_000);
});
