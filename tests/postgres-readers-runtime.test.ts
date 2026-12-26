// Postgres readers on real hosts, through the real CLI. DOCKER_TESTS=1 runs it.
import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAllWithin, beforeAllWithin } from './fixtures/host/hooks';
import { type TestHost, TestHosts } from './fixtures/host/hosts';
import { cli, envFile, local, operatorEnv, type Run } from './fixtures/host/move-server';

const integration = process.env.DOCKER_TESTS === '1' && process.env.HOST_TESTS !== '0' ? describe : describe.skip;
const twoServer = resolve(import.meta.dir, '../src/cli.ts');
const server = 'rdrs', writer = `two-${server}-db`, reader = `${writer}-reader`, image = 'postgres:18.6-bookworm';
const passwords = ['POSTGRES_PASSWORD', 'POSTGRES_ADMIN_PASSWORD', 'POSTGRES_MIGRATION_PASSWORD'];
const refs = (...keys: string[]) => Object.fromEntries(keys.map(key => [key, { provider: 'vm', key }]));
const doc = (kind: string, name: string, more: object) => ({ apiVersion: '2server.app/v1', kind, metadata: { name }, ...more });
const db = (...nodes: string[]) => doc('Extension', 'db', { template: 'postgres', expose: { cluster: 5432 }, secrets: refs(...passwords),
  spec: { image, passwordEnv: passwords[0], adminPasswordEnv: passwords[1], migrationPasswordEnv: passwords[2], memoryMb: 256, cpus: 1,
    ...(nodes.length ? { readers: nodes.map(node => ({ node, memoryMb: 256, cpus: 0.5 })), readerWalKeepMb: 64 } : {}) } });
// Healthy only once this node read a row through READ_URL from a server that takes no writes.
const viewer = doc('App', 'viewer', { spec: { kind: 'worker', port: 8080, image, memoryMb: 64, cpus: 0.3, stopTimeoutSeconds: 10, progressDeadlineSeconds: 90,
  command: ['sh', '-c', `trap 'exit 0' TERM
until [ "$(psql "$READ_URL" -Atc 'select pg_is_in_recovery() and count(*) > 0 from visits')" = t ]; do sleep 1; done; touch /tmp/ok
while :; do sleep 1 & wait $!; done`], healthCheck: { command: ['test', '-e', '/tmp/ok'], intervalSeconds: 10, timeoutSeconds: 5, startPeriodSeconds: 10 },
  placement: { master: 1, 'worker-1': 1 }, bindings: { READ_URL: { app: 'db', output: 'readUrl' } } } });

