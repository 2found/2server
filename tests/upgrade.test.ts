import { afterEach,beforeEach,expect,test } from 'bun:test';
import { chmodSync,cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,statSync,symlinkSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname,join,resolve } from 'node:path';

const repo = resolve(import.meta.dir, '..');
let dir: string, root: string, state: string, env: Record<string, string>;

// A global npm install of this source as 1.0.0, and an npm whose latest is
// 2.0.0. BAD=1 makes that release one that does not start.
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'two-upgrade-')));
  root = join(dir, 'lib/node_modules/@2server/cli');
  state = join(dir, '.local/state/2server-cli');
  for (const path of ['bin', 'src', 'package.json']) cpSync(join(repo, path), join(root, path), {recursive: true});
  symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'));
  setVersion('1.0.0');
  mkdirSync(join(dir, 'fake'));
  writeFileSync(join(dir, 'fake/npm'), `#!/bin/sh
echo "$*" >> "${dir}/npm.log"
case "$1" in
  view) echo "\${LATEST:-2.0.0}" ;;
  cache) exit "\${OFFLINE:-0}" ;;
  install)
    for spec; do :; done
    version="\${spec##*@}"
    [ "$BAD" = 1 ] && [ "$version" = 2.0.0 ] && version=broken
    printf '{"name":"@2server/cli","type":"module","version":"%s"}' "$version" > "${root}/package.json" ;;
esac
`);
  chmodSync(join(dir, 'fake/npm'), 0o755);
  env = {HOME: dir, PATH: [join(dir, 'fake'), dirname(process.execPath), dirname(Bun.which('node')!), '/usr/bin', '/bin'].join(':')};
});
afterEach(() => rmSync(dir, {recursive: true, force: true}));

