// Rebuilding a writer with pgBackRest from a reader that is behind, on real
// hosts through the real CLI. DOCKER_TESTS=1 runs it.
import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAllWithin, beforeAllWithin } from './fixtures/host/hooks';
import { type TestHost, TestHosts } from './fixtures/host/hosts';
import { cli, envFile, local, operatorEnv } from './fixtures/host/move-server';

const integration = process.env.DOCKER_TESTS === '1' && process.env.HOST_TESTS !== '0' ? describe : describe.skip;
const server = 'rdrb', writer = `two-${server}-db`, reader = `${writer}-reader`, ssh = resolve(import.meta.dir, '../src/cli.ts');
const base = 'postgres:18.6-bookworm', testImage = 'postgres:18-pgrd-s3-bookworm', rclone = 'rclone/rclone:1.71.0', gateway = 'versity/versitygw:latest';
const secret = () => crypto.randomUUID().replaceAll('-', '');

integration('promotion with a pgBackRest repository', () => {
  const values = { POSTGRES_PASSWORD: secret(), POSTGRES_ADMIN_PASSWORD: secret(), POSTGRES_MIGRATION_PASSWORD: secret(),
    BACKUP_ACCESS_KEY_ID: `id${secret().slice(0, 10)}`, BACKUP_SECRET_ACCESS_KEY: secret() };
  let hosts: TestHosts, master: TestHost, worker: TestHost, dir: string, env: Record<string, string | undefined>;
  const run = (args: string[]) => cli(ssh, dir, env, args);
  const ok = async (args: string[]) => {
    const result = await run(args);
    expect({ args, code: result.code, err: result.code === 0 ? '' : result.err.slice(-4000) }).toEqual({ args, code: 0, err: '' });
    return result;
  };
  const sql = async (h: TestHost, container: string, query: string) =>
    (await hosts.exec(h, `docker exec ${container} psql -X -U two_admin -d app -v ON_ERROR_STOP=1 -Atc "${query}"`)).trim();
  const backups = async () => JSON.parse(await hosts.exec(master, `docker exec --user postgres ${writer} pgbackrest --stanza=main --output=json info`))[0].backup as { type: string; label: string }[];
  const until = async (check: () => Promise<boolean>) => { for (let i = 0; !await check(); i++) { if (i > 90) throw new Error('not after 45s'); await Bun.sleep(500); } };

  beforeAllWithin(async () => {
    dir = await mkdtemp(join(tmpdir(), 'rdrb-'));
    hosts = await TestHosts.create();
    [master, worker] = await Promise.all([hosts.start('master', 'debian-13'), hosts.start('worker-1', 'debian-13')]);
    const build = Bun.spawn(['docker', 'build', '-q', '--label', 'two.exp=bs-3yrlmbdz', '-t', testImage, '-'],
      { stdin: new Blob([`FROM ${base}\nENV PGBACKREST_REPO1_STORAGE_VERIFY_TLS=n\n`]), stdout: 'ignore', stderr: 'inherit' });
    expect(await build.exited).toBe(0);
    await hosts.mirrorImage(testImage, [master, worker]);
    await hosts.loadImage(master, base);
    await hosts.loadImage(master, rclone);
    await hosts.loadImage(worker, gateway);
    await hosts.exec(master, `printf 'FROM ${rclone}\\nENV RCLONE_NO_CHECK_CERTIFICATE=true\\n' | docker build -q -t ${rclone} - >/dev/null`);
    await hosts.exec(worker, `mkdir -p /root/certs && openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=s3 -addext 'subjectAltName=IP:${worker.address}' -keyout /root/certs/private.key -out /root/certs/public.crt 2>/dev/null
docker run -d --name s3 -p 9000:9000 -v /root/certs:/certs:ro -v s3data:/data --entrypoint sh ${gateway} -c 'mkdir -p /data/backups && exec $(command -v versitygw || echo /app/versitygw) --port :9000 --access ${values.BACKUP_ACCESS_KEY_ID} --secret ${values.BACKUP_SECRET_ACCESS_KEY} --region us-east-1 --cert /certs/public.crt --key /certs/private.key posix /data' >/dev/null
sleep 2; test "$(docker inspect -f '{{.State.Running}}' s3)" = true`);
    await mkdir(join(dir, 'home'));
    env = operatorEnv(join(dir, 'home'), {});
    await writeFile(join(dir, 'server.json'), JSON.stringify(hosts.config(master, server)));
    await ok(['server', 'bootstrap', '-f', 'server.json', '--apply']);
    await writeFile(join(dir, 'worker.json'), JSON.stringify(hosts.config(worker, server)));
    await ok(['node', 'add', 'worker-1', '--to', 'worker.json', '--apply']);
    await ok(['secret', 'set', '--app', 'db', '--env-file', await envFile(dir, 'db.env', values), '--apply']);
    await writeFile(join(dir, 'db.yaml'), JSON.stringify({
      apiVersion: '2server.app/v1', kind: 'Extension', metadata: { name: 'db' }, template: 'postgres', expose: { cluster: 5432 },
      spec: { image: testImage, memoryMb: 384, passwordEnv: 'POSTGRES_PASSWORD', readers: [{ node: 'worker-1', memoryMb: 256 }], readerWalKeepMb: 256,
        backup: { engine: 'pgbackrest', destination: 's3://backups/prod/db', endpoint: `https://${worker.address}:9000`, region: 'us-east-1',
          accessKeyEnv: 'BACKUP_ACCESS_KEY_ID', secretKeyEnv: 'BACKUP_SECRET_ACCESS_KEY' } },
      secrets: Object.fromEntries(Object.keys(values).map(key => [key, { provider: 'vm', key }])) }));
    await ok(['deploy', '-f', 'db.yaml', '--apply']);
  }, 1_200_000);
  afterAllWithin(async () => {
    await hosts?.remove();
    await local(['docker', 'rmi', testImage]).catch(() => {});
    if (dir) await rm(dir, { recursive: true, force: true });
  }, 180_000);

  test('AC7b promotion also recovers archived changes the reader missed, and takes a full backup', async () => {
    // The worker holds nothing of the backup: not its keys, not its configuration.
    expect(await hosts.exec(worker, 'cat /opt/2server/extensions/db-reader/current/*')).not.toContain(values.BACKUP_SECRET_ACCESS_KEY);
    await sql(master, writer, 'create table sample(value text)');
    await sql(master, writer, "insert into sample values ('replicated')");
    await until(async () => await sql(worker, reader, "select count(*) from pg_class where relname = 'sample'") === '1');
    await hosts.exec(worker, `docker stop ${reader} >/dev/null`);
    await sql(master, writer, "insert into sample values ('archived only')");
    const file = await sql(master, writer, 'select pg_walfile_name(pg_switch_wal())');
    await until(async () => await sql(master, writer, 'select last_archived_wal from pg_stat_archiver') >= file);
    const full = (await backups()).filter(b => b.type === 'full').length;
    await hosts.exec(master, `docker stop ${writer} >/dev/null`);
    await hosts.exec(worker, `docker start ${reader} >/dev/null`);
    await until(async () => (await sql(worker, reader, 'select 1').catch(() => '')) === '1');
    expect(await sql(worker, reader, 'select count(*) from sample')).toBe('1');

    const promoted = await ok(['app', 'db', 'promote-reader', '--node', 'worker-1', '--apply']);
    expect(promoted.err).toContain('backup: full backup taken');
    expect(promoted.err).not.toContain(values.BACKUP_SECRET_ACCESS_KEY);
    expect(await sql(master, writer, 'select count(*) from sample')).toBe('2');
    expect((await backups()).filter(b => b.type === 'full')).toHaveLength(full + 1);
    await until(async () => await sql(worker, reader, 'select count(*) from sample') === '2');
    // Archiving goes on on the new timeline, and a restore of it works.
    await ok(['app', 'db', 'check-backup', '--apply']);
  }, 900_000);
});
