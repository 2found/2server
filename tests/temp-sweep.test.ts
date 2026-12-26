import { afterEach,beforeEach,expect,test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod,mkdir,mkdtemp,readdir,rm,symlink,utimes,writeFile } from 'node:fs/promises';
import { hostname,tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownerFile,sweepTemps } from '../src/shared/infrastructure/temp';

let base: string;
beforeEach(async () => { base = await mkdtemp(join(tmpdir(), 'two-sweep-')); });
afterEach(() => rm(base, {recursive: true, force: true}));

async function left(name: string, {owner, files = [], old = false, mode = 0o700}: {owner?: object; files?: string[]; old?: boolean; mode?: number} = {}) {
  const dir = join(base, name);
  await mkdir(dir);
  await chmod(dir, mode);
  for (const file of files) await writeFile(join(dir, file), 'x');
  if (owner) await writeFile(join(dir, ownerFile), JSON.stringify(owner));
  if (old) await utimes(dir, new Date(Date.now() - 48 * 3600_000), new Date(Date.now() - 48 * 3600_000));
}

test('removes what a dead run left and nothing else', async () => {
  const gone = Bun.spawn(['true']);
  await gone.exited;
  const dead = {pid: gone.pid, host: hostname()};
  await left('2server-session-dead01', {owner: dead, files: ['server.json']});
  await left('2server-document-dead02', {owner: dead});
  await left('2server-move-dead03', {owner: dead});
  await left('2server-dead04', {owner: dead});
  await left('2server-session-old001', {old: true});
  await left('2server-old002', {old: true});

  await left('2server-session-live01', {owner: {pid: process.pid, host: hostname()}, old: true});
  await left('2server-session-away01', {owner: {pid: gone.pid, host: 'elsewhere.example'}, old: true});
  await left('2server-session-new001');
  await left('2server-session-save01', {owner: dead, files: ['recovery-snapshot.json']});
  await left('2server-session-save02', {files: ['recovery-snapshot.json'], old: true});
  await left('2server-session-open01', {old: true, mode: 0o755});
  await left('2server-package-abc123', {old: true});
  await left('2server-notes-of-mine', {old: true});
  await left('something-else', {old: true});
  const target = join(base, 'target');
  await mkdir(target, {mode: 0o700});
  await writeFile(join(target, 'keep'), 'x');
  await symlink(target, join(base, '2server-session-link01'));

  sweepTemps(base);
  expect((await readdir(base)).sort()).toEqual([
    '2server-notes-of-mine', '2server-package-abc123', '2server-session-away01', '2server-session-link01', '2server-session-live01',
    '2server-session-new001', '2server-session-open01', '2server-session-save01', '2server-session-save02', 'something-else', 'target']);
  expect(existsSync(join(target, 'keep'))).toBe(true);
});