integration('Postgres readers on real hosts', () => {
  let hosts: TestHosts, master: TestHost, w1: TestHost, w2: TestHost, fresh: TestHost, serving: TestHost;
  let dir: string, env: Record<string, string | undefined>;
  const sh = (h: TestHost, script: string) => hosts.exec(h, script);
  const run = (args: string[]) => cli(twoServer, dir, env, args);
  const ok = async (args: string[]): Promise<Run> => {
    const result = await run(args);
    expect({ args, code: result.code, err: result.code === 0 ? '' : result.err.slice(-3000) + result.out.slice(-1500) }).toEqual({ args, code: 0, err: '' });
    return result;
  };
  const nodeFile = async (name: string, h: TestHost) => {
    const c = hosts.config(h, server);
    await writeFile(join(dir, `${name}.json`), JSON.stringify({ ssh: c.ssh, originIp: c.originIp }));
    return `${name}.json`;
  };
  const deploy = async (document: object, apply = true) => {
    await writeFile(join(dir, 'app.yaml'), JSON.stringify(document));
    return ok(['deploy', '-f', 'app.yaml', ...(apply ? ['--apply'] : [])]);
  };
  const psql = async (h: TestHost, container: string, query: string) =>
    (await sh(h, `docker exec ${container} psql -X -U two_admin -d app -v ON_ERROR_STOP=1 -Atc ${JSON.stringify(query)}`)).trim();
  const write = (query: string) => psql(serving, writer, query);
  const count = async (h: TestHost, container: string) => Number(await psql(h, container, 'select count(*) from visits'));
  const rows = async () => (await ok(['app', 'db', 'readers', '--json'])).json.data.readers as { node: string; state: string; lagSeconds: number | null; lagBytes: number; slot: string; walKeptBytes: number }[];
  const states = async () => Object.fromEntries((await rows()).map(r => [r.node, r.state]));
  const until = async (label: string, check: () => Promise<boolean>, seconds = 60) => {
    for (const end = Date.now() + seconds * 1000; !await check();) {
      if (Date.now() > end) throw new Error(`${label}: not after ${seconds}s`);
      await Bun.sleep(500);
    }
  };
  const caughtUp = (h: TestHost) => until('the reader has every row', async () => await count(h, reader) === await count(serving, writer));
  const slots = () => write("select coalesce(string_agg(slot_name, ',' order by slot_name), '') from pg_replication_slots");
  const part = async (label: string, work: () => Promise<void>) => {
    const began = performance.now();
    try { await work(); }
    finally { process.stderr.write(`[readers] ${label}: ${((performance.now() - began) / 1000).toFixed(1)}s\n`); }
  };

  beforeAllWithin(() => part('hosts, cluster, writer', async () => {
    dir = await mkdtemp(join(tmpdir(), 'rdrs-'));
    hosts = await TestHosts.create();
    [master, w1, w2, fresh] = await Promise.all(['master', 'worker-1', 'worker-2', 'new'].map(n => hosts.start(n, 'debian-13')));
    serving = master;
    await Promise.all([...[master, w1, w2, fresh].map(h => hosts.loadImage(h, image)), ...[master, fresh].map(h => hosts.loadImage(h, 'caddy:2.10.2-alpine'))]);
    await mkdir(join(dir, 'home'));
    env = operatorEnv(join(dir, 'home'), {});
    await writeFile(join(dir, 'server.json'), JSON.stringify(hosts.config(master, server)));
    await ok(['server', 'bootstrap', '-f', 'server.json', '--apply']);
    await ok(['node', 'add', 'worker-1', '--to', await nodeFile('worker-1', w1), '--apply']);
    await ok(['node', 'add', 'worker-2', '--to', await nodeFile('worker-2', w2), '--apply']);
    await ok(['secret', 'set', '--app', 'db', '--env-file', await envFile(dir, 'db.env',
      Object.fromEntries(passwords.map(key => [key, crypto.randomUUID().replaceAll('-', '')]))), '--apply']);
    await deploy(db());
    await write('create table visits(id bigserial, pad text); grant all on visits to app; grant usage, select on sequence visits_id_seq to app');
    await write("insert into visits(pad) select repeat('x', 200) from generate_series(1, 5000)");
  }), 1_200_000);
  afterAllWithin(async () => {
    await hosts?.remove();
    if (dir) await rm(dir, { recursive: true, force: true });
  }, 180_000);

  test('AC7b readers follow the writer, refuse writes and are reachable inside the tunnel only', () => part('add readers', async () => {
    expect(await sh(master, 'ls /opt/2server/extensions/db/replicator-password 2>/dev/null || true')).toBe('');
    const plan = await deploy(db('worker-1', 'worker-2'), false);
    expect(plan.out).toContain('db: add reader on worker-1 (256 MB). Copies ');
    expect(plan.out).toContain('The writer keeps at most 64 MB of WAL for each reader.');
    expect(await slots()).toBe('');
    await deploy(db('worker-1', 'worker-2'));
    await write("insert into visits(pad) values ('after')");
    await caughtUp(w1);
    await caughtUp(w2);
    expect(await states()).toEqual({ 'worker-1': 'streaming', 'worker-2': 'streaming' });
    expect((await ok(['app', 'db', 'readers'])).out).toMatch(/^NODE +STATE +LAG +WAL KEPT\nworker-1 +streaming +[\d.]+s, \d+ \w+ +\d+ MB\n/);
    expect(await slots()).toBe('two_reader_worker_1,two_reader_worker_2');
    expect(await sh(w1, `docker exec ${reader} psql -X -U two_admin -d app -c "insert into visits(pad) values ('no')" 2>&1 || true`)).toContain('read-only transaction');
    expect((await sh(w1, "ss -ltnH 'sport = :5432' | awk '{print $4}' | sort -u")).trim()).toBe('10.213.0.2:5432');
    // The password is in root-only files, not where `docker inspect` shows it.
    const secret = (await sh(master, 'cat /opt/2server/extensions/db/replicator-password')).trim();
    expect(secret).toMatch(/^[a-f0-9]{64}$/);
    expect((await sh(master, 'stat -c %a /opt/2server/extensions/db/replicator-password')).trim()).toBe('600');
    expect(await sh(w1, `docker inspect ${reader}`)).not.toContain(secret);
    await sh(master, `systemctl start ${writer}-metrics.service`);
    const metrics = await sh(master, 'cat /opt/2server/metrics/db.prom');
    expect(metrics).toMatch(/^two_postgres_reader_streaming\{app="db",node="worker-1"\}\t1$/m);
    expect(metrics).toMatch(/^two_postgres_reader_lag_seconds\{app="db",node="worker-2"\}\t[\d.]+$/m);
    expect(metrics).toMatch(/^two_postgres_up\{app="db"\} 1$/m);
  }), 600_000);

  test('AC7b an App reads through readUrl on the master and on a worker', () => part('readUrl', async () => {
    await deploy(viewer);
    expect((await ok(['node', 'status', '--json'])).json.data.nodes.map((n: any) => n.apps[0]?.running)).toEqual([1, 1, undefined]);
    // The App still needs a reader, so the file cannot drop them all.
    await writeFile(join(dir, 'app.yaml'), JSON.stringify(db()));
    const refused = await run(['deploy', '-f', 'app.yaml', '--apply']);
    expect([refused.code, refused.err]).toEqual([2, expect.stringContaining('viewer')]);
    // Its replica on the master reads from worker-1, so that one cannot go either.
    await writeFile(join(dir, 'app.yaml'), JSON.stringify(db('worker-2', 'worker-1')));
    expect((await ok(['plan', '-f', 'app.yaml'])).err).toContain('viewer on the master still connect to worker-1');
    await ok(['delete', 'app', 'viewer', '--apply']);
  }), 300_000);

  test('AC7b a dead reader cannot fill the disk or block a write; reseed repairs it', () => part('dead reader', async () => {
    await sh(w1, `docker update --restart=no ${reader} >/dev/null; docker kill ${reader} >/dev/null`);
    const lsn = await write('select pg_current_wal_lsn()');
    let peak = 0;
    for (let i = 0; i < 12; i++) {
      // WAL without table pages, which would make more of it whenever something reads them later.
      const end = await write("select max(pg_logical_emit_message(false, 'fill', repeat('x', 1000000))) from generate_series(1, 32)");
      await write("insert into visits(pad) values ('not blocked')");
      // This one is alive: only a reader that is gone may be lost here.
      await until('worker-2 follows', async () => await psql(w2, reader, `select pg_last_wal_replay_lsn() >= '${end}'`) === 't');
      await write('checkpoint');
      peak = Math.max(peak, Number(await write('select sum(size) / 1048576 from pg_ls_waldir()')));
    }
    const written = Number(await write(`select pg_wal_lsn_diff(pg_current_wal_lsn(), '${lsn}') / 1048576`));
    process.stderr.write(`[readers] wrote ${written.toFixed(0)} MB of WAL, pg_wal peaked at ${peak.toFixed(0)} MB\n`);
    expect(written).toBeGreaterThan(350);
    expect(peak).toBeLessThan(written * 0.75);
    expect((await rows())[0]).toMatchObject({ node: 'worker-1', state: 'lost', walKeptBytes: 0 });
    expect((await ok(['app', 'db', 'readers'])).out).toContain('needs a new copy; the writer is not affected');
    expect((await states())['worker-2']).toBe('streaming');
    expect((await ok(['app', 'db', 'reseed', '--node', 'worker-1'])).out).toContain('Nothing changed');
    expect((await states())['worker-1']).toBe('lost');
    const reseeded = await ok(['app', 'db', 'reseed', '--node', 'worker-1', '--apply']);
    expect(reseeded.out).toMatch(/worker-1: copied \d+ MB, streaming, lag [\d.]+s/);
    await caughtUp(w1);
    // More WAL than the limit since the last checkpoint: the new slot must not start with it.
    for (let i = 0; i < 5; i++) {
      const end = await write("select max(pg_logical_emit_message(false, 'fill', repeat('x', 1000000))) from generate_series(1, 32)");
      for (const h of [w1, w2]) await until('both follow', async () => await psql(h, reader, `select pg_last_wal_replay_lsn() >= '${end}'`) === 't');
    }
    await ok(['app', 'db', 'reseed', '--node', 'worker-1', '--apply']);
    await caughtUp(w1);
    // One that freezes while the writer is busy never reads the end of its connection.
    await sh(w1, `docker pause ${reader} >/dev/null`);
    try {
      for (let i = 0; i < 8; i++) await write("select max(pg_logical_emit_message(false, 'fill', repeat('x', 1000000))) from generate_series(1, 32)");
      const began = performance.now();
      await write('checkpoint');
      process.stderr.write(`[readers] checkpoint with a frozen reader: ${((performance.now() - began) / 1000).toFixed(1)}s\n`);
      expect(await write("select wal_status from pg_replication_slots where slot_name = 'two_reader_worker_1'")).toBe('lost');
      await write('checkpoint');
      // Files after the current one are recycled, not kept.
      expect(Number(await write('select count(*) * 16 from pg_ls_waldir() where name < pg_walfile_name(pg_current_wal_lsn())'))).toBeLessThan(100);
    } finally { await sh(w1, `docker unpause ${reader} >/dev/null`); }
    await ok(['app', 'db', 'reseed', '--node', 'worker-1', '--apply']);
    await caughtUp(w1);
  }), 600_000);

  test('a node with a reader is neither removed nor replaced', () => part('node refusals', async () => {
    for (const args of [['node', 'remove', 'worker-2'], ['node', 'remove', 'worker-2', '--lost'], ['node', 'replace', 'worker-2', '--to', await nodeFile('new', fresh)]]) {
      const refused = await run([...args, '--apply', '--json']);
      expect([refused.code, refused.json?.error?.code]).toEqual([3, 'E_NODE_IN_USE']);
    }
    expect((await states())['worker-2']).toBe('streaming');
  }), 120_000);

  test('AC7b a reader on a dead worker is dropped with its slot', () => part('dead worker', async () => {
    await local(['docker', 'stop', '-t', '5', w2.container]);
    try {
      // Up to wal_sender_timeout after it died.
      await until('worker-2 is unreachable', async () => (await states())['worker-2'] === 'unreachable', 100);
      await writeFile(join(dir, 'app.yaml'), JSON.stringify(db()));
      const dropped = await run(['deploy', '-f', 'app.yaml', '--apply', '--json']);
      expect([dropped.code, dropped.json?.error]).toEqual([0, undefined]);
      expect(await slots()).toBe('');
      expect(dropped.json.warnings.join('\n')).toContain('worker-2');
      expect(await write("select count(*) from pg_roles where rolname = 'two_replicator'")).toBe('0');
      expect((await sh(master, `grep -c two_replicator /opt/2server/data/db/18/docker/pg_hba.conf || true`)).trim()).toBe('0');
      expect((await sh(w1, `docker ps -aq --filter name=${reader}; ls -d /opt/2server/data/db-reader /opt/2server/extensions/db-reader 2>/dev/null || true`)).trim()).toBe('');
      const down = await (async () => { await writeFile(join(dir, 'app.yaml'), JSON.stringify(db('worker-1', 'worker-2'))); return run(['deploy', '-f', 'app.yaml', '--apply', '--json']); })();
      expect([down.code, down.json?.error?.code]).toEqual([4, 'E_NODE_UNREACHABLE']);
      expect(await slots()).toBe('');
    } finally { await hosts.restart(w2); }
    // What the dead worker kept belongs to this App, so a new reader there replaces it.
    await deploy(db('worker-1', 'worker-2'));
    await caughtUp(w2);
  }), 600_000);

  test('AC7b a server move keeps the readers', () => part('move', async () => {
    const moved = await run(['server', 'move', '--to', await nodeFile('new', fresh), '--apply', '--json']);
    expect([moved.code, moved.json?.error]).toEqual([0, undefined]);
    serving = fresh;
    await write("insert into visits(pad) values ('moved')");
    await Promise.all([caughtUp(w1), caughtUp(w2)]);
    expect(await states()).toEqual({ 'worker-1': 'streaming', 'worker-2': 'streaming' });
    await ok(['server', 'move', 'finish', '--apply', '--json']);
  }), 900_000);

  test('AC7b promotion rebuilds a lost writer from a reader', () => part('promote', async () => {
    const promote = ['app', 'db', 'promote-reader', '--node', 'worker-1'];
    const refused = await run([...promote, '--apply', '--json']);
    expect([refused.code, refused.json?.error?.code]).toEqual([3, 'E_CONFIRM']);
    await sh(w2, `docker stop ${reader} >/dev/null`);
    await write("insert into visits(pad) values ('only worker-1 has this')");
    const before = await count(serving, writer);
    await caughtUp(w1);
    await sh(serving, `docker stop ${writer} >/dev/null; rm -rf /opt/2server/data/db/18/docker/global /opt/2server/data/db/18/docker/pg_wal`);
    await sh(w2, `docker start ${reader} >/dev/null`);
    await until('worker-2 answers', async () => await psql(w2, reader, 'select 1').catch(() => '') === '1');
    const older = await run(['app', 'db', 'promote-reader', '--node', 'worker-2', '--apply', '--json']);
    expect([older.code, older.json?.error?.code, older.json?.error?.details]).toEqual([3, 'E_CONFIRM', { newerReaders: ['worker-1'] }]);
    const plan = await ok(promote);
    expect(plan.out).toMatch(/Last change on worker-1: \d{4}-\d\d-\d\dT[\d:]+Z\. Later writes, if any, are lost\.\nThe data is then copied to worker-2 again, over what is there\.\nThe failed data directory is kept as \/opt\/2server\/data\/db\.failed-\d{8}\.\nNothing changed/);
    expect((await sh(serving, 'ls -d /opt/2server/data/db.failed-* 2>/dev/null || true')).trim()).toBe('');
    await ok([...promote, '--apply']);
    expect(await count(serving, writer)).toBe(before);
    expect(await write("insert into visits(pad) values ('promoted') returning 'ok'")).toContain('ok');
    expect(await write('select not pg_is_in_recovery()')).toBe('t');
    await Promise.all([caughtUp(w1), caughtUp(w2)]);
    expect(await states()).toEqual({ 'worker-1': 'streaming', 'worker-2': 'streaming' });
    expect((await sh(serving, 'ls -d /opt/2server/data/db.failed-*/18/docker')).trim()).not.toBe('');
    // The next deploy starts from the promoted data as from any other.
    await deploy(db('worker-1'));
    expect(await slots()).toBe('two_reader_worker_1');
    expect(await count(serving, writer)).toBe(before + 1);
    expect((await sh(w2, `docker ps -aq --filter name=${reader}`)).trim()).toBe('');
  }), 900_000);

  test('AC7b a writer that starts empty never replaces the last copies, and the newer one stays until reseed', () => part('empty writer', async () => {
    await deploy(db('worker-1', 'worker-2'));
    await Promise.all([caughtUp(w1), caughtUp(w2)]);
    const before = await count(serving, writer), copyOf = (h: TestHost) => sh(h, 'stat -c %i /opt/2server/data/db-reader/18');
    // worker-2 gets a row more, and then does not run.
    await sh(w1, `docker stop ${reader} >/dev/null`);
    await write("insert into visits(pad) values ('only worker-2 has this')");
    await caughtUp(w2);
    const newer = await copyOf(w2);
    // Only the data is gone: a deploy would start an empty writer, so it is refused.
    await sh(serving, `docker rm -f ${writer} >/dev/null; rm -rf /opt/2server/data/db`);
    await sh(w2, `docker stop ${reader} >/dev/null`);
    await sh(w1, `docker start ${reader} >/dev/null`);
    await writeFile(join(dir, 'app.yaml'), JSON.stringify(db('worker-2', 'worker-1')));
    for (const args of [['plan', '-f', 'app.yaml', '--json'], ['deploy', '-f', 'app.yaml', '--apply', '--json']]) {
      const refused = await run(args);
      expect([refused.code, refused.json?.error?.code, refused.json?.error?.details]).toEqual([3, 'E_CONFIRM', { readers: ['worker-1', 'worker-2'] }]);
    }
    expect((await sh(serving, 'ls -d /opt/2server/data/db 2>/dev/null || true')).trim()).toBe('');
    // As on a new VM: no release either, and another replication password.
    await sh(serving, 'rm -rf /opt/2server/extensions/db');
    const empty = await run(['deploy', '-f', 'app.yaml', '--apply', '--json']);
    expect([empty.code, empty.json?.error?.code, empty.json?.error?.message]).toEqual([5, 'E_PARTIAL', expect.stringContaining('this may be the last copy')]);
    const again = await run(['app', 'db', 'reseed', '--node', 'worker-1', '--apply']);
    expect([again.code, again.err]).toEqual([3, expect.stringContaining('promote-reader --node worker-1')]);
    expect(await count(w1, reader)).toBe(before);
    await sh(serving, `docker stop ${writer} >/dev/null`);
    const promoted = await run(['app', 'db', 'promote-reader', '--node', 'worker-1', '--apply', '--json']);
    expect([promoted.code, promoted.json?.error?.code, promoted.json?.error?.message]).toEqual([5, 'E_PARTIAL', expect.stringContaining('the reader on worker-2 was left as it is')]);
    expect(await count(serving, writer)).toBe(before);
    // It has a row that the writer lacks: visible, and no deploy copies over it.
    await sh(w2, `docker start ${reader} >/dev/null`);
    await until('worker-2 answers', async () => await psql(w2, reader, 'select 1').catch(() => '') === '1');
    expect(await states()).toEqual({ 'worker-1': 'streaming', 'worker-2': 'diverged' });
    expect((await ok(['app', 'db', 'reseed', '--node', 'worker-2'])).out).toContain('has changes that the writer does not have. They are deleted.');
    // The plan says so, and the deploy does not even restart it: it may not start again.
    const started = () => sh(w2, `docker inspect -f '{{.State.StartedAt}} {{.Id}}' ${reader}`), running = await started();
    const left = 'worker-2: the reader has data the writer does not have; a deploy leaves it running as it is';
    expect((await ok(['plan', '-f', 'app.yaml'])).out).toContain(left);
    const kept = await run(['deploy', '-f', 'app.yaml', '--apply', '--json']);
    expect([kept.code, kept.json?.warnings?.join()]).toEqual([0, expect.stringContaining(left)]);
    expect(await started()).toBe(running);
    expect(await copyOf(w2)).toBe(newer);
    // So promote-reader can still use what it holds.
    await sh(serving, `docker stop ${writer} >/dev/null`);
    await sh(w1, `docker stop ${reader} >/dev/null`);
    expect((await ok(['app', 'db', 'promote-reader', '--node', 'worker-2'])).out).toContain('Rebuild the writer on master from worker-2.');
    await sh(serving, `docker start ${writer} >/dev/null`);
    await sh(w1, `docker start ${reader} >/dev/null`);
    await until('the writer answers', async () => await psql(serving, writer, 'select 1').catch(() => '') === '1');
    await ok(['app', 'db', 'reseed', '--node', 'worker-2', '--apply']);
    await write("insert into visits(pad) values ('back')");
    await Promise.all([caughtUp(w1), caughtUp(w2)]);
    expect(await states()).toEqual({ 'worker-1': 'streaming', 'worker-2': 'streaming' });
  }), 900_000);
});
