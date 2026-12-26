// The read-only program against what a hostile key holder or App can send it.
// No Docker and no root; tests/access-host.test.ts runs it behind a real sshd.
import { afterAll,beforeAll,describe,expect,test } from 'bun:test';
import { chmod,rm,symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { config,fakeVm,python,revision } from './fixtures/access/vm';

let vm: Awaited<ReturnType<typeof fakeVm>>;
const secret = 'S3cr3t-Value/with+odd="chars" \\and\\ spaces';
const token = 'tok_9f8e7d6c5b4a39281706f5e4d3c2b1a0';
const dbUrl = 'postgres://app:p%40ss-w0rd-long@db.internal:5432/app';
const snapshot = () => ({
  config: structuredClone(config),
  env: {DATABASE_URL: dbUrl, SHORT: 'ab1'},
  appSecrets: {api: {SIGNING: secret}},
  state: {
    'deployments/0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b.json': JSON.stringify({action: 'deploy app', resource: 'App/api', ok: true, appliedAt: '2026-12-01T10:00:00.000Z',
      by: {user: 'op', host: 'laptop'}, document: {kind: 'App', spec: {env: {X: token}}}, resolvedImage: 'registry.example.com/api@sha256:1'}),
    'certificates/example.com/key.pem': '-----BEGIN PRIVATE KEY-----\nMIIBVgIBADANBgkqhkiG9w0BAQEFAASCAUA\n-----END PRIVATE KEY-----\n',
    'monitoring-credentials.json': JSON.stringify({grafanaPassword: 'grafana-admin-pass-77'}),
  },
});
const owned = {'io.2server.owner': 'srv', 'io.2server.app': 'api'};
const running = async (logs: string, extra: Record<string, string> = {}) => {
  await vm.put('apps/api/current', 'blue\n');
  await vm.put('apps/api/blue.json', JSON.stringify({replicas: 1}));
  await vm.containers([{name: 'two-srv-api-blue', labels: {...owned, ...extra}, env: [`API_TOKEN=${token}`, 'PATH=/usr/bin'], logs}]);
};
const logs = (more: Record<string, unknown> = {}) => vm.ask({v: 1, op: 'logs', app: 'api', tail: 100, ...more});

beforeAll(async () => {
  vm = await fakeVm();
  await vm.put('edge/owner', 'srv\n', 0o600);
  await vm.snapshot(snapshot());
});
afterAll(async () => { await vm?.remove(); });

describe('the request', () => {
  const refused: [string, string | Uint8Array][] = [
    ['empty', ''], ['not JSON', 'state\n'], ['a JSON array', '[1]\n'], ['a number as text', '{"v":"1","op":"state"}\n'],
    ['true as a number', '{"v":true,"op":"state"}\n'], ['another version', '{"v":2,"op":"state"}\n'],
    ['unknown op', '{"v":1,"op":"exec"}\n'], ['op not a string', '{"v":1,"op":["state"]}\n'], ['unknown field', '{"v":1,"op":"state","path":"/etc/shadow"}\n'],
    ['a field twice', '{"v":1,"op":"logs","pod":"a","tail":1,"tail":2000}\n'], ['NaN', '{"v":1,"op":"logs","pod":"a","tail":NaN}\n'],
    ['nesting', `${'['.repeat(3000)}\n`], ['not UTF-8', new Uint8Array([0x7b, 0xff, 0xfe, 0x7d, 0x0a])],
    ['too large', `{"v":1,"op":"state"${' '.repeat(5000)}}\n`], ['5 MB', 'x'.repeat(5 * 1024 * 1024)],
    ['tail as text', '{"v":1,"op":"logs","pod":"a","tail":"10"}\n'], ['tail 0', '{"v":1,"op":"logs","pod":"a","tail":0}\n'],
    ['tail 2001', '{"v":1,"op":"logs","pod":"a","tail":2001}\n'], ['tail 1.5', '{"v":1,"op":"logs","pod":"a","tail":1.5}\n'], ['no tail', '{"v":1,"op":"logs","pod":"a"}\n'],
    ['since in weeks', '{"v":1,"op":"logs","pod":"a","tail":1,"since":"1w"}\n'], ['since with a newline', '{"v":1,"op":"logs","pod":"a","tail":1,"since":"5s\\n"}\n'],
    ['app and pod', '{"v":1,"op":"logs","app":"api","pod":"a","tail":1}\n'], ['neither', '{"v":1,"op":"logs","tail":1}\n'],
    ...['-f', '--help', 'a b', '../api', 'a/b', 'a\n', 'a;id', '$(id)', 'A'.repeat(300)].map((name): [string, string] =>
      [`pod ${JSON.stringify(name).slice(0, 20)}`, `${JSON.stringify({v: 1, op: 'logs', pod: name, tail: 1})}\n`]),
    ...['-api', '../api', '..', 'api/blue', 'Api'].map((name): [string, string] => [`app ${name}`, `${JSON.stringify({v: 1, op: 'logs', app: name, tail: 1})}\n`]),
    ['pods with a filter', '{"v":1,"op":"pods","name":"--all"}\n'],
  ];
  test('anything but the exact fields of one operation is refused', async () => {
    // Two at a time: more would be told the server is busy.
    const answers: [string, string | undefined][] = [];
    for (let i = 0; i < refused.length; i += 2)
      answers.push(...await Promise.all(refused.slice(i, i + 2).map(async ([what, raw]): Promise<[string, string | undefined]> => [what, (await vm.ask(raw)).error?.code])));
    expect(answers).toEqual(refused.map(([what]) => [what, 'usage']));
    expect(await vm.calls()).toEqual([]);
  }, 30_000);
  test('a key name that is not registered gets nothing', async () => {
    for (const name of ['other', '../keys/ci', '-ci', 'CI']) expect((await vm.ask({v: 1, op: 'state'}, name)).error?.code).toBe('refused');
  });
  test('two reads at a time', async () => {
    const holder = Bun.spawn([python, '-I', '-c', `import fcntl,os,sys
for i in ('0','1'):
    fd = os.open(sys.argv[1] + '/' + i, os.O_RDWR | os.O_CREAT, 0o600)
    fcntl.flock(fd, fcntl.LOCK_EX)
print('held', flush=True)
sys.stdin.read()`, join(vm.root, 'access/slots')], {stdin: 'pipe', stdout: 'pipe'});
    try {
      await holder.stdout.getReader().read();
      expect((await vm.ask({v: 1, op: 'state'})).error).toEqual({code: 'busy', message: expect.any(String)});
    } finally { holder.stdin.end(); await holder.exited; }
    expect((await vm.ask({v: 1, op: 'state'})).ok).toBe(true);
  });
});

describe('the server records', () => {
  const state = () => vm.ask({v: 1, op: 'state'});
  test('state has the configuration and history, and no secret', async () => {
    await running('');
    await vm.put('control/lock/token', 'f'.repeat(64));
    await vm.put('control/lock/metadata.json', JSON.stringify({operation: 'deploy app', operator: 'op', host: 'laptop', pid: 4, createdAt: '2026-12-01T10:00:00Z'}));
    const answer = await state();
    await rm(join(vm.root, 'control/lock'), {recursive: true});
    expect(answer.data.server).toBe('srv');
    expect(answer.data.config.apps[0]).toMatchObject({name: 'api', env: {LOG_LEVEL: '(hidden)', API_TOKEN: '(hidden)'}, secrets: {DATABASE_URL: {provider: 'vm', key: 'DATABASE_URL'}}});
    expect(answer.data.history).toEqual([{time: '2026-12-01T10:00:00.000Z', action: 'deploy app', resource: 'App/api', ok: true,
      by: {user: 'op', host: 'laptop'}, image: 'registry.example.com/api@sha256:1'}]);
    expect(answer.data.lock).toEqual({locked: true, holders: [{operation: 'deploy app', operator: 'op', host: 'laptop', createdAt: '2026-12-01T10:00:00Z'}]});
    for (const hidden of [secret, token, 'p%40ss-w0rd-long', 'grafana-admin', 'PRIVATE KEY', 'visible-plain-value', 'config-token', 'ffffffff'])
      expect(answer.raw).not.toContain(hidden);
  });

  test('a link, a writable file or another owner of the VM is refused', async () => {
    const at = join(vm.root, `control/revisions/${revision}`), file = join(at, 'snapshot.json');
    await chmod(file, 0o666);
    expect((await state()).error?.code).toBe('refused');
    await rm(file);
    await Bun.write(join(vm.dir, 'elsewhere.json'), 'root:x:0:0');
    await symlink(join(vm.dir, 'elsewhere.json'), file);
    const linked = await state();
    expect(linked.error?.code).toBe('refused');
    expect(linked.raw).not.toContain('root:x');
    await rm(file);
    await vm.snapshot(snapshot());
    const current = join(vm.root, 'control/current');
    await rm(current);
    await symlink(`../../${vm.dir}`, current);
    expect((await state()).error?.code).toBe('refused');
    await vm.snapshot(snapshot());
    await vm.put('edge/owner', 'other\n');
    expect((await state()).error?.code).toBe('refused');
    await vm.put('edge/owner', 'srv\n');
    expect((await state()).ok).toBe(true);
  });

  test('a moved server answers nothing but where it went', async () => {
    await vm.put('edge/owner', 'srv:moved\n');
    expect((await state()).error).toEqual({code: 'moved', message: expect.stringContaining('moved')});
    await vm.put('edge/owner', 'srv\n');
    await vm.snapshot({...snapshot(), moved: {id: 'x', at: 'y', to: {ssh: {kind: 'ssh', host: 'new.example', user: 'root'}}}});
    for (const op of ['state', 'pods', 'doctor']) expect((await vm.ask({v: 1, op})).error).toEqual({code: 'moved', message: expect.stringContaining('new.example')});
    await vm.snapshot(snapshot());
  });
});

describe('containers', () => {
  const list = [
    {name: 'two-srv-api-blue', labels: owned},
    {name: 'adopted-web', labels: owned},
    {name: 'two-other-api-blue', labels: {'io.2server.owner': 'other', 'io.2server.app': 'api'}},
    {name: 'forged', imageId: 'sha256:forged', labels: owned},
    {name: 'unknown-image', imageId: 'sha256:gone', labels: owned},
    {name: 'unrelated'},
  ];
  test('only those this server labelled; a label the image declares proves nothing', async () => {
    await vm.containers(list.map(c => ({...c, logs: `log of ${c.name}\n`, env: ['API_TOKEN=' + token]})), {'sha256:forged': {'io.2server.owner': 'srv'}});
    const pods = await vm.ask({v: 1, op: 'pods'});
    expect(pods.data.rows.map((r: any) => r.name)).toEqual(['adopted-web', 'two-srv-api-blue']);
    expect(pods.raw).not.toContain(token);
    expect(Object.keys(pods.data.rows[0]).sort()).toEqual(['app', 'id', 'image', 'name', 'status']);
    expect((await vm.ask({v: 1, op: 'logs', pod: 'adopted-web', tail: 5})).data.output).toBe('log of adopted-web\n');
    for (const pod of ['two-other-api-blue', 'forged', 'unknown-image', 'unrelated', 'missing', 'cccccccccccc']) {
      const answer = await vm.ask({v: 1, op: 'logs', pod, tail: 5});
      expect([pod, answer.error?.code]).toEqual([pod, 'not_found']);
      expect(answer.raw).not.toContain('log of');
    }
  }, 20_000);
  test('an App is read from the release records, with a fixed command and no environment', async () => {
    await running('one\ntwo\n');
    const answer = await logs({since: '2h', tail: 2000});
    expect(answer.data).toEqual({output: 'one\ntwo\n', containers: ['two-srv-api-blue']});
    const calls = await vm.calls();
    expect(calls.find(c => c.argv[0] === 'logs')!.argv).toEqual(['logs', '--tail', '2000', '--since', '7200s', '--', 'c'.repeat(63) + '0']);
    for (const call of calls) expect(call.env).toEqual(['HOME', 'LC_ALL', 'PATH']);
    expect((await vm.ask({v: 1, op: 'logs', app: 'web', tail: 1})).error?.code).toBe('not_found');
    // A link in the records is not followed.
    await rm(join(vm.root, 'apps/api/current'));
    await symlink(join(vm.root, 'edge/owner'), join(vm.root, 'apps/api/current'));
    expect((await logs()).error?.code).toBe('refused');
    await rm(join(vm.root, 'apps/api/current'));
  });
  test('a large log is cut at a line, from the end', async () => {
    await running(`${'first '.repeat(50)}\n${`${'x'.repeat(1023)}\n`.repeat(5000)}last line\n`);
    const answer = await logs({tail: 2000});
    expect(answer.data.truncated).toBe(true);
    expect(answer.data.output.startsWith('x'.repeat(1023))).toBe(true);
    expect(answer.data.output.endsWith('last line\n')).toBe(true);
    expect(Buffer.byteLength(answer.raw)).toBeLessThan(2 * 1024 * 1024);
  }, 20_000);
});

describe('redaction', () => {
  test('values of the snapshot and of running containers, in the shapes programs print', async () => {
    const b64 = Buffer.from(secret).toString('base64');
    const shapes = [secret, b64, b64.replace(/=+$/, ''), Buffer.from(secret).toString('base64url'), encodeURIComponent(secret), encodeURI(secret),
      new URLSearchParams({k: secret}).toString().slice(2), JSON.stringify(secret).slice(1, -1), JSON.stringify(JSON.stringify(secret)).slice(3, -3),
      secret.replaceAll('/', '\\/'), Buffer.from(secret).toString('hex'), Buffer.from(`admin:${secret}`).toString('base64'),
      token, dbUrl, 'p%40ss-w0rd-long', 'p@ss-w0rd-long', 'grafana-admin-pass-77', `\u001b[31m${token.slice(0, 7)}\u001b[0m${token.slice(7)}`,
      `${token.slice(0, 5)}\u0000${token.slice(5)}`];
    await running(shapes.map((shape, i) => `line${i} <${shape}>`).join('\n') + '\n');
    const output: string = (await logs()).data.output;
    const lines = output.trim().split('\n');
    expect(lines).toHaveLength(shapes.length);
    lines.forEach((line, i) => expect([i, line]).toEqual([i, expect.stringContaining('[redacted]')]));
    for (const piece of ['S3cr3t', 'odd', token.slice(5, 20), 'w0rd', 'grafana-admin', Buffer.from(secret).toString('base64').slice(4, 24)])
      expect(output).not.toContain(piece);
  });
  test('a value split where the output arrives in pieces, and a long part of one', async () => {
    // Docker writes 16 KB at a time: the value starts 10 bytes before the cut.
    const filler = 'y'.repeat(16384 - 10);
    await running(`${filler}${token}\nprefix ${token.slice(0, 20)} only\nsuffix ${token.slice(-18)}\n`);
    const output: string = (await logs()).data.output;
    expect(output).not.toContain(token.slice(0, 12));
    expect(output).toContain('prefix [redacted] only\n');
    expect(output).toContain('suffix [redacted]\n');
  });
  test('patterns for values the server does not know', async () => {
    const text = await vm.redact([], [
      'Authorization: Bearer abcdef123456', 'redis://:hunter2hunter@cache:6379', 'DB_PASSWORD=hunter2hunter next', '{"apiToken": "hunter2hunter"}',
      '-----BEGIN RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEA', '-----END RSA PRIVATE KEY-----', 'AGE-SECRET-KEY-1QQQQQQQQ',
    ].join('\n'));
    for (const hidden of ['abcdef123456', 'hunter2', 'MIIEow', 'QQQQ']) expect(text).not.toContain(hidden);
  });
  test('values under 4 characters and words the patterns look for are left alone', async () => {
    expect(await vm.redact(['ab1', 'x', '', 'password', 'Bearer'], 'ab1 x password: Bearer')).toBe('ab1 x password: Bearer');
  });
  test('text made to be slow to scan is answered in time', async () => {
    const hostile = ['password'.repeat(20000), '://'.repeat(50000), `://${':'.repeat(200000)}`, 'Bearer '.repeat(20000),
      '"password'.repeat(20000), 'token="'.repeat(20000), '-----BEGIN PRIVATE KEY-----'.repeat(3000), 'A'.repeat(200000), '\\'.repeat(100000)].join('\n');
    const started = Date.now();
    await vm.redact([secret, token], hostile);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 20_000);
});

describe('doctor', () => {
  test('the report is redacted and reused for a minute', async () => {
    await vm.containers([]);
    await vm.put('access/doctor.py', `import json, os
with open(os.path.dirname(os.path.abspath(__file__)) + '/runs', 'a') as handle:
    handle.write('.')
print(json.dumps({'server':'srv','checkedAt':'2026-12-01T00:00:00Z','healthy':False,'checked':['app'],'unchecked':[{'id':'disk','reason':'saw ${token}'}],
  'findings':[{'id':'app','severity':'warning','subject':'api','summary':'log says ${dbUrl}','fix':'2srv app api logs'}]}))
`);
    await rm(join(vm.root, 'access/doctor.json'), {force: true});
    const first = await vm.ask({v: 1, op: 'doctor'});
    expect(first.data.findings[0].fix).toBe('2srv app api logs');
    expect(first.raw).not.toContain('w0rd');
    expect(first.digest).toBe(vm.files.digest);
    expect((await vm.ask({v: 1, op: 'doctor'})).data).toEqual(first.data);
    expect(await Bun.file(join(vm.root, 'access/runs')).text()).toBe('.');
  });
});