const setVersion = (version: string) => writeFileSync(join(root, 'package.json'), JSON.stringify({name: '@2server/cli', type: 'module', version}));
const version = () => JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const npm = () => existsSync(join(dir, 'npm.log')) ? readFileSync(join(dir, 'npm.log'), 'utf8').trim().split('\n').map(line => line.split(' ')[0]) : [];
function start(args: string[], more: Record<string, string> = {}, launcher = join(root, 'bin/2server.cjs')) {
  return Bun.spawn(['node', launcher, ...args], {cwd: dir, env: {...env, ...more}, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe'});
}
async function run(args: string[], more?: Record<string, string>, launcher?: string) {
  const p = start(args, more, launcher);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return {out, err, code};
}
async function until(done: () => boolean) {
  for (const end = Date.now() + 10_000; !done();) {
    if (Date.now() > end) throw new Error(`timed out; log: ${existsSync(join(state, 'log')) ? readFileSync(join(state, 'log'), 'utf8') : 'none'}`);
    await Bun.sleep(25);
  }
}
const settled = () => until(() => existsSync(join(state, 'notice')) && !existsSync(join(state, 'lock')));

test('a command updates the CLI in the background and the next one says so, once', async () => {
  expect(await run(['--version'])).toEqual({out: '1.0.0\n', err: '', code: 0});
  await settled();
  expect(npm()).toEqual(['view', 'cache', 'install']);
  const next = await run(['--version', '--json']);
  expect(JSON.parse(next.out).data).toEqual({version: '2.0.0'});
  expect(next.err).toStartWith('2srv was updated from 1.0.0 to 2.0.0.');
  expect(next.err).toContain('2srv upgrade --auto off');
  expect((await run(['--version'])).err).toBe('');
  expect(npm()).toHaveLength(3); // not due again
});

test('off, CI, a checkout and an older registry leave the CLI alone', async () => {
  expect((await run(['upgrade', '--auto', 'off'])).out).toBe('Automatic updates are off.\n');
  await run(['--version']);
  await run(['upgrade', '--auto', 'on']);
  await run(['--version'], {CI: 'true'});
  expect(existsSync(join(state, 'checked'))).toBe(false);
  await run(['--version'], {LATEST: '0.9.0'});
  await until(() => npm().length === 1);
  await Bun.sleep(300);
  expect([npm(), version()]).toEqual([['view'], '1.0.0']);
  rmSync(state, {recursive: true});
  await run(['--version'], {}, join(repo, 'bin/2server.cjs'));
  expect(existsSync(state)).toBe(false);
});

test('an update never replaces files under a running command', async () => {
  mkdirSync(join(state, 'running'), {recursive: true});
  writeFileSync(join(state, 'running', String(process.pid)), '');
  writeFileSync(join(state, 'running/999999'), ''); // a launcher that was killed
  await run(['--version']);
  await until(() => npm().includes('cache') && existsSync(join(state, 'checked')) && Date.now() - statSync(join(state, 'checked')).mtimeMs > 5 * 3600_000);
  expect([npm(), version()]).toEqual([['view', 'cache'], '1.0.0']);
  expect(existsSync(join(state, 'running/999999'))).toBe(false);
  const manual = await run(['upgrade', '--json']);
  expect([manual.code, JSON.parse(manual.out).error]).toMatchObject([3, {code: 'E_LOCKED', retryable: true}]);
  rmSync(join(state, 'running', String(process.pid)));
  expect((await run(['upgrade'])).out).toStartWith('2srv 1.0.0 → 2.0.0\n');
});

test('a command waits for an update that is being installed', async () => {
  mkdirSync(state, {recursive: true});
  writeFileSync(join(state, 'lock'), String(process.pid));
  const p = start(['--version'], {CI: '1'});
  const early = await Promise.race([p.exited, Bun.sleep(700).then(() => 'waiting')]);
  setVersion('2.0.0');
  rmSync(join(state, 'lock'));
  expect([early, await p.exited, await new Response(p.stdout).text()]).toEqual(['waiting', 0, '2.0.0\n']);
  expect(await new Response(p.stderr).text()).toContain('2srv is installing an update');
  writeFileSync(join(state, 'lock'), '999999'); // an updater that was killed
  expect((await run(['--version'], {CI: '1'})).err).toBe('');
});

test('a release that does not start is replaced by the old one and not tried again', async () => {
  await run(['--version'], {BAD: '1'});
  await settled();
  expect(version()).toBe('1.0.0');
  const next = await run(['--version'], {CI: '1'});
  expect(next.err).toContain('2srv 2.0.0 is available, but it could not be installed automatically');
  expect(next.err).toContain('1.0.0 is back in place');
  const before = npm().length;
  rmSync(join(state, 'checked'));
  await run(['--version'], {BAD: '1'});
  await until(() => npm().length === before + 1);
  await Bun.sleep(300);
  expect(npm().at(-1)).toBe('view');
});

test('no network is not held against the release', async () => {
  await run(['--version'], {OFFLINE: '1'});
  await until(() => existsSync(join(state, 'log')) && readFileSync(join(state, 'log'), 'utf8').includes('failed'));
  expect([existsSync(join(state, 'failed')), existsSync(join(state, 'notice')), version()]).toEqual([false, false, '1.0.0']);
});

test('an interrupted command counts as running until its CLI has cleaned up', async () => {
  const bin = join(dir, 'slow');
  mkdirSync(bin);
  // A CLI that needs a moment to clean up after the signal.
  writeFileSync(join(bin, 'bun'), `#!/bin/sh
trap 'touch "${dir}/cleaning"; while [ ! -e "${dir}/go" ]; do sleep 0.02; done; exit 1' TERM
touch "${dir}/ready"
while :; do sleep 0.02; done
`);
  chmodSync(join(bin, 'bun'), 0o755);
  const p = start(['deploy'], {CI: '1', PATH: `${bin}:${env.PATH}`}), mark = join(state, 'running', String(p.pid));
  await until(() => existsSync(join(dir, 'ready')));
  p.kill('SIGTERM');
  await until(() => existsSync(join(dir, 'cleaning')));
  expect([existsSync(mark), p.exitCode]).toEqual([true, null]);
  writeFileSync(join(dir, 'go'), '');
  expect([await p.exited, existsSync(mark)]).toEqual([1, false]);
});
