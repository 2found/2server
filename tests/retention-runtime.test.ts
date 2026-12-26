// The pins only a real system can show: what the Docker daemon records about
// mounts and Compose projects, and on Linux ownership, devices and mount points.
// DOCKER_TESTS=1; every name is disposable.
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { releaseName, retentionScript } from '../src/modules/control/infrastructure/retention';
import { run } from '../src/shared/infrastructure/process';

const integration = process.env.DOCKER_TESTS === '1' ? test : test.skip;
const image = 'python:3.10-slim-bookworm';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const script = (root: string) => retentionScript({
  dir: `${root}/apps/web/releases`, keep: 0, pattern: releaseName, minAgeSeconds: 0, pinned: [], lock: `${root}/web.lock`,
}).replaceAll('/opt/2server', root);

integration('what real containers mount or were composed from survives', async () => {
  const root = await mkdtemp(join(tmpdir(), 'two-retention-docker-'));
  const prefix = `two-retain-${crypto.randomUUID().slice(0, 8)}`;
  const release = (n: number) => `${root}/apps/web/releases/${id(n)}`;
  const compose = (args: string[]) => run(['docker', 'compose', '-p', prefix, '-f', `${release(3)}/compose.json`, ...args]);
  try {
    for (let n = 1; n <= 8; n++) {
      await mkdir(release(n), { recursive: true });
      await writeFile(`${release(n)}/file`, 'x');
    }
    await writeFile(`${release(3)}/compose.json`, JSON.stringify({ services: { app: { image, command: ['sleep', '600'], network_mode: 'none' } } }));
    await symlink(release(5), `${root}/current`);
    await run(['docker', 'run', '-d', '--name', `${prefix}-running`, '--network', 'none', '-v', `${release(1)}/file:/pinned:ro`, image, 'sleep', '600']);
    await run(['docker', 'create', '--name', `${prefix}-stopped`, '--mount', `type=bind,source=${release(2)},target=/pinned`, image]);
    await compose(['up', '-d']);
    await compose(['stop', '-t', '0']);
    await run(['docker', 'volume', 'create', '--opt', 'type=none', '--opt', 'o=bind', '--opt', `device=${release(4)}`, `${prefix}-volume`]);
    await run(['docker', 'create', '--name', `${prefix}-volume`, '-v', `${prefix}-volume:/pinned`, image]);
    await run(['docker', 'create', '--name', `${prefix}-link`, '-v', `${root}/current:/pinned`, image]);
    await run(['docker', 'create', '--name', `${prefix}-parent`, '-v', `${root}:/pinned`, image]);
    await run(['bash', '-se'], script(root));
    expect((await readdir(`${root}/apps/web/releases`)).sort()).toEqual([1, 2, 3, 4, 5].map(id));
  } finally {
    await run(['docker', 'rm', '-f', ...['running', 'stopped', 'volume', 'link', 'parent'].map(s => `${prefix}-${s}`)]).catch(() => {});
    await compose(['down', '-t', '0']).catch(() => {});
    await run(['docker', 'volume', 'rm', '-f', `${prefix}-volume`]).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}, 180000);

integration('Linux: another owner, another device and a bind mount are left alone', async () => {
  const name = `two-retain-linux-${crypto.randomUUID().slice(0, 8)}`;
  const root = '/t', releases = `${root}/apps/web/releases`;
  const sh = (body: string) => run(['docker', 'exec', '-i', name, 'bash', '-se'], body);
  try {
    // SYS_ADMIN only for the test's own mount --bind inside this container.
    await run(['docker', 'run', '-d', '--name', name, '--network', 'none', '--cap-add', 'SYS_ADMIN', '--security-opt', 'apparmor=unconfined',
      '--tmpfs', `${releases}/${id(2)}`, image, 'sleep', '600']);
    await sh(`for n in ${[1, 3, 4, 5].map(id).join(' ')}; do mkdir -p ${releases}/$n; echo x > ${releases}/$n/file; done
chown 1000 ${releases}/${id(1)}
mkdir ${root}/elsewhere ${releases}/${id(3)}/data; echo keep > ${root}/elsewhere/file
mount --bind ${root}/elsewhere ${releases}/${id(3)}/data
ln -s ${root}/elsewhere ${releases}/${id(4)}/link`);
    await sh(`set -Eeuo pipefail\n${script(root)}`);
    expect((await sh(`ls ${releases}; cat ${root}/elsewhere/file`)).trim().split('\n')).toEqual([...[1, 2, 3].map(id), 'keep']);
  } finally {
    await run(['docker', 'rm', '-f', name]).catch(() => {});
  }
}, 180000);
