// The master move on real hosts, through the real CLI. DOCKER_TESTS=1 runs it;
// MOVE_PAIR=debian|ubuntu picks one OS pair, unset runs both in turn.
import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DnsRecord } from './fixtures/host/move-cli';
import { afterAllWithin, beforeAllWithin } from './fixtures/host/hooks';
import { type HostOs, type TestHost, TestHosts } from './fixtures/host/hosts';
import {
  attachDisk, buildServer, cli, disk, disks, engines, envFile, host, keys, leftovers, local, manifest, operatorEnv, policies, psql, redis, removed, repositoryImage, rows, type Run, secrets, seed,
  server, trees, untouched, visit, type Visit, volumeData,
} from './fixtures/host/move-server';

const integration = process.env.DOCKER_TESTS === '1' && process.env.HOST_TESTS !== '0' ? describe : describe.skip;
const pairs: Record<string, [HostOs, HostOs]> = { debian: ['debian-12', 'debian-13'], ubuntu: ['ubuntu-22.04', 'ubuntu-24.04'] };
const chosen = process.env.MOVE_PAIR ? [process.env.MOVE_PAIR] : Object.keys(pairs);
if (chosen.some(name => !pairs[name])) throw new Error('MOVE_PAIR is debian or ubuntu');
const moveCli = resolve(import.meta.dir, 'fixtures/host/move-cli.ts');
const published = '0.2.39';
const edge = 'caddy';
const steps = ['prepare', 'copy', 'images', 'freeze', 'sync', 'start', 'dns', 'open', 'verify'];

