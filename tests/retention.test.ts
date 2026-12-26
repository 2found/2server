// The cleanup of old revisions and releases, run for real on temporary trees.
// Docker is a stub that answers from files; tests/retention-runtime.test.ts asks
// the real one. ctime cannot be set, so a test makes directories "old" by moving
// the script's clock, or waits past a one-second age.
import { afterEach, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deployScript } from '../src/modules/apps/infrastructure/runtime';
import { configSchema } from '../src/modules/config/application/config';
import { readConfig } from '../src/modules/config/infrastructure/file';
import { controlOperations } from '../src/modules/control/application/operations';
import { type Snapshot, storeSnapshot } from '../src/modules/control/application/snapshot';
import {
  appRetention, appRule, cleanupScript, controlRetention, controlRule, edgeRetention, extensionRetention, type Retention, releaseName,
  removalsPerRun, retained, retentionScript, rollbackCopyRule,
} from '../src/modules/control/infrastructure/retention';
import { run } from '../src/shared/infrastructure/process';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    Bun.spawnSync(['chmod', '-R', 'u+w', dir]);
    await rm(dir, { recursive: true, force: true });
  }
});

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const later = (script: string) => script.replaceAll('time.time()', '(time.time() + 7200)');

async function tree() {
  const root = await mkdtemp(join(tmpdir(), 'two-retention-'));
  dirs.push(root);
  const bin = join(root, 'bin'), state = join(root, 'state');
  await mkdir(bin);
  await mkdir(state);
  // Containers as `docker inspect --format` prints them: one JSON triple a line.
  await writeFile(join(bin, 'docker'), `#!/bin/bash
[ -e ${state}/fail ] && exit 1
case "$1 $2" in
  'ps -aq') if [ -s ${state}/inspect ]; then echo c1; fi ;;
  inspect*) cat ${state}/inspect ;;
  'volume inspect') cat ${state}/volumes ;;
esac
`);
  await chmod(join(bin, 'docker'), 0o755);
  const at = (path: string) => join(root, path);
  async function make(path: string) {
    await mkdir(at(path), { recursive: true });
    await writeFile(at(`${path}/file`), 'x');
    await Bun.sleep(3); // a later ctime than the one before
  }
  const releases = async (dir: string, numbers: number[]) => { for (const n of numbers) await make(`${dir}/${id(n)}`); };
  const names = async (dir: string) => (await readdir(at(dir))).sort();
  const container = (c: { mounts?: object[]; binds?: string[]; labels?: Record<string, string> }) =>
    writeFile(join(state, 'inspect'), `${JSON.stringify(c.mounts ?? [])}\t${JSON.stringify(c.binds ?? null)}\t${JSON.stringify(c.labels ?? {})}\n`);
  async function run(script: string, path = `${bin}:${process.env.PATH}`) {
    const child = Bun.spawn(['bash', '-se'], {
      env: { ...process.env, PATH: path }, stdin: new Blob([`set -Eeuo pipefail\n${script.replaceAll('/opt/2server', root)}`]),
      stdout: 'pipe', stderr: 'pipe',
    });
    const [out, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stderr, code, out };
  }
  return { root, bin, state, at, make, releases, names, container, run };
}
type Tree = Awaited<ReturnType<typeof tree>>;

const rule = (keep: number, more: Partial<Retention> = {}) => retentionScript({
  dir: '/opt/2server/apps/web/releases', keep, pattern: releaseName, minAgeSeconds: 3600,
  pinned: ['blue', 'green'].map(color => ({ file: `/opt/2server/apps/web/${color}.release` })), lock: '/opt/2server/web.lock', ...more,
});
async function five(t: Tree) { await t.releases('apps/web/releases', [1, 2, 3, 4, 5]); }

test('the newest and the pinned stay; links, files and foreign names are never touched', async () => {
  const t = await tree();
  await five(t);
  await t.make('apps/web/releases/notes');
  await t.make(`apps/web/releases/${id(9)}.bak`);
  await t.make('outside');
  await symlink(t.at('outside'), t.at(`apps/web/releases/${id(6)}`));
  await writeFile(t.at(`apps/web/releases/${id(7)}`), 'a file');
  await writeFile(t.at('apps/web/blue.release'), `${id(1)}\n`);
  await writeFile(t.at('apps/web/green.release'), `${id(2)}\n`);
  const { code, stderr } = await t.run(later(rule(1)));
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
  expect(await t.names('apps/web/releases')).toEqual([id(1), id(2), id(5), id(6), id(7), `${id(9)}.bak`, 'notes']);
  expect(await readdir(t.at('outside'))).toEqual(['file']);
});

