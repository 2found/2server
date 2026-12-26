import { afterEach,expect,test } from 'bun:test';
import { chmod,mkdir,mkdtemp,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/modules/config/application/config';
import { extensionFor,postgresExtension } from '../src/modules/extensions/application/registry';
import { statefulFiles } from '../src/modules/extensions/application/stateful';
import { backupDestination,backupScript,restoreScript,storageRemote } from '../src/modules/extensions/infrastructure/templates/postgres/backups';
import { postgresCliOperations,run as postgresCommand } from '../src/modules/extensions/infrastructure/templates/postgres/cli';
import { postgresHooks } from '../src/modules/extensions/infrastructure/templates/postgres/hooks';
import { postgresDockerfile,postgresImage } from '../src/modules/extensions/infrastructure/templates/postgres/pgbackrest';
import { checkStorage,storageCheckScript,storageOperations } from '../src/modules/extensions/infrastructure/templates/postgres/s3';
import { parseDocument } from '../src/modules/source/application/documents';
import { templateApp } from '../src/modules/source/application/templates';
import { setVmSecrets } from '../src/shared/infrastructure/vm-secrets';
import { CliError } from '../src/shared/domain/errors';

const original = { storage: storageOperations.remote, ...postgresCliOperations };
const ACCESS = 'short-key-id', SECRET = "se'cret$key`with/+=chars";
const env = { TEST_S3_APP: 'app-password-long-enough-1', TEST_S3_ADMIN: 'admin-password-long-enough-2', TEST_S3_MIGRATE: 'migrate-password-long-enough-3',
  TEST_S3_ID: ACCESS, TEST_S3_SECRET: SECRET };
afterEach(() => {
  storageOperations.remote = original.storage;
  Object.assign(postgresCliOperations, { remote: original.remote, runBackup: original.runBackup, checkStorage: original.checkStorage });
  setVmSecrets();
  for (const key of Object.keys(env)) delete process.env[key];
});
const s3 = { destination: 's3://my-backups/prod/postgres', endpoint: 'https://acct.storage.example:9000', region: 'auto',
  accessKeyEnv: 'TEST_S3_ID', secretKeyEnv: 'TEST_S3_SECRET' };
const base = { version: 1, name: 'fixture', edge: { mode: 'managed' }, ssh: { kind: 'ssh', host: 'unused.example', user: 'operator' } };
const passwords = { passwordEnv: 'TEST_S3_APP', adminPasswordEnv: 'TEST_S3_ADMIN', migrationPasswordEnv: 'TEST_S3_MIGRATE' };
const config = (backup: object) => configSchema.parse({ ...base, extensions: { postgres: { ...passwords, backup } } });
const render = async (backup: object) => {
  Object.assign(process.env, env);
  const c = config(backup), files = await statefulFiles(c, postgresExtension);
  return { c, files, service: JSON.parse(files['compose.json']!).services['two-fixture-postgres'] };
};

test('endpoint, key names and an s3 destination come together; other users are unchanged', () => {
  const spec = (backup: object) => postgresExtension.schema.parse({ ...passwords, backup });
  const refuse = (backup: object, message: string | RegExp) => expect(() => spec(backup)).toThrow(message);
  expect(() => spec(s3)).not.toThrow();
  expect(() => spec({ ...s3, uriStyle: 'host', engine: 'dump' })).not.toThrow();
  refuse({ destination: s3.destination, endpoint: s3.endpoint, region: 'auto' }, 'spec.backup.endpoint needs accessKeyEnv and secretKeyEnv');
  refuse({ ...s3, secretKeyEnv: undefined }, 'spec.backup.endpoint needs secretKeyEnv');
  refuse({ ...s3, endpoint: undefined }, 'spec.backup.accessKeyEnv needs endpoint');
  refuse({ destination: s3.destination, region: 'auto', uriStyle: 'path' }, 'applies only with spec.backup.endpoint');
  refuse({ ...s3, destination: 'gs://my-backups/prod' }, 'needs an s3://');
  refuse({ ...s3, destination: undefined }, 'needs an s3://');
  refuse({ ...s3, region: undefined }, 'needs spec.backup.region');
  refuse({ ...s3, secretKeyEnv: s3.accessKeyEnv }, 'must differ');
  refuse({ ...s3, endpoint: 'https://acct.storage.example:99999' }, 'invalid port');
  for (const endpoint of ['http://acct.storage.example', 'https://acct.storage.example/path', 'https://user@storage.example', 'https://a"b', 'https://'])
    refuse({ ...s3, endpoint }, /endpoint/);
  refuse({ ...s3, region: 'Bad_Region' }, /region/);
  refuse({ ...s3, region: 'a'.repeat(33) }, /region/);
  expect(() => spec({ destination: 's3://my-backups/prod', region: 'eu-west-1' })).not.toThrow();
  // AWS itself still needs one of its own region names.
  refuse({ destination: 's3://my-backups/prod', region: 'useast1' }, 'not an AWS region');
  expect(() => config({ ...s3, endpoint: 'http://acct.storage.example' })).toThrow();
  const validate = parseDocument(templateApp('orders', 'postgres'));
  if (validate.kind !== 'Extension') throw new Error('expected an Extension document');
  expect(() => parseDocument({ ...validate, spec: { ...validate.spec, backup: { endpoint: s3.endpoint } } }))
    .toThrow('spec.backup.endpoint needs accessKeyEnv and secretKeyEnv');
});

test('pgBackRest gets static keys in a private file; no key reaches compose, scripts or units', async () => {
  const { c, files, service } = await render(s3);
  expect(files['pgbackrest.conf']).toContain(`repo1-type=s3
repo1-s3-bucket=my-backups
repo1-s3-region=auto
repo1-s3-endpoint=acct.storage.example:9000
repo1-s3-uri-style=path
repo1-s3-key-type=shared
repo1-s3-key=${ACCESS}
repo1-s3-key-secret=${SECRET}
repo1-path=/prod/postgres
`);
  expect(files['storage.env']).toBe(`AWS_ACCESS_KEY_ID=${ACCESS}\nAWS_SECRET_ACCESS_KEY=${SECRET}\n`);
  for (const [name, text] of Object.entries(files))
    if (!['pgbackrest.conf', 'storage.env'].includes(name)) expect([name, text.includes(ACCESS) || text.includes(SECRET)]).toEqual([name, false]);
  expect(service.labels['io.2server.cloud-metadata']).toBeUndefined();
  const release = postgresHooks.stateful.prepareRelease(c, '/release');
  expect(release).toContain('id -u postgres');
  expect(release).toContain("chmod 0400 '/release/pgbackrest.conf'");
  expect(release).not.toContain('644');
  expect((await render({ ...s3, uriStyle: 'host' })).files['pgbackrest.conf']).toContain('repo1-s3-uri-style=host\n');
});

test('the dump engine and logical restores pass keys to rclone through the private env file', async () => {
  const { c, files, service } = await render({ ...s3, engine: 'dump' });
  expect(files['pgbackrest.conf']).toBeUndefined();
  expect(files['storage.env']).toContain(SECRET);
  expect(service.labels['io.2server.cloud-metadata']).toBeUndefined();
  expect(storageRemote(c)).toBe(':s3,provider=Other,env_auth=true,no_check_bucket=true,force_path_style=true,region=auto,endpoint="https://acct.storage.example:9000":my-backups/prod/postgres');
  const restore = restoreScript(c, '20261002T000000Z-12345678-1234-1234-1234-123456789abc', 'restored');
  for (const script of [backupScript(c), restore]) {
    expect(script).toContain('--env-file /opt/2server/extensions/postgres/current/storage.env');
    expect(script).not.toContain(SECRET);
    expect(script).not.toContain(ACCESS);
  }
});

test('GCS and AWS S3 keep the VM identity, the readable config and no key file', async () => {
  const { c, files, service } = await render({ destination: 's3://my-backups/prod', region: 'eu-west-1' });
  expect(files['storage.env']).toBeUndefined();
  expect(files['pgbackrest.conf']).toContain('repo1-s3-endpoint=s3.eu-west-1.amazonaws.com\nrepo1-s3-key-type=auto');
  expect(service.labels['io.2server.cloud-metadata']).toBe('allow');
  expect(postgresHooks.stateful.prepareRelease(c, '/release')).toBe("chmod 644 '/release/pgbackrest.conf'");
  expect(storageRemote(c)).toBe(':s3,provider=AWS,env_auth=true,no_check_bucket=true,region=eu-west-1:my-backups/prod');
  expect(backupScript({ ...c, extensions: { ...c.extensions, postgres: { ...c.extensions.postgres!, backup: { ...c.extensions.postgres!.backup!, engine: 'dump' } } } })).not.toContain('--env-file');
});

test('a missing or multi-line key is refused before anything is rendered', async () => {
  Object.assign(process.env, env);
  for (const value of ['', 'has space', 'two\nlines']) {
    process.env.TEST_S3_SECRET = value;
    const error = await statefulFiles(config(s3), postgresExtension).catch(e => e);
    expect([error.code, error.options.exit]).toEqual(['E_MISSING_SECRET', 2]);
    expect(error.message).toContain('Set TEST_S3_SECRET with 2srv secret set --env-file');
  }
});

test('named apps keep separate keys and destinations', async () => {
  const entry = (name: string) => {
    const d = parseDocument(templateApp(name, 'postgres'));
    if (d.kind !== 'Extension') throw new Error('expected an Extension document');
    return { template: 'postgres', spec: { ...d.spec, backup: { ...s3, engine: 'dump', destination: `s3://my-backups/${name}` } },
      secrets: { ...d.secrets, TEST_S3_ID: { provider: 'vm', key: 'TEST_S3_ID' }, TEST_S3_SECRET: { provider: 'vm', key: 'TEST_S3_SECRET' } }, webhooks: d.webhooks };
  };
  const c = configSchema.parse({ ...base, extensionApps: { orders: entry('orders'), billing: entry('billing') } });
  setVmSecrets(Object.fromEntries(['orders', 'billing'].map(name => [name, { POSTGRES_PASSWORD: `${name}-app-password-long`,
    POSTGRES_ADMIN_PASSWORD: `${name}-admin-password-long`, POSTGRES_MIGRATION_PASSWORD: `${name}-migration-password-long`,
    TEST_S3_ID: `${name}-id`, TEST_S3_SECRET: `${name}-secret` }])));
  for (const name of ['orders', 'billing']) {
    const ext = extensionFor(c, name)!, files = await statefulFiles(c, ext);
    expect(files['storage.env']).toBe(`AWS_ACCESS_KEY_ID=${name}-id\nAWS_SECRET_ACCESS_KEY=${name}-secret\n`);
    expect(files['backup.sh']).toContain(`--env-file /opt/2server/extensions/${name}/current/storage.env`);
    expect(backupDestination(ext.context!(c))).toBe(`s3://my-backups/${name}`);
  }
  expect(() => configSchema.parse({ ...c, extensionApps: { orders: entry('orders'), billing: entry('orders') } })).toThrow();
});

test('the pinned package comes from the archive without changing the image an instance already built', async () => {
  const { c } = await render(s3);
  // Computed by the release before this one: an existing instance keeps its image.
  expect(postgresImage(c)).toBe('2server/postgres:2990d566d4b1ea55');
  expect(postgresDockerfile(c)).toContain('https://apt-archive.postgresql.org');
  expect(postgresDockerfile(c)).toContain('pgbackrest=2.59.2-1.pgdg12+1');
});

test('a refused key, a missing bucket and an unreachable service are named without tool output', async () => {
  const { c } = await render(s3);
  const answer = async (out: string) => {
    storageOperations.remote = async () => out;
    return checkStorage(c, 'deployed').then(() => undefined, (e: CliError) => e);
  };
  expect(await answer('storage ok\n')).toBeUndefined();
  const wrong = (await answer('storage failed write 403 SignatureDoesNotMatch\n'))!;
  expect([wrong.code, wrong.options.exit, wrong.message]).toEqual(['E_BACKUP', 1, 'the storage refused the key: 403 SignatureDoesNotMatch']);
  expect(wrong.options.hint).toBe('Check TEST_S3_SECRET: 2srv secret set --env-file PRIVATE_FILE --apply, then deploy postgres again');
  expect((await answer('storage failed write 403 InvalidAccessKeyId\n'))!.options.hint).toStartWith('Check TEST_S3_ID:');
  expect((await answer('storage failed read 403 Forbidden\n'))!.message).toBe('the storage refused the key on read: 403 Forbidden');
  expect((await answer('storage failed list 403 AccessDenied\n'))!.message).toBe('the storage refused the key on list: 403 AccessDenied');
  expect((await answer('storage failed write 404 NoSuchBucket\n'))!.message).toContain('no such bucket');
  expect((await answer('storage failed write 400 AuthorizationHeaderMalformed\n'))!.options.hint).toContain('region');
  expect((await answer('storage failed write 0 none\n'))!.message).toBe('cannot reach the storage at acct.storage.example:9000');
  expect((await answer('storage failed read 0 none\n'))!.message).toContain('did not return what was written');
  expect((await answer('unexpected\n'))!.code).toBe('E_BACKUP');
});

test('the check script classifies real client errors, keeps keys out of argv and leaves no file', async () => {
  const { c } = await render(s3);
  const root = await mkdtemp(join(tmpdir(), 'two-s3-check-'));
  try {
    await mkdir(join(root, 'bin')); await mkdir(join(root, 'tmp'));
    await mkdir(join(root, 'extensions/postgres/current'), { recursive: true });
    await writeFile(join(root, 'extensions/postgres/current/storage.env'), 'deployed');
    // A docker that records its arguments and answers as rclone does.
    await writeFile(join(root, 'bin/docker'), `#!/bin/bash
[ "$1" = run ] || exit 0
printf '%s\\n' "$*" >> '${root}/argv'
if [ -n "$FAIL" ]; then echo "$FAIL" >&2; exit 1; fi
case " $* " in *' cat '*) echo '2server storage check';; esac
`);
    await chmod(join(root, 'bin/docker'), 0o755);
    const run = async (keys: 'session' | 'deployed', fail = '', access: 'write' | 'list' = 'write') => {
      const script = storageCheckScript(c, keys, access).replaceAll('/opt/2server', root);
      const p = Bun.spawn(['bash', '-se'], { stdin: new Blob([script]), stdout: 'pipe', stderr: 'pipe',
        env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, TMPDIR: join(root, 'tmp'), FAIL: fail } });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      if (code !== 0) throw new Error(err);
      return out.trim();
    };
    expect(await run('session')).toBe('storage ok');
    expect(await run('deployed')).toBe('storage ok');
    expect(await run('session', 'ERROR : probe: Failed to copy: operation error S3: PutObject, https response error StatusCode: 403, RequestID: X, HostID: , api error SignatureDoesNotMatch: The request signature we calculated does not match.'))
      .toBe('storage failed write 403 SignatureDoesNotMatch');
    expect(await run('session', 'Failed to copyto: operation error S3: PutObject, https response error StatusCode: 0, RequestID: , HostID: , request send failed, dial tcp: no such host'))
      .toBe('storage failed write 0 none');
    // Listing changes nothing, and a missing bucket has no code there.
    await rm(join(root, 'argv'));
    expect(await run('deployed', '', 'list')).toBe('storage ok');
    expect(await Bun.file(join(root, 'argv')).text()).not.toContain('copyto');
    expect(await run('deployed', 'ERROR : error listing: directory not found', 'list')).toBe('storage failed list 404 NoSuchBucket');
    const argv = await Bun.file(join(root, 'argv')).text();
    expect(argv).toContain('--env-file');
    expect(argv).not.toContain(SECRET);
    expect(argv).not.toContain(ACCESS);
    expect([...new Bun.Glob('**/*').scanSync({ cwd: join(root, 'tmp'), dot: true, onlyFiles: false })]).toEqual([]);
    for (const access of ['write', 'list'] as const) expect(storageCheckScript(c, 'deployed', access)).not.toContain(SECRET);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('deploy checks the storage before the upload; a failed command asks it why', async () => {
  const { c } = await render(s3);
  const scripts: string[] = [];
  storageOperations.remote = async (_c, script) => { scripts.push(script); return 'storage failed write 403 SignatureDoesNotMatch'; };
  await expect(postgresHooks.stateful.beforeUpload(c)).rejects.toThrow('the storage refused the key');
  expect(scripts[0]).toContain(SECRET);

  const ran: string[] = [];
  let storageRefuses = true, toolFails = true;
  postgresCliOperations.checkStorage = async (_c, keys, access) => {
    ran.push(`${keys} ${access}`);
    if (storageRefuses) throw new CliError('E_BACKUP', 'refused');
  };
  const tool = async (name: string) => { ran.push(name); if (toolFails) throw new Error('tool failed'); return ''; };
  postgresCliOperations.remote = async () => tool('remote');
  postgresCliOperations.runBackup = async () => tool('backup');
  const id = '20261002T000000Z-12345678-1234-1234-1234-123456789abc';
  const commands = [['backup', ['--apply']], ['check-backup', ['--apply']], ['restore', ['--recovery', 'verify', '--apply']],
    ['restore', ['--id', id, '--database', 'restored', '--apply']]] as const;
  const attempt = async () => {
    const messages: string[] = [];
    for (const [command, args] of commands)
      messages.push(await postgresCommand(c, command, [...args]).then(() => 'ok', e => e.message));
    return messages;
  };
  expect(await attempt()).toEqual(['refused', 'refused', 'refused', 'refused']);
  expect(ran).toEqual(['backup', 'deployed write', 'remote', 'deployed list', 'remote', 'deployed list', 'remote', 'deployed list']);
  // The storage answers, so the failure was something else and stays as it was.
  storageRefuses = false;
  expect(await attempt()).toEqual(['tool failed', 'tool failed', 'tool failed', 'tool failed']);
  // A check that could not run explains nothing either.
  const answers = postgresCliOperations.checkStorage;
  postgresCliOperations.checkStorage = async () => { throw new CliError('E_FAILED', 'cannot pull the storage image'); };
  expect(await attempt()).toEqual(['tool failed', 'tool failed', 'tool failed', 'tool failed']);
  postgresCliOperations.checkStorage = answers;
  // A success asks nothing, so a restore never depends on the check.
  ran.length = 0; toolFails = false; storageRefuses = true;
  expect(await attempt()).toEqual(['ok', 'ok', 'ok', 'ok']);
  expect(ran).toEqual(['backup', 'remote', 'remote', 'remote']);
  ran.length = 0;
  await expect(postgresCommand(c, 'backups', [])).rejects.toThrow('refused');
  await postgresCommand(c, 'backup', []);
  await postgresCommand(c, 'recoveries', []);
  expect(ran).toEqual(['deployed list', 'remote']);
  ran.length = 0;
  await postgresCommand(config({ destination: 's3://my-backups/prod', region: 'eu-west-1' }), 'backup', ['--apply']);
  expect(ran).toEqual(['backup']);
});

test('backups lists the finished dumps, newest first', async () => {
  const c = config({ engine: 'dump', destination: 'gs://my-backups/prod' });
  const old = '20261001T000000Z-12345678-1234-1234-1234-123456789abc', recent = old.replace('20261001', '20261002'), unfinished = old.replace('20261001', '20261003');
  let listing = [`2097152 ${old}.dump`, `100 ${old}.sha256`, `5 ${unfinished}.dump`, '9 notes.dump', '9 notes.sha256', `100 ${recent}.sha256`, `3145728 ${recent}.dump`, ''].join('\n');
  let script = '';
  postgresCliOperations.remote = async (_c, body) => { script = body; return listing; };
  const lines: string[] = [], log = console.log;
  console.log = (...parts) => { lines.push(parts.join(' ')); };
  try {
    await postgresCommand(c, 'backups', []);
    expect(lines).toEqual([`${recent}  3 MB`, `${old}  2 MB`]);
    expect(script).toMatch(/storage lsf .*:my-backups\/prod\//);
    listing = ''; lines.length = 0;
    await postgresCommand(c, 'backups', []);
    expect(lines.join()).toContain('backup --apply');
  } finally { console.log = log; }
});

test('a wrong option is a usage error: exit 2, and nothing runs', async () => {
  let ran = 0;
  postgresCliOperations.remote = async () => { ran++; return ''; };
  const dump = config({ engine: 'dump', destination: 'gs://my-backups/prod' }), physical = config({ engine: 'pgbackrest', destination: 'gs://my-backups/prod' });
  for (const [c, command, args] of [
    [dump, 'backups', ['--id', 'x']], [dump, 'backups', ['--apply']], [dump, 'backup', ['--apply', '--apply']], [dump, 'restore', ['--id']],
    [dump, 'restore', ['--id', 'nope', '--database', 'again', '--apply']], [dump, 'restore', ['--recovery', 'x', '--apply']],
    [physical, 'restore', ['--apply']], [physical, 'restore', ['--recovery', 'x', '--recovery', 'y']],
    [physical, 'restore', ['--recovery', 'x', '--database', 'y']], [physical, 'restore', ['--recovery', 'x', '--id', 'nope']],
    [physical, 'restore', ['--recovery', 'x', '--target-time', 'yesterday']], [physical, 'remove-recovery', ['--apply']],
  ] as const) {
    const error = await postgresCommand(c, command, [...args]).then(() => undefined, e => e);
    expect([command, args, error?.code, error?.options?.exit]).toEqual([command, args, 'E_USAGE', 2]);
  }
  expect(ran).toBe(0);
});
