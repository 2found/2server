// A read key behind GCP IAP: the connection file, what reaches ssh's shell, and
// what the holder is told. A real ssh runs the ProxyCommand; `gcloud` is fake.
import { afterAll,beforeAll,describe,expect,test } from 'bun:test';
import { chmod,mkdir,mkdtemp,readFile,rm,symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handOver } from '../src/modules/access/domain/connection';
import { connectionSchema,sshSchema } from '../src/modules/server/domain/schema';
import { sshArgs } from '../src/shared/infrastructure/process';
import type { Config } from '../src/modules/config/application/config';

const cli = new URL('../src/cli.ts', import.meta.url).pathname;
const iap = {instance: 'two-vm', project: 'proj-1', zone: 'asia-southeast1-a'};
const connection = {kind: 'ssh' as const, host: 'iap.two-vm.asia-southeast1-a.proj-1', user: 'two-read', port: 22, access: 'read' as const, iap};
let dir: string, withGcloud: string, withoutGcloud: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'two-iap-'));
  withGcloud = join(dir, 'gcloud-bin');
  withoutGcloud = join(dir, 'ssh-bin');
  for (const bin of [withGcloud, withoutGcloud]) {
    await mkdir(bin);
    await symlink(Bun.which('ssh')!, join(bin, 'ssh'));
  }
  // Records its arguments, one a line, and fails as the file `answer` says.
  await Bun.write(join(withGcloud, 'gcloud'), `#!/bin/sh
printf '%s\\n' "$@" > '${dir}/argv'
/bin/cat '${dir}/answer' >&2
exit 1
`);
  await chmod(join(withGcloud, 'gcloud'), 0o755);
  await Bun.write(join(dir, 'read.yaml'), Bun.YAML.stringify(connection, null, 2));
});
afterAll(async () => { await rm(dir, {recursive: true, force: true}); });

async function get(bin: string) {
  const p = Bun.spawn([process.execPath, '--no-env-file', cli, 'get', 'app', '--connection', 'read.yaml', '--json'],
    {cwd: dir, env: {HOME: dir, PATH: bin, SHELL: '/bin/sh'}, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 60_000});
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  return {code, error: JSON.parse(out).error as {code: string; message: string; hint?: string}};
}

describe('the connection file', () => {
  test('iap is for a read key only, and no server file may have it', () => {
    expect(connectionSchema.parse(connection)).toEqual(connection);
    const {access: _, ...operator} = connection;
    expect(connectionSchema.safeParse(operator).success).toBe(false);
    expect(sshSchema.safeParse(connection).success).toBe(false);
    expect(sshSchema.safeParse(operator).success).toBe(false);
  });
  test('nothing a shell or ssh would read can pass as instance, project or zone', () => {
    const bad = ['', '-x', '--impersonate-service-account=x', "a'b", 'a"b', 'a b', 'a;id', 'a$(id)', 'a`id`', 'a|b', 'a&b', 'a>b', 'a\nb', 'a%h', 'a\\b', '../a', 'A', 'x'.repeat(200)];
    for (const field of ['instance', 'project', 'zone'] as const) for (const value of bad) {
      const forged = {...connection, iap: {...iap, [field]: value}};
      expect([field, value, connectionSchema.safeParse(forged).success]).toEqual([field, value, false]);
      // Also for a value that did not come through a file.
      expect(() => sshArgs({ssh: forged} as unknown as Config, 'true')).toThrow();
    }
    expect(connectionSchema.safeParse({...connection, iap: {...iap, extra: 'x'}}).success).toBe(false);
    expect(connectionSchema.safeParse({...connection, iap: {...iap, project: 'example.com:my-proj'}}).success).toBe(true);
  });
  test('plain ssh with the tunnel as ProxyCommand, strict host keys under a stable name', () => {
    const args = sshArgs({ssh: connection} as unknown as Config, '2srv-read/1');
    expect(args[0]).toBe('ssh');
    expect(args).toContain('StrictHostKeyChecking=yes');
    expect(args).toContain(`ProxyCommand=gcloud compute start-iap-tunnel 'two-vm' 22 --listen-on-stdin '--project=proj-1' '--zone=asia-southeast1-a' --verbosity=warning --quiet`);
    expect(args).toContain(`HostKeyAlias=${connection.host}`);
    expect(args.slice(-2)).toEqual([`two-read@${connection.host}`, '2srv-read/1']);
  });
});

describe('the tunnel, through a real ssh', () => {
  test('gcloud gets exactly these arguments, and its refusal names the role', async () => {
    await Bun.write(join(dir, 'answer'), "ERROR: (gcloud.compute.start-iap-tunnel) Error while connecting [4033: 'not authorized'].\n");
    const {code, error} = await get(withGcloud);
    expect([code, error.code]).toEqual([4, 'E_SSH_UNREACHABLE']);
    expect(error.message).toContain("4033: 'not authorized'");
    expect(error.hint).toContain('roles/iap.tunnelResourceAccessor');
    expect((await readFile(join(dir, 'argv'), 'utf8')).trim().split('\n')).toEqual(['compute', 'start-iap-tunnel', 'two-vm', '22', '--listen-on-stdin',
      '--project=proj-1', '--zone=asia-southeast1-a', '--verbosity=warning', '--quiet']);
  }, 60_000);
  test('a gcloud that is not logged in says so', async () => {
    await Bun.write(join(dir, 'answer'), 'ERROR: (gcloud.compute.start-iap-tunnel) You do not currently have an active account selected.\n');
    const {error} = await get(withGcloud);
    expect([error.code, error.hint]).toEqual(['E_CLOUD_AUTH', 'Run gcloud auth login, then run the command again.']);
  }, 60_000);
  test('no gcloud on this machine', async () => {
    const {code, error} = await get(withoutGcloud);
    expect([code, error.code]).toEqual([4, 'E_SSH_UNREACHABLE']);
    expect(error.message).toContain('gcloud is not installed');
    expect(error.hint).toContain('Google Cloud CLI');
  }, 60_000);
});

describe('what the holder is given', () => {
  const gcp = {kind: 'gcp' as const, ...iap, iap: true};
  test('an IAP server: a file this CLI accepts, the key under its alias, the role', () => {
    const {file, knownHosts, role, notes, warnings} = handOver(gcp, '203.0.113.5', 'ssh-ed25519 AAAAkey');
    expect(connectionSchema.parse(Bun.YAML.parse(file))).toEqual(connection);
    expect(knownHosts).toBe(`${connection.host} ssh-ed25519 AAAAkey`);
    expect([role, warnings]).toEqual(['roles/iap.tunnelResourceAccessor', []]);
    expect(notes.join(' ')).toContain('proj-1');
    const scoped = handOver({...gcp, project: 'example.com:my-proj'}, undefined, 'k v');
    expect(connectionSchema.safeParse(Bun.YAML.parse(scoped.file)).success).toBe(true);
  });
  test('without IAP the address is used, as before', () => {
    const direct = handOver({kind: 'ssh', host: 'vm.example', user: 'op', port: 2222}, undefined, 'ssh-ed25519 AAAAkey');
    expect([direct.knownHosts, direct.role, direct.file.includes('iap')]).toEqual(['[vm.example]:2222 ssh-ed25519 AAAAkey', undefined, false]);
    const open = handOver({...gcp, iap: false}, '203.0.113.5', 'k v');
    expect([open.knownHosts, open.role, open.warnings.length]).toEqual(['203.0.113.5 k v', undefined, 1]);
  });
});
