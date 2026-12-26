// A VM for the read-only program without a VM: /opt/2server in a temporary
// directory, a `docker` that answers from a JSON file, and the program as the
// CLI ships it, run by the local python3 as this user instead of root.
import { chmod,mkdir,mkdtemp,rm,symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { programFiles } from '../../../src/modules/access/infrastructure/program';

export const python = Bun.which('python3')!;
export const revision = '11111111-1111-4111-8111-111111111111';

export interface Container { name: string; image?: string; imageId?: string; labels?: Record<string, string>; env?: string[]; status?: string; logs?: string }

const driver = `import importlib.util, os, sys
spec = importlib.util.spec_from_file_location('read_program', sys.argv[1])
program = importlib.util.module_from_spec(spec)
spec.loader.exec_module(program)
program.ROOT, program.TRUSTED_UID, program.PATH = sys.argv[2], os.getuid(), sys.argv[3] + ':/usr/bin:/bin'
if sys.argv[4] == 'redact':
    import json
    asked = json.load(sys.stdin)
    redact = program.Redactor()
    for value in asked['values']:
        redact.add(value)
    sys.stdout.write(redact(asked['text']))
    sys.exit(0)
sys.exit(program.main(['read.py', *sys.argv[4:]]))
`;

const docker = `#!${python}
import json, os, sys
here = os.path.dirname(os.path.abspath(__file__))
data = json.load(open(here + '/docker.json'))
argv = sys.argv[1:]
with open(here + '/calls', 'a') as log:
    log.write(json.dumps({'argv': argv, 'env': sorted(k for k in os.environ if k in ('HOME', 'PATH', 'LC_ALL', 'DOCKER_HOST', 'LD_PRELOAD'))}) + '\\n')
containers = data['containers']
def find(key):
    return next(c for c in containers if key in (c['id'], c['name']))
if argv[:3] == ['ps', '-a', '-q']:
    print('\\n'.join(c['id'] for c in containers))
elif argv[:2] == ['ps', '-a']:
    print('\\n'.join(c['id'] + ' ' + c['status'] for c in containers))
elif argv[0] == 'inspect':
    for i in argv[argv.index('--') + 1:]:
        c = find(i)
        print(json.dumps({'id': c['id'], 'name': '/' + c['name'], 'image': c['image'], 'imageId': c['imageId'], 'labels': c['labels'], 'env': c['env']}))
elif argv[:2] == ['image', 'inspect']:
    if argv[-1] not in data['images']:
        sys.exit(1)
    print(json.dumps(data['images'][argv[-1]]))
elif argv[0] == 'logs':
    logs = find(argv[-1])['logs'].encode()
    # In pieces, as a long log arrives.
    for at in range(0, len(logs), 16384):
        os.write(1, logs[at:at + 16384])
else:
    sys.exit(64)
`;

export async function fakeVm() {
  const dir = await mkdtemp(join(tmpdir(), 'two-access-'));
  const root = join(dir, 'vm'), bin = join(dir, 'bin');
  const files = await programFiles();
  await mkdir(bin, {recursive: true});
  await Bun.write(join(dir, 'driver.py'), driver);
  await Bun.write(join(dir, 'program.py'), files.program);
  await Bun.write(join(bin, 'docker'), docker);
  await chmod(join(bin, 'docker'), 0o755);

  const put = async (path: string, text: string, mode = 0o600) => {
    const file = join(root, path);
    await mkdir(join(file, '..'), {recursive: true, mode: 0o700});
    await Bun.write(file, text);
    await chmod(file, mode);
  };
  const containers = async (list: Container[], images: Record<string, Record<string, string>> = {}) => {
    await Bun.write(join(bin, 'calls'), '');
    await Bun.write(join(bin, 'docker.json'), JSON.stringify({
      containers: list.map((c, i) => ({id: i.toString(16).padStart(64, 'c'), name: c.name, image: c.image ?? 'registry.example.com/app:1',
        imageId: c.imageId ?? 'sha256:plain', labels: c.labels ?? {}, env: c.env ?? [], status: c.status ?? 'Up 2 minutes', logs: c.logs ?? ''})),
      images: {'sha256:plain': {}, ...images},
    }));
  };
  const snapshot = async (value: Record<string, unknown>) => {
    await mkdir(join(root, 'control/revisions', revision), {recursive: true, mode: 0o700});
    for (const path of ['control', 'control/revisions', `control/revisions/${revision}`]) await chmod(join(root, path), 0o700);
    await put(`control/revisions/${revision}/snapshot.json`, JSON.stringify({version: 1, revision, env: {}, state: {}, ...value}));
    await rm(join(root, 'control/current'), {force: true});
    await symlink(`revisions/${revision}`, join(root, 'control/current'));
  };
  await mkdir(join(root, 'access/slots'), {recursive: true, mode: 0o700});
  await chmod(root, 0o700);
  await put('access/keys/ci.pub', 'ssh-ed25519 AAAA\n');
  await put('access/digest', `${files.digest}\n`);
  await containers([]);

  const exec = async (args: string[], input: string | Uint8Array<ArrayBuffer>) => {
    const child = Bun.spawn([python, '-I', '-B', join(dir, 'driver.py'), join(dir, 'program.py'), root, bin, ...args],
      {stdin: new Blob([input]), stdout: 'pipe', stderr: 'pipe'});
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return {out, err, code};
  };
  return {
    dir, root, bin, files, put, containers, snapshot, exec,
    // One request; the answer as the key holder gets it.
    ask: async (request: unknown, name = 'ci') => {
      const raw = typeof request === 'string' || request instanceof Uint8Array ? request as Uint8Array<ArrayBuffer> : `${JSON.stringify(request)}\n`;
      const {out, err} = await exec([name], raw);
      if (err) throw new Error(err);
      const line = out.slice(0, -1);
      if (line.includes('\n')) throw new Error(`more than one line: ${line.slice(0, 200)}`);
      const body = line.slice(line.indexOf(' ', '2srv-read/1 '.length) + 1);
      return {raw: out, ...JSON.parse(body) as {ok: boolean; data?: any; error?: {code: string; message: string}; digest: string}};
    },
    redact: async (values: string[], text: string) => {
      const {out, err} = await exec(['redact'], JSON.stringify({values, text}));
      if (err) throw new Error(err);
      return out;
    },
    calls: async () => (await Bun.file(join(bin, 'calls')).text()).split('\n').filter(Boolean).map(line => JSON.parse(line) as {argv: string[]; env: string[]}),
    remove: () => rm(dir, {recursive: true, force: true}),
  };
}

export const config = {
  version: 1, name: 'srv', ssh: {kind: 'ssh', host: 'vm.example', user: 'operator'}, edge: {mode: 'managed'},
  apps: [{name: 'api', image: `registry.example.com/api@sha256:${'a'.repeat(64)}`, port: 8080, memoryMb: 128, cpus: 0.25,
    env: {LOG_LEVEL: 'visible-plain-value', API_TOKEN: 'config-token-value-123456'}, secrets: {DATABASE_URL: {provider: 'vm', key: 'DATABASE_URL'}}}],
};