test('nothing young is removed: another session may have uploaded it just now', async () => {
  const t = await tree();
  await t.releases('apps/web/releases', [1, 2]);
  await Bun.sleep(1200);
  await t.releases('apps/web/releases', [3, 4]); // the upload of a second session
  expect((await t.run(rule(0, { minAgeSeconds: 1 }))).code).toBe(0);
  expect(await t.names('apps/web/releases')).toEqual([id(3), id(4)]);
  // And with the real hour, a new tree stays whole.
  await t.releases('apps/web/releases', [5, 6, 7]);
  await t.run(rule(0));
  expect(await t.names('apps/web/releases')).toEqual([id(3), id(4), id(5), id(6), id(7)]);
});

test('an open or unreadable move journal stops every cleanup; a closed one does not', async () => {
  const t = await tree();
  await five(t);
  await mkdir(t.at('control'));
  for (const journal of ['{"id":"x"}', 'not json', '[]']) {
    await writeFile(t.at('control/move.json'), journal);
    expect((await t.run(later(rule(1)))).code).toBe(0);
    expect((await t.names('apps/web/releases')).length).toBe(5);
  }
  await writeFile(t.at('control/move.json'), '{"closedAt":"2026-01-01T00:00:00Z"}');
  await t.run(later(rule(1)));
  expect(await t.names('apps/web/releases')).toEqual([id(5)]);
});

