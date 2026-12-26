// Backup, restore and a server move with an S3-compatible service, through the
// real CLI on fake VMs (systemd, SSH, Docker). DOCKER_TESTS=1 runs it.
import { describe,expect,test } from 'bun:test';
import { mkdtemp,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { afterAllWithin, beforeAllWithin } from './fixtures/host/hooks';
import { type TestHost,TestHosts } from './fixtures/host/hosts';
import { cli,envFile,local,operatorEnv,type Run } from './fixtures/host/move-server';

const integration = process.env.DOCKER_TESTS === '1' && process.env.HOST_TESTS !== '0' ? describe : describe.skip;
const server = 's3backup', postgres = `two-${server}-postgres`, root = '/opt/2server/extensions/postgres/current';
const base = 'postgres:18.6-bookworm', testImage = 'postgres:18-i0tyqzzz-s3-bookworm', rclone = 'rclone/rclone:1.71.0', gateway = 'versity/versitygw:latest';
const secret = () => crypto.randomUUID().replaceAll('-', '');

integration('PostgreSQL backups on an S3-compatible service', () => {
  const values = { POSTGRES_PASSWORD: secret(), POSTGRES_ADMIN_PASSWORD: secret(), POSTGRES_MIGRATION_PASSWORD: secret(),
    BACKUP_ACCESS_KEY_ID: `id${secret().slice(0, 10)}`, BACKUP_SECRET_ACCESS_KEY: secret() };
  let hosts: TestHosts, vm: TestHost, next: TestHost, store: TestHost, dir: string, env: Record<string, string | undefined>, dumpId: string;
  const onVm = (script: string) => hosts.exec(vm, script);
  const run = (args: string[]) => cli(resolve(import.meta.dir, '../src/cli.ts'), dir, env, args);
  const ok = async (args: string[]) => {
    const result = await run(args);
    expect({ args, code: result.code, stderr: result.code === 0 ? '' : result.err.slice(-4000) }).toEqual({ args, code: 0, stderr: '' });
    return result;
  };
  const shows = (result: Run) => result.out + result.err;
  const noKeys = (result: Run) => {
    expect(shows(result)).not.toContain(values.BACKUP_SECRET_ACCESS_KEY);
    expect(shows(result)).not.toContain(values.BACKUP_ACCESS_KEY_ID);
  };
  const sql = async (query: string, container = postgres, database = 'app') =>
    (await onVm(`docker exec ${container} psql -X -U two_admin -d ${database} -v ON_ERROR_STOP=1 -Atc "${query}"`)).trim();
  const setSecrets = async (more: Partial<typeof values> = {}) =>
    ok(['secret', 'set', '--app', 'postgres', '--env-file', await envFile(dir, 'postgres.env', { ...values, ...more }), '--apply']);
  const deployment = async (engine: 'pgbackrest' | 'dump') => writeFile(join(dir, 'postgres.yaml'), JSON.stringify({
    apiVersion: '2server.app/v1', kind: 'Extension', metadata: { name: 'postgres' }, template: 'postgres',
    spec: { image: testImage, dataPath: '/opt/2server/data/postgres', memoryMb: 384, passwordEnv: 'POSTGRES_PASSWORD',
      adminPasswordEnv: 'POSTGRES_ADMIN_PASSWORD', migrationPasswordEnv: 'POSTGRES_MIGRATION_PASSWORD',
      backup: { engine, destination: `s3://backups/prod/${engine}`, endpoint: `https://${store.address}:9000`, region: 'us-east-1',
        accessKeyEnv: 'BACKUP_ACCESS_KEY_ID', secretKeyEnv: 'BACKUP_SECRET_ACCESS_KEY' } },
    secrets: Object.fromEntries(Object.keys(values).map(key => [key, { provider: 'vm', key }])),
  }));
  const storage = (key: string) => hosts.exec(store, `docker rm -f s3 >/dev/null 2>&1 || true
docker run -d --name s3 -p 9000:9000 -v /root/certs:/certs:ro -v s3data:/data --entrypoint sh ${gateway} -c 'mkdir -p /data/backups && exec $(command -v versitygw || echo /app/versitygw) --port :9000 --access ${values.BACKUP_ACCESS_KEY_ID} --secret ${key} --region us-east-1 --cert /certs/public.crt --key /certs/private.key posix /data' >/dev/null
sleep 2; test "$(docker inspect -f '{{.State.Running}}' s3)" = true`);

  beforeAllWithin(async () => {
    dir = await mkdtemp(join(tmpdir(), 'two-s3-runtime-'));
    hosts = await TestHosts.create();
    [vm, next, store] = await Promise.all([hosts.start('old', 'debian-12'), hosts.start('new', 'debian-13'), hosts.start('store', 'debian-12')]);
    // The service has a self-signed certificate; only these test images skip the check.
    // Deploy resolves the postgres tag in a registry, so it goes through a mirror.
    const build = Bun.spawn(['docker', 'build', '-q', '--label', 'two.exp=bs-i0tyqzzz', '-t', testImage, '-'],
      { stdin: new Blob([`FROM ${base}\nENV PGBACKREST_REPO1_STORAGE_VERIFY_TLS=n\n`]), stdout: 'ignore', stderr: 'inherit' });
    expect(await build.exited).toBe(0);
    await hosts.mirrorImage(testImage, [vm, next]);
    await hosts.loadImage(vm, base);
    await hosts.loadImage(store, gateway);
    for (const h of [vm, next]) {
      await hosts.loadImage(h, rclone);
      await hosts.exec(h, `printf 'FROM ${rclone}\\nENV RCLONE_NO_CHECK_CERTIFICATE=true\\n' | docker build -q -t ${rclone} - >/dev/null`);
    }
    await hosts.exec(store, `mkdir -p /root/certs && openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=s3 -addext 'subjectAltName=IP:${store.address}' -keyout /root/certs/private.key -out /root/certs/public.crt 2>/dev/null`);
    await storage(values.BACKUP_SECRET_ACCESS_KEY);
    env = operatorEnv(dir, {});
    await writeFile(join(dir, 'server.json'), JSON.stringify(hosts.config(vm, server)));
    await ok(['server', 'bootstrap', '-f', 'server.json', '--apply']);
    await setSecrets();
  }, 600_000);
  afterAllWithin(async () => {
    await hosts?.remove();
    await local(['docker', 'rmi', testImage]).catch(() => {});
    if (dir) await rm(dir, { recursive: true, force: true });
  }, 120_000);

  test('pgBackRest: the deploy checks the storage, backs up and drills; a recovery has the rows', async () => {
    await deployment('pgbackrest');
    const deployed = await ok(['deploy', '-f', 'postgres.yaml', '--apply']);
    expect(deployed.err).toContain(`Backup repository s3://backups/prod/pgbackrest at ${store.address}:9000: write and read checked.`);
    noKeys(deployed);
    expect((await onVm(`stat -c '%u %a' ${root}/pgbackrest.conf ${root}/storage.env`)).trim()).toBe('999 400\n0 600');
    expect(await onVm(`cat /opt/2server/backups/postgres/postgres-last-restore-check-epoch`)).toMatch(/^\d+/);

    await sql('CREATE TABLE sample(value text)');
    await sql("INSERT INTO sample VALUES ('kept')");
    noKeys(await ok(['app', 'postgres', 'backup', '--apply']));
    expect(shows(await ok(['app', 'postgres', 'backups']))).toContain('"status":');
    await storage(secret());
    const revoked = await run(['app', 'postgres', 'backups']);
    expect(revoked.code).toBe(1);
    expect(revoked.err).toContain('E_BACKUP: the storage refused the key: 403 SignatureDoesNotMatch');
    noKeys(revoked);
    await storage(values.BACKUP_SECRET_ACCESS_KEY);
    await ok(['app', 'postgres', 'restore', '--recovery', 'verify', '--apply']);
    const recovery = (await onVm(`docker ps --filter label=io.2server.recovery=true --format '{{.Names}}'`)).trim();
    expect(await sql('SELECT value FROM sample', recovery)).toBe('kept');
    await ok(['app', 'postgres', 'remove-recovery', '--recovery', 'verify', '--apply']);
  }, 600_000);

  test('dump: a logical backup restores into a new database', async () => {
    await deployment('dump');
    await ok(['deploy', '-f', 'postgres.yaml', '--apply']);
    const backup = await ok(['app', 'postgres', 'backup', '--apply']);
    noKeys(backup);
    const id = /s3:\/\/backups\/prod\/dump\/(\S+)\.dump/.exec(backup.out)?.[1];
    expect(id).toBeDefined();
    dumpId = id!;
    const listed = await ok(['app', 'postgres', 'backups']);
    expect(listed.out.split('\n')[0]).toStartWith(`${id}  `);
    noKeys(listed);
    await sql('DELETE FROM sample');
    await ok(['app', 'postgres', 'restore', '--id', id!, '--database', 'restored', '--apply']);
    expect(await sql('SELECT value FROM sample', postgres, 'restored')).toBe('kept');
  }, 600_000);

  test('a wrong key is named, and a deploy with it changes nothing', async () => {
    const container = () => onVm(`docker inspect -f '{{.Id}}' ${postgres}; readlink ${root}`);
    const before = await container();
    for (const [wrong, code, name] of [
      [{ BACKUP_SECRET_ACCESS_KEY: secret() }, '403 SignatureDoesNotMatch', 'BACKUP_SECRET_ACCESS_KEY'],
      [{ BACKUP_ACCESS_KEY_ID: `id${secret().slice(0, 10)}` }, '403 InvalidAccessKeyId', 'BACKUP_ACCESS_KEY_ID'],
    ] as const) {
      await setSecrets(wrong);
      const refused = await run(['deploy', '-f', 'postgres.yaml', '--apply']);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain(`E_BACKUP: the storage refused the key: ${code}`);
      expect(refused.err).toContain(`Check ${name}: 2srv secret set --app postgres --env-file PRIVATE_FILE --apply`);
      noKeys(refused);
      expect(await container()).toBe(before);
    }
    await setSecrets();
    // The storage stops accepting the deployed key, as when it is revoked.
    await storage(secret());
    for (const args of [['backup', '--apply'], ['restore', '--id', dumpId, '--database', 'again', '--apply']]) {
      const refused = await run(['app', 'postgres', ...args]);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain('E_BACKUP: the storage refused the key: 403 SignatureDoesNotMatch');
      noKeys(refused);
    }
  }, 600_000);

  test('a server move keeps the repository: the new VM reads it, backs up and drills', async () => {
    await storage(values.BACKUP_SECRET_ACCESS_KEY);
    await deployment('pgbackrest');
    await ok(['deploy', '-f', 'postgres.yaml', '--apply']);
    await sql("INSERT INTO sample VALUES ('before the move')");
    await ok(['app', 'postgres', 'backup', '--apply']);
    const label = 'cat /opt/2server/backups/postgres/postgres-last-success', before = await onVm(label);
    const rows = await sql('SELECT string_agg(value, chr(44) ORDER BY value) FROM sample');
    await writeFile(join(dir, 'new.json'), JSON.stringify(hosts.config(next, server)));

    // The storage is out of the new VM's reach: refused, and the old VM keeps serving.
    const block = (flag: string) => hosts.exec(next, `iptables ${flag} OUTPUT -d ${store.address} -j REJECT`);
    await block('-I');
    const blocked = await run(['server', 'move', '--to', 'new.json', '--apply']);
    await block('-D');
    expect(blocked.code).not.toBe(0);
    expect(shows(blocked)).toContain(`https://${store.address}:9000`);
    noKeys(blocked);
    expect(await sql('SELECT count(*) FROM sample')).toBe(String(rows.split(',').length));

    noKeys(await ok(['server', 'move', '--to', 'new.json', '--apply']));
    const onNew = (script: string) => hosts.exec(next, script);
    expect((await onNew(`docker exec ${postgres} psql -X -U two_admin -d app -Atc 'SELECT string_agg(value, chr(44) ORDER BY value) FROM sample'`)).trim()).toBe(rows);
    expect((await onNew(`stat -c '%u %a' ${root}/pgbackrest.conf ${root}/storage.env`)).trim()).toBe('999 400\n0 600');
    await onNew(`docker exec ${postgres} psql -X -U two_admin -d app -v ON_ERROR_STOP=1 -qc "INSERT INTO sample VALUES ('after the move')"`);
    noKeys(await ok(['app', 'postgres', 'backup', '--apply']));
    expect(await onNew(label)).not.toBe(before);
    // The copied service finds the backups of the old VM and restores the newest.
    await onNew(`systemctl start ${postgres}-restore-check.service`);
    expect((await onNew(`docker exec --user postgres ${postgres} pgbackrest --stanza=main --output=json info | jq -r '.[0].backup[].label'`))).toContain(before.trim());
    // No key in what other users of either VM can see.
    for (const host of [vm, next]) {
      const seen = await hosts.exec(host, `journalctl --no-pager -q 2>/dev/null; docker inspect $(docker ps -aq) 2>/dev/null; for i in $(docker images -q); do docker history --no-trunc $i; done; find /opt/2server /etc/systemd/system -type f -perm /044 -size -1M -print0 | xargs -0r cat`);
      for (const key of [values.BACKUP_ACCESS_KEY_ID, values.BACKUP_SECRET_ACCESS_KEY]) expect(seen.includes(key)).toBe(false);
    }
  }, 900_000);
});