for (const pair of chosen) integration(`server move ${pair}: ${pairs[pair]!.join(' → ')}`, () => {
  const values = secrets();
  let hosts: TestHosts, a: TestHost, b: TestHost, client: { container: string; address: string };
  let dir: string, env: Record<string, string | undefined>, dnsFile: string, dnsFail: string;
  let postgresImage: string, dnsBefore: DnsRecord[];
  let policiesBefore: string, rowsBefore: string, keysBefore: string, openedAt: string;
  const accepted: string[] = [];        // every write id the old VM answered 200, before any rollback
  const onA = (script: string) => hosts.exec(a, script), onB = (script: string) => hosts.exec(b, script);
  const onClient = (script: string) => hosts.exec(client, script);
  const run = (args: string[], extra: Record<string, string> = {}) => cli(moveCli, dir, { ...env, ...extra }, args);
  const move = (more: string[] = [], extra?: Record<string, string>) => run(['server', 'move', '--to', 'new.server.json', ...more, '--apply', '--json'], extra);
  const sshFlags = (h: TestHost) => ['--ssh', 'root@127.0.0.1', '--port', String(h.port)];
  const zone = async () => await Bun.file(dnsFile).json() as DnsRecord[];
  const dns = async () => (await zone()).find(r => r.name === host && r.type === 'A')!.content;
  // Only the record 2server owns may ever differ.
  const othersUntouched = async () => expect((await zone()).filter(r => r.id !== 'owned')).toEqual(dnsBefore.filter(r => r.id !== 'owned'));
  // A backup is WAL archived by this VM and read back from the shared repository.
  const backup = (h: TestHost) => hosts.exec(h, `systemctl start ${engines.postgres}-backup.service && cat /opt/2server/backups/postgres/postgres-last-success`);
  const journal = async () => JSON.parse(await onA('cat /opt/2server/control/move.json')) as
    { id: string; done: Record<string, string>; openedAt?: string; frozenAt?: string; closedAt?: string };
  // The holder of the read key `ci`, and what of `server access` is on a VM. Only a
  // VM that admits the key is asked: sshd would drop the connections after a refusal.
  const readKey = async (h: TestHost) => {
    const p = Bun.spawn(['ssh', '-i', join(dir, 'ci'), '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ControlPath=none', '-p', String(h.port), 'two-read@127.0.0.1'],
      { stdin: new Blob(['{"v":1,"op":"state"}\n']), stdout: 'pipe', stderr: 'pipe', timeout: 60_000 });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return out.startsWith('2srv-read/1 state {"ok":true') ? 'answers' : out.includes('"code":"moved"') ? 'moved' : out + err;
  };
  const access = (h: TestHost) => hosts.exec(h, `getent passwd two-read >/dev/null && echo user
ls -d /var/lib/2server-read /opt/2server/access /etc/sudoers.d/2server-access 2>/dev/null || true`);
  const running = async (h: TestHost) => (await hosts.exec(h, `docker ps --format '{{.Names}}' | sort`)).trim().split('\n').filter(Boolean);
  // One HTTPS request at a VM, as a visitor: status, then body.
  const request = async (h: TestHost, path = 'cgi-bin/read') => {
    const out = await onClient(`curl -sk --max-time 20 -w '\\n%{http_code}' --resolve "${host}:443:${h.address}" "https://${host}/${path}" || true`);
    const lines = out.trimEnd().split('\n');
    return { code: Number(lines.pop()), body: lines.join("\n").trimEnd() };
  };
  const part = async <T>(label: string, work: () => Promise<T>): Promise<T> => {
    const began = performance.now();
    try { return await work(); }
    finally { console.log(`[${pair}] ${label}: ${((performance.now() - began) / 1000).toFixed(1)}s`); }
  };
  // A run after a kill must not stay locked out; the lease ends with the dead CLI's SSH.
  const retried = async (args: string[], extra: Record<string, string> = {}) => {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const result = await run(args, extra);
      if (!/E_LOCKED/.test(result.err + result.out) || Date.now() > deadline) return result;
      await Bun.sleep(1000);
    }
  };
  const killed = (args: string[], point: string, check: () => Promise<void> = async () => {}) => part(`killed at ${point}`, async () => {
    const result = await retried(args, { MOVE_KILL: point });
    expect({ point, signal: result.signal, stderr: result.signal ? '' : result.err }).toEqual({ point, signal: 'SIGKILL', stderr: '' });
    await check();
  });
  const ok = (result: Run) => {
    expect({ code: result.code, signal: result.signal, stderr: result.code === 0 ? '' : result.err, error: result.json?.error })
      .toEqual({ code: 0, signal: null, stderr: '', error: undefined });
    return result;
  };

  beforeAllWithin(async () => {
    await part('hosts and old server', async () => {
      dir = await mkdtemp(join(tmpdir(), 'bs5j-runtime-'));
      hosts = await TestHosts.create();
      [a, b] = await Promise.all([hosts.start('old', pairs[pair]![0]), hosts.start('new', pairs[pair]![1])]);
      client = await hosts.neighbour('client', pairs[pair]![1], 7200);
      await onClient(`mkdir -p /srv/s3; openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=s3 -keyout /srv/key.pem -out /srv/cert.pem 2>/dev/null
cat > /srv/fake-s3.py <<'PY_S3'
${await Bun.file(resolve(import.meta.dir, 'fixtures/host/fake-s3.py')).text()}
PY_S3
setsid python3 /srv/fake-s3.py /srv/s3 /srv/cert.pem /srv/key.pem >/srv/s3.log 2>&1 < /dev/null &`);
      postgresImage = await repositoryImage(crypto.randomUUID().slice(0, 8), client.address);
      await Promise.all([hosts.exec(a, attachDisk), hosts.exec(b, attachDisk)]);
      await hosts.mirrorImage(postgresImage, [a, b]);
      await Promise.all([hosts.loadImage(a, 'caddy:2.10.2-alpine'), hosts.loadImage(b, 'caddy:2.10.2-alpine')]);
      [dnsFile, dnsFail] = [join(dir, 'dns.json'), join(dir, 'dns.fail')];
      dnsBefore = [{ id: 'owned', name: host, type: 'A', content: a.address, comment: `2server:${server}:api` },
        { id: 'text', name: host, type: 'TXT', content: a.address, comment: `2server:${server}:api` },
        { id: 'mail', name: 'example.test', type: 'MX', content: 'mail.example.test' },
        { id: 'other', name: 'legacy.example.test', type: 'A', content: '192.0.2.99' },
        { id: 'sibling', name: 'staging.example.test', type: 'A', content: a.address, comment: '2server:staging:web' }];
      await writeFile(dnsFile, JSON.stringify(dnsBefore));
      await mkdir(join(dir, 'home'));
      env = operatorEnv(join(dir, 'home'), { MOVE_DNS: dnsFile, MOVE_CLIENT: client.container, MOVE_DNS_FAIL: dnsFail });
      await writeFile(join(dir, 'new.server.json'), JSON.stringify({ ...hosts.config(b, server), disks }));
      await buildServer({ hosts, old: a, dir, values, run, postgresImage });
      await seed(onA);
    });
  }, 1_200_000);
  afterAllWithin(async () => {
    await hosts?.remove();
    if (postgresImage) await local(['docker', 'rmi', '-f', postgresImage]).catch(() => {});
    if (dir) await rm(dir, { recursive: true, force: true });
  }, 180_000);

  test('the server serves from the old VM', async () => {
    expect(await request(a, 'cgi-bin/write?first')).toEqual({ code: 200, body: 'wrote' });
    accepted.push('first');
    const read = await request(a);
    expect(read.code).toBe(200);
    expect(read.body).toContain(`token ${new Bun.CryptoHasher('sha256').update(values.API_TOKEN).digest('hex')}`);
    expect(await running(a)).toEqual([edge, engines.api, engines.postgres, engines.redis].sort());
    [policiesBefore, rowsBefore, keysBefore] = [await onA(policies), await onA(rows), await onA(keys)];
    expect(rowsBefore).toStartWith('20000 ');
    await local(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'ci')]);
    await local(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'kept')]);
    ok(await run(['server', 'access', 'add', 'ci', '--public-key', 'ci.pub', '--apply']));
    expect([await readKey(a), await access(b)]).toEqual(['answers', '']);
  }, 120_000);

  test('AC1 preview changes nothing and a foreign container on the new VM blocks the move', async () => {
    await part('preview and blocker', async () => {
      const before = [await onA(untouched), await onB(untouched)];
      const preview = ok(await run(['server', 'move', '--to', 'new.server.json', '--json']));
      expect(preview.json.data).toMatchObject({ state: 'preview', blockers: [], downtimeSeconds: null,
        from: { address: a.address, os: pairs[pair]![0] }, to: { address: b.address, os: pairs[pair]![1] },
        dns: [{ host, from: a.address, to: b.address }] });
      expect(preview.json.data.dnsKept).toEqual([{host: 'staging.example.test', reason: `no configured domain uses this host; it keeps pointing to ${a.address}`},
        {host: 'example.test', reason: 'other records, not touched: 1 TXT, 1 MX, 1 A'}]);
      expect(preview.json.data.units.map((u: any) => [u.name, u.start, u.bytes > 0])).toEqual(
        [['postgres', 'before-open', true], ['redis', 'before-open', true], ['api', 'after-open', true]]);
      expect([await onA(untouched), await onB(untouched)]).toEqual(before);
      expect(preview.json.warnings.join('\n')).toContain(`volume ${removed.volume} belongs to no configured App or template`);
      expect(preview.json.warnings.join('\n')).toContain('read-only keys move with the server (ci)');
      // The target file must bring the disk the database is on.
      await writeFile(join(dir, 'nodisk.json'), JSON.stringify(hosts.config(b, server)));
      const nodisk = await run(['server', 'move', '--to', 'nodisk.json', '--json']);
      expect([nodisk.code, nodisk.json?.error?.details?.blockers?.map((x: any) => x.subject)]).toEqual([3, expect.arrayContaining(['disk:data'])]);

      await onB('docker run -d --name foreign caddy:2.10.2-alpine sleep 600 >/dev/null');
      const blockedBefore = [await onA(untouched), await onB(untouched)];
      const blocked = await move();
      expect([blocked.code, blocked.json?.error?.code]).toEqual([3, 'E_MOVE_BLOCKED']);
      expect(blocked.json.error.details.blockers.map((x: any) => x.code)).toEqual(['target']);
      expect([await onA(untouched), await onB(untouched)]).toEqual(blockedBefore);
      await onB('docker rm -f foreign >/dev/null');
    });
  }, 300_000);

  test('AC2 --copy-only copies while the App serves writes and predicts the downtime', async () => {
    await part('copy only', async () => {
      const id = await onA(`docker inspect -f '{{.Id}} {{.State.StartedAt}}' ${engines.api}`);
      const stop = await visit(onClient, 'copy', { old: a.address, new: b.address });
      const copied = ok(await move(['--copy-only']));
      const visits = (await stop()).filter(v => v.side === 'old');
      expect(visits.length).toBeGreaterThan(2);
      expect(visits.filter(v => v.code !== 200)).toEqual([]);
      accepted.push(...visits.map(v => v.id));
      expect(copied.json.data.state).toBe('copied');
      expect(await access(b)).toBe('');
      expect(copied.json.data.expectedDowntimeSeconds).toBeGreaterThan(0);
      console.log(`[${pair}] expected downtime ${copied.json.data.expectedDowntimeSeconds}s, ${visits.length} requests during the copy`);
      expect(await onA(`docker inspect -f '{{.Id}} {{.State.StartedAt}}' ${engines.api}`)).toBe(id);
    });
  }, 900_000);

  test('AC4 a failing DNS switch loses nothing and rolls back', async () => {
    await part('DNS failure', async () => {
      // Same size, same mtime: only a checksum can tell.
      await onA(`cd ${volumeData}; cp -p trap /tmp/ref; printf X | dd of=trap bs=1 seek=2 conv=notrunc status=none; touch -r /tmp/ref trap`);
      await writeFile(dnsFail, a.address);
      const failed = await move();
      expect([failed.code, failed.json?.error?.code, failed.json?.error?.step]).toEqual([5, 'E_MOVE_INCOMPLETE', 'dns']);
      expect(failed.json.error.details).toMatchObject({ cause: 'E_DNS_VERIFY', opened: false, lossOnRollback: [], visitors: 'maintenance' });
      expect(await dns()).toBe(a.address);
      const status = ok(await run(['server', 'move', 'status', '--json']));
      expect(status.json.data).toMatchObject({ state: 'incomplete', step: 'dns', opened: false, visitors: 'maintenance', lossOnRollback: [] });
      expect((await request(a)).code).toBe(503);
    });
    // On one pair the old VM reboots while locked: the edge then has to be started again.
    if (pair === 'debian') await part('old VM reboot while locked', async () => {
      await hosts.restart(a);
      expect(await running(a)).toEqual([]);
      expect((await request(a)).code).toBe(0);
      const down = await run(['server', 'move', 'status']);
      expect(down.out).toContain('Visitors: no page');
      expect(ok(await run(['server', 'move', 'status', '--json'])).json.data.visitors).toBe('unreachable');
    });
    await part('rollback before open', async () => {
      for (const point of ['writeJournal:after', 'closeDoor:after', 'removeReadKeys:after', 'revertOriginSwitch:after', 'unfence:during', 'unfence:after',
        'runUnitScript:after', 'clearMaintenance:before', 'removeLink:after'])
        await killed(['server', 'move', 'rollback', '--apply'], `rollback:${point}`, async () => {
          // Half way back the move can only go back.
          expect((await move()).json?.error?.code).toBe('E_MOVE_INCOMPLETE');
        });
      const back = ok(await retried(['server', 'move', 'rollback', '--apply', '--json']));
      expect(back.json.data.state).toBe('rolled-back');
      await rm(dnsFail);
      await othersUntouched();
      const read = await request(a);
      expect(read.code).toBe(200);
      for (const id of accepted) expect(read.body.split('\n')).toContain(id);
      expect([await onA(rows), await onA(keys)]).toEqual([rowsBefore, keysBefore]);
      expect(await onA(policies)).toBe(policiesBefore);
      expect((await onB(`ls /opt/2server/control/current 2>/dev/null || echo none`)).trim()).toBe('none');
      expect([await readKey(a), await access(b)]).toEqual(['answers', '']);
      expect(await running(b)).toEqual([edge]);
      expect((await onB(`docker ps -a --format '{{.Names}}'`)).trim()).toBe(edge);
      expect(ok(await run(['server', 'move', 'status', '--json'])).json.data).toEqual({ state: 'none' });
    });
  }, 900_000);

  test('AC1 AC2 AC4 the move survives a kill inside every step and loses no write', async () => {
    const oldState = async () => (await onA(`ls /opt/2server/control/current >/dev/null; cat /opt/2server/edge/owner`)).trim();
    const stop = await visit(onClient, 'move', { old: a.address, new: b.address });
    // A run after a kill must not stay locked out; the lease ends with the dead CLI's SSH.
    const resume = async (extra: Record<string, string>) => {
      const deadline = Date.now() + 60_000;
      for (;;) {
        const result = await move([], extra);
        if (result.json?.error?.code !== 'E_LOCKED' || Date.now() > deadline) return result;
        console.log(`[${pair}] still locked after a kill: ${result.json.error.message}`);
        await Bun.sleep(1000);
      }
    };
    const kill = async (point: string, check: () => Promise<void> = async () => {}) => part(`killed at ${point}`, async () => {
      const result = await resume({ MOVE_KILL: point });
      expect({ signal: result.signal, stderr: result.signal ? '' : result.err, error: result.json?.error }).toEqual({ signal: 'SIGKILL', stderr: '', error: undefined });
      const step = point.split(':')[0]!, done = Object.keys((await journal()).done);
      // Every earlier step is recorded and the killed one is not, except warm steps repeated before the freeze.
      expect(steps.slice(0, steps.indexOf(step)).filter(s => !done.includes(s))).toEqual([]);
      if (steps.indexOf(step) >= steps.indexOf('freeze')) expect(done).not.toContain(step);
      await check();
    });

    await kill('prepare:setLinkPeers:after', async () => expect(await oldState()).toBe(server));
    await kill('copy:copyPass:after');
    await kill('images:missingImages:before');
    await kill('freeze:fence:after', async () => {
      expect(await running(a)).toEqual([edge]);
      // An edit that lands after the last warm pass, hidden the same way.
      await onA(`cd ${volumeData}; cp -p linked /tmp/ref; printf Q | dd of=linked bs=1 seek=1 conv=notrunc status=none; touch -r /tmp/ref linked`);
    });
    await kill('sync:copyPass:after');
    await kill('start:runUnitScript:before', async () => {
      const [from, to] = [await onA(manifest), await onB(manifest)];
      expect(to).toBe(from);
      // Two equal empty listings would prove nothing.
      for (const tree of trees) expect(Number(from.split(`${tree}\n`)[1]?.split('\n')[0])).toBeGreaterThan(1);
      for (const kind of ['system.posix_acl_access', "['hard', 'linked']", 'a b\\nc']) expect(from).toContain(kind);
      expect((await onB(`cat ${volumeData}/linked ${volumeData}/trap`)).trim()).toBe('lQnked\ntrXp-one');
    });
    await kill('dns:applyOriginSwitch:after', async () => {
      expect(await dns()).toBe(b.address);
      expect((await run(['server', 'move', 'status', '--json'])).json?.data).toMatchObject({ opened: false, lossOnRollback: [] });
      expect(await running(b)).not.toContain(engines.api);
      expect((await onB(psql('select pg_is_in_recovery()'))).trim()).toBe('t');
      await expect(onB(psql('create table early(i int)'))).rejects.toThrow('read-only');
    });
    await kill('open:storeSnapshot:before', async () => {
      expect((await onB(`ls /opt/2server/control/current 2>/dev/null || echo none`)).trim()).toBe('none');
      expect((await run(['server', 'move', 'status', '--json'])).json?.data).toMatchObject({ opened: false });
    });
    await kill('open:storeSnapshot:after', async () => {
      await onB('test -L /opt/2server/control/current');
      expect((await journal()).openedAt).toBeUndefined();
      expect((await run(['server', 'move', 'status', '--json'])).json?.data).toMatchObject({ opened: true });
      expect(await running(b)).not.toContain(engines.api);
      expect(await access(b)).toBe('');
    });
    await kill('open:installReadKeys:during');
    await kill('verify:saveConnection:after');

    await part('last run', async () => {
      const done = ok(await resume({}));
      expect(done.json.data).toMatchObject({ state: 'done', dns: [{ host, from: a.address, to: b.address }] });
      expect(done.json.data.downtimeSeconds).toBeGreaterThan(0);
      expect(done.json.data.expectedDowntimeSeconds).toBeGreaterThan(0);
      openedAt = done.json.data.openedAt;
      expect(done.json.data.readKeys).toEqual({ moved: ['ci'], failed: [] });
      expect([await readKey(a), await readKey(b)]).toEqual(['moved', 'answers']);
      expect(openedAt).toBeTruthy();
      console.log(`[${pair}] downtime ${done.json.data.downtimeSeconds}s with the kills, expected ${done.json.data.expectedDowntimeSeconds}s`);
    });
    const visits = await stop();
    const opened = Date.parse(openedAt) / 1000;
    const frozen = visits.find(v => v.side === 'old' && v.code !== 200)!;
    expect(frozen?.code).toBe(503);
    const served = (v: Visit) => v.code === 200;
    // Old answered every request until the freeze; then nobody did until the move opened.
    expect(visits.filter(v => v.side === 'old' && v.time < frozen.time && !served(v))).toEqual([]);
    expect(visits.filter(v => v.time >= frozen.time && v.time < opened && served(v))).toEqual([]);
    expect(visits.filter(v => v.side === 'old' && v.time >= frozen.time && served(v))).toEqual([]);
    expect(visits.filter(v => v.side === 'new' && v.time >= opened && served(v)).length).toBeGreaterThan(0);
    accepted.push(...visits.filter(served).map(v => v.id));
    // The page or the App, never something in between when one replaces the other.
    expect(visits.filter(v => v.code === 404)).toEqual([]);
    console.log(`[${pair}] ${visits.length} requests across the move, ${visits.filter(served).length} accepted writes, ${(visits.find(v => v.side === 'new' && served(v))!.time - frozen.time).toFixed(0)}s without an App`);
  }, 2_400_000);

  test('AC1 rows, keys, files and certificates are on the new VM and postgres accepts writes', async () => {
    await part('compare', async () => {
      expect([await onB(rows), await onB(keys)]).toEqual([rowsBefore, keysBefore]);
      expect((await onB(psql('select pg_is_in_recovery()'))).trim()).toBe('f');
      await onB(`${psql("insert into seed values (20001, 'after open')")} >/dev/null; ${redis('set after open')} >/dev/null`);
      const read = await request(b);
      expect(read.code).toBe(200);
      const lines = read.body.split('\n');
      expect(lines[0]).toBe(`token ${new Bun.CryptoHasher('sha256').update(values.API_TOKEN).digest('hex')}`);
      expect(lines[1]).toBe('seeded');
      expect(accepted.filter(id => !lines.includes(id))).toEqual([]);
      // Its first archived WAL and backup: the repository both VMs share still accepts this cluster.
      expect((await backup(b)).trim()).toMatch(/^\d{8}-\d{6}F/);
      expect((await onB(`findmnt -n -o TARGET --target ${disk}/postgres`)).trim()).toBe(disk);
      await othersUntouched();
      const certificates = `cd /opt/2server/edge && find releases -path '*/tls/*' -type f | sort | xargs sha256sum`;
      const there = await onB(certificates), here = (await onA(certificates)).trim().split('\n');
      expect(here.some(line => line.endsWith('key.pem'))).toBe(true);
      // The new VM has more releases by now: one for each time its page went on or off.
      expect(here.filter(line => !there.split('\n').includes(line))).toEqual([]);
      const active = `cd -P /opt/2server/edge/current && find tls -type f | sort | xargs sha256sum`;
      expect(await onB(active)).toContain('key.pem');
      expect(await onB(active)).toBe(await onA(active));
      expect((await onB('systemctl is-active two-bs5jmove-postgres-metrics.timer')).trim()).toBe('active');
      expect(await Bun.file(join(dir, '.2server/connection.yaml')).text()).toContain(String(b.port));
    });
  }, 300_000);

  test(`AC3 the old VM refuses this CLI and ${published}, also after a reboot`, async () => {
    await part(`fence and ${published}`, async () => {
      const oldDir = join(dir, 'published');
      await mkdir(oldDir);
      await local(['npm', 'pack', '--silent', `@2server/cli@${published}`], oldDir);
      await local(['tar', '-xzf', `2server-cli-${published}.tgz`], oldDir);
      await symlink(resolve(import.meta.dir, '../node_modules'), join(oldDir, 'package/node_modules'));
      const current = () => onA('readlink /opt/2server/control/current; cat /opt/2server/edge/owner; ls /opt/2server/control/revisions');
      const before = await current();
      const env1 = await envFile(dir, 'fence.env', { API_TOKEN: values.API_TOKEN });
      const deploy = ['deploy', '-f', 'api.yaml', '--apply'];
      const refused = async () => {
        const mine = await run([...deploy, ...sshFlags(a)]);
        expect([mine.code, mine.err]).toEqual([3, expect.stringContaining('E_SERVER_MOVED')]);
        expect(mine.err).toContain(`2srv connect --ssh root@127.0.0.1 --port ${b.port}`);
        for (const args of [deploy, ['server', 'env', '--env-file', env1, '--apply'], ['secret', 'set', '--app', 'api', '--env-file', env1, '--apply']]) {
          const result = await cli(join(oldDir, 'package/src/cli.ts'), dir, env, [...args, ...sshFlags(a)]);
          expect([args[0], result.code]).toEqual([args[0], 1]);
          expect(result.err).toContain('newer 2server CLI');
        }
        const publish = await cli(join(oldDir, 'package/src/cli.ts'), dir, env, ['server', 'publish', '-f', 'server.json', '--apply']);
        expect([publish.code, publish.out]).toEqual([1, '']);
        expect(publish.err).toContain('Cannot acquire VM control lock');
        expect(await current()).toBe(before);
      };
      await refused();
      await hosts.restart(a);
      expect(await running(a)).toEqual([]);
      expect((await onA('systemctl is-active two-bs5jmove-postgres-metrics.timer || true')).trim()).toBe('inactive');
      await refused();
    });
  }, 900_000);

  test('AC4 after open a rollback names the time and the loss and refuses without it', async () => {
    await part('rollback refusals', async () => {
      expect((await request(b, 'cgi-bin/write?only-new')).code).toBe(200);
      const refused = await run(['server', 'move', 'rollback', '--apply', '--json']);
      expect([refused.code, refused.json?.error?.code]).toEqual([3, 'E_MOVE_OPENED']);
      expect(refused.json.error.details.openedAt).toBe(openedAt);
      const loss = refused.json.error.details.lossOnRollback as { unit: string; files: number }[];
      expect(loss.find(u => u.unit === 'api')!.files).toBeGreaterThan(0);
      expect(loss.find(u => u.unit === 'postgres')!.files).toBeGreaterThan(0);
      const wrong = await run(['server', 'move', 'rollback', '--discard-since', '2020-01-01T00:00:00Z', '--apply', '--json']);
      expect([wrong.code, wrong.json?.error?.code]).toEqual([3, 'E_CONFIRM']);
      expect((await request(b)).code).toBe(200);
      expect(await dns()).toBe(b.address);
    });
  }, 300_000);

  if (pair === 'debian') test('finish wipes the old VM and the new one keeps serving', async () => {
    const needles = [...Object.values(values), (await Bun.file(join(dir, 'key.pem')).text()).split('\n')[1]!];
    // Which secrets are still on the old VM; all found before finish, so the search works.
    const holders = async () => (await onA(`for needle in ${needles.map(n => `'${n}'`).join(' ')}; do
if grep -rqF -e "$needle" /opt /etc /root /var/lib/docker/volumes /var/lib/docker/containers ${disk} /var/tmp /var/log /run/secrets /srv /home 2>/dev/null; then echo found; else echo gone; fi
done`)).trim().split('\n');
    await part('finish', async () => {
      expect(await holders()).toEqual(needles.map(() => 'found'));
      const listed = ok(await run(['server', 'move', 'finish', '--json'])).json.data;
      expect(listed.uncopied.map((i: any) => i.item)).toEqual([removed.item]);
      const refused = await run(['server', 'move', 'finish', '--apply', '--json']);
      expect([refused.code, refused.json?.error?.code, refused.json?.error?.details?.uncopied?.[0]?.item]).toEqual([3, 'E_CONFIRM', removed.item]);
      expect(await holders()).toEqual(needles.map(() => 'found'));
      expect((await onA(`cat /var/lib/docker/volumes/${removed.volume}/_data/invoice.txt`)).trim()).toBe('invoice');
      const finish = ['server', 'move', 'finish', '--discard', removed.item, '--apply'];
      await killed(finish, 'finish:wipe:before', async () => expect(await holders()).toEqual(needles.map(() => 'found')));
      await killed(finish, 'finish:wipe:during', async () => {
        // No way back once a wipe may have begun; the new VM is not touched by the attempt.
        const back = await retried(['server', 'move', 'rollback', '--discard-since', openedAt, '--apply', '--json']);
        expect(back.json?.error?.code).toBe('E_MOVE_INCOMPLETE');
        expect((await request(b)).code).toBe(200);
      });
      await killed(finish, 'finish:wipe:after');
      await killed(finish, 'finish:removeLink:after');
      await killed(finish, 'finish:writeJournal:before');
      const finished = ok(await retried(['server', 'move', 'finish', '--apply', '--json']));
      expect(finished.json.data.state).toBe('finished');
      expect(await holders()).toEqual(needles.map(() => 'gone'));
      expect((await onA(`docker ps -aq; docker volume ls -q; find /opt/2server/data /opt/2server/apps /opt/2server/extensions /opt/2server/edge/releases /etc/wireguard ${disk} -type f`)).trim()).toBe('');
      await onA(`mountpoint -q ${disk}`);
      expect((await onA('cat /opt/2server/edge/owner; ls /opt/2server/control/revisions | wc -l')).trim()).toBe(`${server}:moved\n1`);
      const old = await run(['deploy', '-f', 'api.yaml', '--apply', ...sshFlags(a)]);
      expect([old.code, old.err]).toEqual([3, expect.stringContaining('E_SERVER_MOVED')]);
      expect((await request(b, 'cgi-bin/write?after-finish')).code).toBe(200);
      expect([await readKey(a), await readKey(b)]).toEqual(['moved', 'answers']);
      expect((await onB(rows)).split(' ')[0]).toBe('20001');
      expect(ok(await run(['server', 'move', 'status', '--json'])).json.data).toEqual({ state: 'none' });
      expect([await onA(leftovers), await onB(leftovers)]).toEqual(['', '']);
      // The new VM is an ordinary server: no leftover lock or ownership gets in the way.
      for (const file of ['postgres.yaml', 'redis.yaml']) ok(await run(['deploy', '-f', file, '--apply']));
      expect((await onB(rows)).split(' ')[0]).toBe('20001');
    });
  }, 600_000);
  else test('AC4 rollback with the exact time returns to the old data and stops the new VM', async () => {
    await part('rollback after open', async () => {
      const args = ['server', 'move', 'rollback', '--discard-since', openedAt, '--apply'];
      // Revoked where the server is now: it must not work again on the old VM.
      ok(await run(['server', 'access', 'add', 'kept', '--public-key', 'kept.pub', '--apply']));
      ok(await run(['server', 'access', 'remove', 'ci', '--apply']));
      for (const point of ['writeJournal:after', 'withdrawControl:after', 'removeContainers:after', 'removeReadKeys:after', 'unfence:before', 'runUnitScript:before', 'writeJournal:before'])
        await killed(args, `rollback:${point}`, async () => {
          // Never both: the App answers on one VM at most.
          const codes = [(await request(a)).code, (await request(b)).code];
          expect(codes.filter(c => c === 200).length).toBeLessThan(2);
        });
      const back = ok(await retried([...args, '--json']));
      expect(back.json.data.state).toBe('rolled-back');
      expect(await dns()).toBe(a.address);
      expect(await running(b)).toEqual([edge]);
      expect((await onB(`ls /opt/2server/control/current 2>/dev/null || echo none`)).trim()).toBe('none');
      expect((await onB('systemctl is-active two-bs5jmove-postgres-metrics.timer || true')).trim()).toBe('inactive');
      expect(await access(b)).toBe('');
      // Asked on the VM: a refused login would make sshd drop the next connections.
      expect(await onA(`cat /var/lib/2server-read/.ssh/authorized_keys; ls /etc/sudoers.d/2server-access 2>/dev/null || true; ls /opt/2server/access/keys`)).toBe('');
      const read = await request(a);
      expect(read.code).toBe(200);
      const lines = read.body.split('\n');
      expect(lines).toContain('first');
      expect(lines).not.toContain('only-new');
      expect([await onA(rows), await onA(keys)]).toEqual([rowsBefore, keysBefore]);
      expect((await onA(redis('exists after'))).trim()).toBe('0');
      expect(await onA(policies)).toBe(policiesBefore);
      expect((await onA('systemctl is-active two-bs5jmove-postgres-metrics.timer')).trim()).toBe('active');
      expect((await request(a, 'cgi-bin/write?back')).code).toBe(200);
      await othersUntouched();
      // The old cluster still archives: the new one had moved to its own timeline.
      expect((await backup(a)).trim()).toMatch(/^\d{8}-\d{6}F/);
      expect(await Bun.file(join(dir, '.2server/connection.yaml')).text()).toContain(String(a.port));
      expect(ok(await run(['server', 'move', 'status', '--json'])).json.data).toEqual({ state: 'none' });
      expect([await onA(leftovers), await onB(leftovers)]).toEqual(['', '']);
      for (const file of ['postgres.yaml', 'redis.yaml']) ok(await run(['deploy', '-f', file, '--apply']));
      expect(await onA(rows)).toBe(rowsBefore);
    });
  }, 600_000);
});