test('what a container mounts or was started from stays; a mount of a parent pins nothing', async () => {
  const t = await tree();
  const release = (n: number) => t.at(`apps/web/releases/${id(n)}`);
  await t.releases('apps/web/releases', [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const label = 'com.docker.compose.project';
  await symlink(release(7), t.at('through-a-link'));
  await t.container({
    mounts: [{ Type: 'bind', Source: `${release(1)}/file` }, { Type: 'bind', Source: '/' }, { Type: 'bind', Source: t.at('apps') },
      { Type: 'volume', Name: 'v', Source: '/var/lib/docker/volumes/v/_data' }, { Type: 'bind', Source: t.at('through-a-link') }],
    binds: [`${release(2)}:/data:ro`, 'named-volume:/x'],
    labels: { [`${label}.config_files`]: `/elsewhere.json,${release(3)}/compose.json`, [`${label}.working_dir`]: release(4),
      [`${label}.environment_file`]: `${release(5)}/app.env` },
  });
  await writeFile(join(t.state, 'volumes'), `${JSON.stringify({ device: release(6), o: 'bind', type: 'none' })}\n`);
  expect((await t.run(later(rule(0)))).stderr).toBe('');
  expect(await t.names('apps/web/releases')).toEqual([1, 2, 3, 4, 5, 6, 7].map(id));
  // A relative config file is read against the working directory.
  await t.container({ labels: { [`${label}.working_dir`]: t.at('apps/web'), [`${label}.config_files`]: `releases/${id(7)}/compose.json` } });
  await writeFile(join(t.state, 'volumes'), 'null\n');
  await t.run(later(rule(0)));
  expect(await t.names('apps/web/releases')).toEqual([id(7)]);
});

test('when Docker does not answer nothing is removed, and the command goes on', async () => {
  const t = await tree();
  await five(t);
  await writeFile(join(t.state, 'fail'), '');
  const { code, stderr } = await t.run(`${later(rule(0))}\necho after`);
  expect(code).toBe(0);
  expect(stderr).toContain('the containers could not be listed');
  expect((await t.names('apps/web/releases')).length).toBe(5);
});

test('one run removes a bounded number, the oldest first', async () => {
  const t = await tree();
  const all = Array.from({ length: removalsPerRun + 3 }, (_, n) => n);
  await t.releases('apps/web/releases', all);
  await t.run(later(rule(0)));
  expect(await t.names('apps/web/releases')).toEqual(all.slice(removalsPerRun).map(id));
});

test.skipIf(process.getuid?.() === 0)('a directory that cannot be removed is reported; the rest goes and the step succeeds', async () => {
  const t = await tree();
  // Made with the first release: a later write would make it the newest.
  await t.make(`apps/web/releases/${id(1)}/locked`);
  await t.releases('apps/web/releases', [2, 3, 4, 5]);
  await chmod(t.at(`apps/web/releases/${id(1)}/locked`), 0o500);
  const { code, stderr } = await t.run(`trap 'echo rolled-back >&2' ERR\n${later(rule(1))}`);
  expect(code).toBe(0);
  expect(stderr).toContain(`1 could not be removed, such as ${id(1)}`);
  expect(stderr).not.toContain('rolled-back');
  expect(await t.names('apps/web/releases')).toEqual([id(1), id(5)]);
});

test('a python3 that fails or is killed never fails the step', async () => {
  const t = await tree();
  await writeFile(join(t.bin, 'python3'), '#!/bin/bash\nkill -9 $$\n', { mode: 0o755 });
  const { code, stderr } = await t.run(`trap 'echo rolled-back >&2' ERR\n${rule(0)}`);
  expect(code).toBe(0);
  expect(stderr).toContain('old files were not cleaned up');
  expect(stderr).not.toContain('rolled-back');
});

test('control keeps the current revision and 20 more, and nothing without a sound pointer', async () => {
  const t = await tree();
  const all = Array.from({ length: 30 }, (_, n) => n);
  await t.releases('control/revisions', all);
  const script = later(controlRetention());
  expect(script).toContain('\\"containers\\":false'); // it holds the control mutex, so it does not wait for Docker
  // Missing, dangling, pointing elsewhere, not a link.
  const current = t.at('control/current');
  for (const broken of [undefined, `revisions/${id(999)}`, '../bin', 'a file']) {
    await rm(current, { force: true });
    if (broken === 'a file') await writeFile(current, `revisions/${id(0)}`);
    else if (broken) await symlink(broken, current);
    expect((await t.run(script)).stderr).toContain('skipped');
    expect((await t.names('control/revisions')).length).toBe(30);
  }
  await rm(current);
  await symlink(`revisions/${id(0)}`, current);
  expect((await t.run(script)).stderr).toBe('');
  expect(await t.names('control/revisions')).toEqual([0, ...all.slice(10)].map(id));
});

test('edge keeps current, previous, a switch in progress and 5 more; killed work directories go', async () => {
  const t = await tree();
  await t.releases('edge/releases', [1, 2, 3, 4]);
  for (const name of ['initial', 'retire.Ab3xQ9', 'retire.Zz0000', '.merge.Ab3xQ9', '.maintenance.Ab3xQ9', '.merge.toolong7']) await t.make(`edge/releases/${name}`);
  await t.releases('edge/releases', [5, 6, 7, 8, 9]);
  await symlink(`releases/retire.Ab3xQ9`, t.at('edge/current'));
  await writeFile(t.at('edge/previous'), `releases/${id(1)}\n`);
  await symlink(`releases/${id(2)}`, t.at('edge/current.restore'));
  await symlink(`releases/${id(3)}`, t.at('edge/current.next'));
  expect((await t.run(later(edgeRetention()))).stderr).toBe('');
  expect(await t.names('edge/releases')).toEqual(['.merge.toolong7', ...[1, 2, 3, 5, 6, 7, 8, 9].map(id), 'initial', 'retire.Ab3xQ9'].sort());
});

test('an extension keeps what current names; without current nothing goes', async () => {
  const t = await tree();
  await t.releases('extensions/db/releases', [1, 2, 3, 4, 5, 6, 7, 8]);
  const script = later(extensionRetention('db'));
  await t.run(script);
  expect((await t.names('extensions/db/releases')).length).toBe(8);
  // The engine links the absolute path of a release.
  await symlink(t.at(`extensions/db/releases/${id(1)}`), t.at('extensions/db/current'));
  await t.run(script);
  expect(await t.names('extensions/db/releases')).toEqual([1, 4, 5, 6, 7, 8].map(id));
});

test('of the copies failed monitoring deploys left, only the newest stays; other files do not count', async () => {
  const t = await tree();
  for (const name of ['rollback.aaaaaa', 'rollback.bbbbbb', 'rollback.cccccc', 'rollback.notes1x', 'data']) await t.make(`monitoring/${name}`);
  expect(await t.run(later(retentionScript(rollbackCopyRule('monitoring', '/opt/2server/monitoring'))))).toEqual({ code: 0, stderr: '', out: '' });
  expect(await t.names('monitoring')).toEqual(['data', 'rollback.cccccc', 'rollback.notes1x']);
});

// `server cleanup`: the same rules for several directories, without the limit.
test('a full cleanup lists first, then removes everything unused at once and says what it did', async () => {
  const t = await tree();
  const many = Array.from({ length: removalsPerRun + 30 }, (_, i) => i + 1);
  await mkdir(t.at('control'));
  await t.releases('control/revisions', many);
  await symlink(`revisions/${id(2)}`, t.at('control/current'));
  await t.releases('apps/web/releases', [1, 2, 3, 4, 5, 6, 7, 8]);
  await writeFile(t.at('apps/web/blue.release'), `${id(1)}\n`);
  await t.container({ mounts: [{ Type: 'bind', Source: t.at(`apps/web/releases/${id(2)}/file`) }] });
  await t.releases('apps/new/releases', [1, 2]);
  const script = (apply: boolean) => later(cleanupScript([controlRule, ...['web', 'new', 'gone'].map(appRule)], apply, 0)).replaceAll('/var/lock/', `${t.root}/`);
  const rows = async (apply: boolean) => {
    const { out, stderr, code } = await t.run(script(apply));
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    return out.split('\n').filter(Boolean).map(line => JSON.parse(line));
  };
  const expected = [
    { dir: t.at('control/revisions'), entries: many.length - retained.control - 1, bytes: expect.any(Number), inUse: 0, problems: [] },
    { dir: t.at('apps/web/releases'), entries: 1, bytes: expect.any(Number), inUse: 1, problems: [] },
  ];
  const before = await t.names('control/revisions');
  const listed = await rows(false);
  expect(listed).toEqual(expected);
  expect(listed[0].bytes).toBeGreaterThan(0);
  expect(await t.names('control/revisions')).toEqual(before);
  // Listing takes no lock and leaves no file.
  expect(await readdir(t.root)).not.toContain('2server-app-web.lock');
  expect(await rows(true)).toEqual(expected);
  expect(await t.names('control/revisions')).toEqual([2, ...many.slice(-retained.control)].map(id));
  expect(await t.names('apps/web/releases')).toEqual([1, 2, 4, 5, 6, 7, 8].map(id));
  expect(await rows(true)).toEqual([{ dir: t.at('apps/web/releases'), entries: 0, bytes: 0, inUse: 1, problems: [] }]);
});

test('a full cleanup leaves a directory that is being used or cannot be judged, does the others and names it', async () => {
  const t = await tree();
  for (const app of ['web', 'api']) await t.releases(`apps/${app}/releases`, [1, 2, 3, 4, 5, 6, 7]);
  await mkdir(t.at('control'));
  await t.releases('control/revisions', [1, 2]);
  const script = later(cleanupScript([controlRule, appRule('web'), appRule('api')], true, 0)).replaceAll('/var/lock/', `${t.root}/`);
  const holder = Bun.spawn(['python3', '-c', `import fcntl, sys
f = open(${JSON.stringify(t.at('2server-app-web.lock'))}, 'w')
fcntl.flock(f, fcntl.LOCK_EX)
print('held', flush=True)
sys.stdin.read()`], { stdin: 'pipe', stdout: 'pipe' });
  try {
    await holder.stdout.getReader().read();
    const { out } = await t.run(script);
    expect(out.split('\n').filter(Boolean).map(line => JSON.parse(line)).map(r => [r.dir, r.entries, r.problems])).toEqual([
      [t.at('control/revisions'), 0, [`skipped, ${t.at('control/current')} is missing`]],
      [t.at('apps/web/releases'), 0, ['skipped, another command is using it']],
      [t.at('apps/api/releases'), 2, []]]);
  } finally { holder.kill(); await holder.exited; }
  expect((await t.names('apps/web/releases')).length).toBe(7);
  await writeFile(t.at('control/move.json'), '{"id":"x"}');
  const { out } = await t.run(script);
  expect(out).toContain('skipped, a server move is open');
  expect((await t.names('apps/web/releases')).length).toBe(7);
});

test('a cleanup warning of a successful step reaches the operator, and no other output does', async () => {
  const warned: string[] = [], warn = console.warn;
  console.warn = line => { warned.push(String(line)); };
  try { await run(['bash', '-c', "echo 'warning: cleanup of /x: skipped' >&2; echo 'a password=hunter22' >&2"]); }
  finally { console.warn = warn; }
  expect(warned).toEqual(['warning: cleanup of /x: skipped']);
});

test('an App without .release files, as an adopted Compose App, keeps what its containers name', async () => {
  const t = await tree();
  await t.releases('apps/web/releases', [1, 2, 3, 4, 5, 6, 7, 8]);
  await t.container({ labels: { 'com.docker.compose.project.config_files': t.at(`apps/web/releases/${id(1)}/compose.json`) } });
  await t.run(later(appRetention('web')));
  expect(await t.names('apps/web/releases')).toEqual([1, 4, 5, 6, 7, 8].map(id));
});

test('a rollout succeeds and stays switched when its cleanup cannot remove a release', async () => {
  const t = await tree();
  const c = await readConfig(new URL('../examples/server.json', import.meta.url).pathname);
  const a = c.apps[0]!;
  a.kind = 'worker';
  a.replicas = 0;
  const app = `apps/${a.name}`, release = id(100);
  await t.make(`${app}/releases/${id(1)}/locked`);
  await t.releases(`${app}/releases`, [2, 3, 4, 5, 6, 7]);
  await t.make(`${app}/releases/${release}`);
  await writeFile(t.at(`${app}/releases/${release}/app.json`), JSON.stringify(a));
  await writeFile(t.at(`${app}/releases/${release}/app.env`), 'A=1\n');
  if (process.getuid?.() !== 0) await chmod(t.at(`${app}/releases/${id(1)}/locked`), 0o500);
  await writeFile(join(t.bin, 'flock'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  const script = later(deployScript(c, a, release)).replaceAll('/var/lock/', `${t.root}/`);
  const { code, stderr } = await t.run(script);
  expect({ code, stderr }).toMatchObject({ code: 0 });
  expect((await Bun.file(t.at(`${app}/current`)).text()).trim()).toBe('blue');
  const left = await t.names(`${app}/releases`);
  expect(left).toContain(release);
  expect(left).not.toContain(id(2));
  if (process.getuid?.() !== 0) expect(stderr).toContain('could not be removed');
});

// The real commit script, on a fake VM: what it cleans up and what it warns of.
async function controlVm() {
  const t = await tree();
  await mkdir(t.at('control/revisions'), { recursive: true, mode: 0o700 });
  await chmod(t.at('control'), 0o700);
  await mkdir(t.at('control/lock'), { mode: 0o700 });
  const c = configSchema.parse({ ...await Bun.file(new URL('../examples/server.json', import.meta.url)).json(), apps: [], domains: [], extensions: { monitoring: false } });
  const token = crypto.randomUUID();
  await writeFile(t.at('control/lock/token'), token);
  const original = { ...controlOperations };
  controlOperations.upload = async (_, files, target) => {
    const dir = target.replace('/opt/2server', t.root);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    for (const [path, value] of Object.entries(files)) await writeFile(join(dir, path), value);
  };
  controlOperations.remote = (_, script) => run(['bash', '-se'], `export PATH='${t.bin}':"$PATH"\n` + later(script)
    .replace('test "$(id -u)" = 0', `test "$(id -u)" = ${process.getuid!()}`).replaceAll('/opt/2server', t.root)
    .replaceAll('mv -Tf', process.platform === 'darwin' ? 'gmv -Tf' : 'mv -Tf'));
  const snapshot = (): Snapshot => ({ version: 1, revision: crypto.randomUUID(), config: c, env: {}, state: {} });
  const current = async () => (await readlink(t.at('control/current'))).slice('revisions/'.length);
  const revisions = () => t.names('control/revisions');
  return { t, c, token, snapshot, current, revisions, restore: () => Object.assign(controlOperations, original) };
}

test('a lost compare-and-swap removes its own upload and nothing else', async () => {
  const vm = await controlVm();
  try {
    const first = vm.snapshot(), second = vm.snapshot(), late = vm.snapshot();
    expect(await storeSnapshot(vm.c, first, vm.token)).toBe(true);
    expect(await storeSnapshot(vm.c, second, vm.token, first.revision)).toBe(true);
    // Another session's upload that has not been committed.
    await vm.t.make(`control/revisions/${id(1)}`);
    expect(await storeSnapshot(vm.c, late, vm.token, first.revision)).toBe(false);
    expect(await vm.current()).toBe(second.revision);
    expect(await vm.revisions()).toEqual([first.revision, second.revision, id(1)].sort());
  } finally { vm.restore(); }
});

test('a commit cleans up old revisions, and only warns when it cannot', async () => {
  const vm = await controlVm();
  const warnings: string[] = [], warn = console.warn;
  console.warn = (line: string) => { warnings.push(line); };
  try {
    await vm.t.make(`control/revisions/${id(0)}/locked`);
    await vm.t.releases('control/revisions', Array.from({ length: 25 }, (_, n) => n + 1));
    if (process.getuid?.() !== 0) await chmod(vm.t.at(`control/revisions/${id(0)}/locked`), 0o500);
    const next = vm.snapshot();
    expect(await storeSnapshot(vm.c, next, vm.token)).toBe(true);
    const left = await vm.revisions();
    expect(await vm.current()).toBe(next.revision);
    if (process.getuid?.() === 0) expect(left.length).toBe(retained.control);
    else {
      expect(left.length).toBe(retained.control + 1);
      expect(left).toContain(id(0));
      expect(warnings.join('\n')).toContain('could not be removed');
    }
  } finally { console.warn = warn; vm.restore(); }
});
