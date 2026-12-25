import { afterAll,beforeAll,describe,expect,spyOn,test } from 'bun:test';
import { chmod,mkdtemp,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emitError,setJson } from '../src/shared/cli/output';
import { isTransportError } from '../src/shared/infrastructure/causes';
import { CommandError,connectionLost,hold,run } from '../src/shared/infrastructure/process';
import { failureTail,maxTailBytes,redact,registerEnv,registerSecrets } from '../src/shared/infrastructure/redact';
import { setVmSecrets } from '../src/shared/infrastructure/vm-secrets';
import type { Config } from '../src/modules/config/application/config';

// Made up for the test; not credentials of anything.
const secret = 'S3cr3t-value/with+odd="chars"';
const token = 'cf_0123456789abcdefTOKEN';
const databaseUrl = 'postgres://app:p4ss-w0rd@db.internal:5432/app';
const privateKey = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU\nQyNTUxOQAAACDfake\n-----END OPENSSH PRIVATE KEY-----';
const encodings = (value: string) => [value, Buffer.from(value).toString('base64'), Buffer.from(value).toString('base64url'), encodeURIComponent(value)];
const leaked = (text: string) => [...encodings(secret), ...encodings(token), 'p4ss-w0rd', 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmU', 'QyNTUxOQAAACDfake']
  .filter(form => text.includes(form));

let dir: string;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'two-redact-')); });
afterAll(async () => { setJson(false); await rm(dir, {recursive: true, force: true}); });

// A stand-in for a real tool: it prints the given text to stderr and exits.
async function tool(name: string, stderr: string, exit = 1, stdout = ''): Promise<string> {
  const file = join(dir, name), err = join(dir, `${name}.stderr`), out = join(dir, `${name}.stdout`);
  await writeFile(err, stderr);
  await writeFile(out, stdout);
  await writeFile(file, `#!/bin/sh\ncat '${out}'\ncat '${err}' >&2\nexit ${exit}\n`);
  await chmod(file, 0o700);
  return file;
}
const failure = async (args: string[]) => run(args).then(() => { throw new Error('did not fail'); }, (e: CommandError) => e);

const noisy = () => [`env TOKEN=${token}`, `database ${databaseUrl}`, privateKey,
  ...encodings(secret).map(form => `value ${form}`), ...encodings(token).map(form => `seen ${form}`),
  `curl -H 'Authorization: Bearer ${token}'`].join('\n');

describe('redaction', () => {
  beforeAll(() => registerSecrets([secret, token]));

  test('every known value, key block, credential URL and password assignment is hidden', () => {
    expect(leaked(redact(noisy()))).toEqual([]);
    // Patterns work without the value being known.
    for (const [text, hidden] of [
      ['Bearer abc.def.ghi', 'abc.def'], ['PGPASSWORD=hunter22 psql', 'hunter22'], ['api_key="zzz-999"', 'zzz-999'],
      ['{"client_secret": "qqq-111"}', 'qqq-111'], ['  password: swordfish', 'swordfish'], ['https://ghp_123@github.com/x', 'ghp_123'],
      ['redis://:pa/ss@cache:6379', 'pa/ss'], ['-----BEGIN RSA PRIVATE KEY-----\nMIIEow', 'MIIEow'], ['MIIEow\n-----END RSA PRIVATE KEY-----', 'MIIEow'],
    ] as const) expect(redact(text)).not.toContain(hidden);
    expect(redact('Permission denied (publickey,password).')).toBe('Permission denied (publickey,password).');
  });

  test('values under 4 characters are not registered', () => {
    registerSecrets(['on', 'web']);
    expect(redact('web is on')).toBe('web is on');
  });

  test('the tail is the last 20 lines and at most 4 KiB, redacted before the cut', () => {
    const lines = Array.from({length: 60}, (_, i) => `line ${i}`);
    expect(failureTail(lines.join('\n')).split('\n')).toEqual(lines.slice(-20));
    const long = `${'x'.repeat(8000)} ${token} ${'y'.repeat(4090)}`;
    const tail = failureTail(long);
    expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(maxTailBytes);
    expect(tail).not.toContain(token.slice(-6));
  });

  test('VM secrets are registered when a session loads them', () => {
    setVmSecrets({api: {API_KEY: 'vm-held-value-1234'}});
    setVmSecrets();
    expect(redact('got vm-held-value-1234')).toBe('got [redacted]');
  });

  test('a failing tool keeps its cause and loses its secrets, in text and JSON', async () => {
    for (const name of ['ssh', 'terraform', 'docker', 'gcloud']) {
      const error = await failure([await tool(name, `${noisy()}\nthe real cause is a full disk\n`)]);
      expect(error.message).toContain('the real cause is a full disk');
      expect(leaked(error.message)).toEqual([]);
      for (const json of [false, true]) {
        const printed: string[] = [];
        const spies = (['log', 'error'] as const).map(s => spyOn(console, s).mockImplementation((line: unknown) => { printed.push(String(line)); }));
        setJson(json);
        try { emitError('deploy', error); } finally { setJson(false); spies.forEach(s => s.mockRestore()); }
        expect(printed.join('\n')).toContain('full disk');
        expect(leaked(printed.join('\n'))).toEqual([]);
      }
    }
  });

  test('stdout of a failed tool never reaches the error', async () => {
    const error = await failure([await tool('aws', 'AccessDenied', 1, `value ${token}`)]);
    expect(error.message).toBe('aws failed (exit 1):\nAccessDenied');
  });
});

describe('real causes', () => {
  const at = 'deploy@203.0.113.10';
  const causes = [
    ['ssh', 255, `${at}: Permission denied (publickey).`, 'E_SSH_AUTH', `${at} refused the key: Permission denied (publickey).`],
    ['ssh', 255, 'Host key verification failed.', 'E_SSH_HOST_KEY', `${at}: Host key verification failed`],
    ['ssh', 255, 'ssh: connect to host 203.0.113.10 port 22: Connection refused', 'E_SSH_UNREACHABLE', `cannot reach ${at}`],
    ['ssh', 255, 'ssh: connect to host 203.0.113.10 port 22: Operation timed out', 'E_SSH_UNREACHABLE', `cannot reach ${at}`],
    ['ssh', 255, 'ssh: connect to host 203.0.113.10 port 22: No route to host', 'E_SSH_UNREACHABLE', `cannot reach ${at}`],
    ['ssh', 1, 'sudo: a password is required', 'E_SUDO', 'deploy has no passwordless sudo on 203.0.113.10: sudo: a password is required'],
    // A script on the VM that cannot connect somewhere is not an SSH problem.
    ['ssh', 1, 'curl: (7) Connection refused', 'E_FAILED', 'ssh failed (exit 1)'],
    ['ssh', 1, 'Candidate failed health check; restoring previous generation', 'E_ROLLOUT_UNHEALTHY', 'Candidate failed health check'],
    ['gcloud', 1, 'ERROR: (gcloud.compute.instances.describe) Reauthentication failed. cannot prompt during non-interactive execution.', 'E_CLOUD_AUTH', 'gcloud is not logged in'],
  ] as const;

  test('are told apart by their stderr and exit status', async () => {
    for (const [name, exit, stderr, code, message] of causes) {
      const file = await tool(name, `${stderr}\n`, exit);
      const error = await failure([file, at, 'sudo -n bash -se']);
      expect([error.code, error.message.includes(message)]).toEqual([code, true]);
      expect(connectionLost(error)).toBe(exit === 255);
      expect(isTransportError(error)).toBe(['E_SSH_AUTH', 'E_SSH_HOST_KEY', 'E_SSH_UNREACHABLE', 'E_SUDO', 'E_CLOUD_AUTH'].includes(code));
    }
  });

  test('Terraform shows its first Error block only', async () => {
    const file = await tool('terraform', `Planning...\n╷\n│ Warning: something old\n╵\n╷\n│ Error: Error creating instance: quota 'CPUS' exceeded. Limit: 8.0 in region us-central1.\n│ \n│   with google_compute_instance.vm,\n╵\n╷\n│ Error: second\n╵\n`);
    const error = await failure([file, 'apply']);
    expect([error.code, error.options.exit, error.message]).toEqual(['E_TERRAFORM', 1,
      "Error: Error creating instance: quota 'CPUS' exceeded. Limit: 8.0 in region us-central1.\n  with google_compute_instance.vm,"]);
  });

  test('a held SSH command reports why it never answered', async () => {
    const file = await tool('ssh', 'Host key verification failed.\n', 255);
    const spawn = Bun.spawn;
    Bun.spawn = ((argv: string[], options: object) => spawn([file, ...argv.slice(1)], options)) as typeof Bun.spawn;
    try {
      const c = {ssh: {kind: 'ssh', host: 'vm.example', user: 'ops', port: 22}} as Config;
      await expect(hold(c, 'echo ready')).rejects.toMatchObject({code: 'E_SSH_HOST_KEY'});
    } finally { Bun.spawn = spawn; }
  });
});

describe('what registration leaves recognisable', () => {
  test('a registered word that a pattern looks for does not hide the pattern', () => {
    registerSecrets(['Bearer', 'password', 'secret', 'token']);
    for (const [text, hidden] of [['Authorization: Bearer abc.def.ghi', 'abc.def'], ['db_password=hunter22xyz', 'hunter22xyz'], ['{"client_secret": "qqq-111"}', 'qqq-111']] as const)
      expect(redact(text)).not.toContain(hidden);
  });

  test('a dollar written twice by Compose is still the same value', () => {
    registerSecrets(['pa$word$123']);
    expect(redact('interpolated pa$$word$$123')).toBe('interpolated [redacted]');
  });

  test('a whole environment hides its secrets and keeps host names readable', () => {
    setVmSecrets({web: {DB_HOST: 'postgres-main', NODE_ENV: 'production', DB_PASSWORD: 'kept-out-77', REPORT_URL: 'https://u:p@sink.internal/x'}}, ['web']);
    setVmSecrets();
    const out = redact('cannot reach postgres-main in production with kept-out-77 via https://u:p@sink.internal/x');
    expect(out).toContain('postgres-main in production');
    for (const hidden of ['kept-out-77', 'u:p@']) expect(out).not.toContain(hidden);
  });

  test('one registered key does not uncover the body of another', () => {
    const pem = (body: string) => `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;
    registerSecrets([pem('MIIEfirstkeybody')]);
    expect(failureTail(`boom\n${pem('MIIEotherkeybody')}\n${pem('MIIEfirstkeybody')}`)).toBe('boom\n[private key]\n[redacted]');
  });

  test('an environment names its secrets in many ways; a path to one stays readable', () => {
    registerEnv({SMTP_PASS: 'smtp-value-1', MYSQL_PWD: 'mysql-value-2', JWT_KEY: 'jwt-value-3', PWD: '/srv/project', DB_PASSWORD_FILE: '/run/secrets/db', CACHE: 'redis://:cache-value-4@cache'});
    const out = redact('smtp-value-1 mysql-value-2 jwt-value-3 /srv/project /run/secrets/db redis://:cache-value-4@cache');
    for (const hidden of ['smtp-value-1', 'mysql-value-2', 'jwt-value-3', 'cache-value-4']) expect(out).not.toContain(hidden);
    expect(out).toContain('/srv/project /run/secrets/db');
  });

  test('long runs of blanks or backslashes do not hang the report', () => {
    const began = performance.now();
    expect(failureTail(`${'\n'.repeat(20_000)}${' '.repeat(80_000)}\nthe cause`)).toBe('the cause');
    registerSecrets(['a\\\\\\\\b"c$d/e']);
    redact('\\'.repeat(200_000)); redact('\\"'.repeat(100_000));
    failureTail(`| ${'\\'.repeat(200_000)}`); failureTail(`| ${'\\u'.repeat(100_000)}`);
    expect(performance.now() - began).toBeLessThan(2000);
  });

  test('a quoted log line is shortened after redaction, never through a secret', () => {
    const token = 'tok_0123456789abcdefghijklmnopqrstu', odd = 'p"w\\x9-long';
    registerSecrets([token, odd]);
    for (const before of [250, 266, 290, 299, 310]) {
      const out = failureTail(`| ${'x'.repeat(before)}${token}${token}`);
      expect(out).not.toContain('tok_');
      expect(out.length).toBeLessThanOrEqual(300);
    }
    const quoted = JSON.stringify(odd).slice(1, -1);
    for (const text of [quoted, quoted.replaceAll('\\', '\\\\'), JSON.stringify(JSON.stringify({p: odd})), odd.replaceAll('"', '\\\\"')])
      expect(redact(text)).not.toContain('x9-long');
  });

  test('an App log line hides every part of a secret, in any escaping', () => {
    const pass = 'Zk7Qw9Lm2Xc4', go = 'Pa&ss<45ff22988fcc>&end', token = 'tkn4_Hq8Rn3Vb6Yt1Gs5Jd0', lines = 'first-line-41\\nsecond-line-52';
    registerSecrets([go, token, lines, 'pä55-wörd-9', `postgres://shop:${pass}@db.internal:5432/orders`, 'https://hooks.example.test/T0AA/B1BB/hook9Zx8Cv7']);
    const u = (s: string) => s.replace(/[&<>äö]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    const shown = (...log: string[]) => failureTail(['Candidate failed health check', ...log.map(l => `| ${l}`)].join('\n'));
    for (const [line, secret] of [[`{"db":"${u(go)}"}`, '45ff22988fcc'], [JSON.stringify(`{"db":"${u(go)}"}`), '45ff22988fcc'], [`"${u('pä55-wörd-9')}"`, '55-w'],
      [`${token.slice(2)} after`, 'Hq8Rn3Vb'], ['first-line-41', 'first-line'], ['second-line-52', 'second-line'], [`{ host: 'db', pw: '${pass}' }`, 'Zk7Q'],
      [token.toUpperCase(), 'HQ8RN3VB'], [Buffer.from(token).toString('hex'), Buffer.from('Hq8Rn3Vb').toString('hex')], ['got hook9Zx8Cv7', '9Zx8'],
      [`{"auth":"${Buffer.from(`bot:${token}`).toString('base64')}"}`, Buffer.from(`bot:${token}`).toString('base64').slice(4, 20)]] as const) {
      const out = shown(line);
      expect(out).not.toContain(secret);
      expect(out).toContain('[redacted]');
      expect(out).toStartWith('Candidate failed health check\n');
    }
    // What is not secret in a connection URL stays: it is the cause.
    const cause = 'connect to postgres at db.internal:5432 as shop, database orders: refused';
    expect(shown(cause)).toContain(cause);
  });
  test('a private key in the log does not hide the cause beside it', () => {
    const body = Array.from({length: 4}, (_, i) => `MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us${'aBcD'[i]}/x+`), end = 'c2hvcnQ=';
    const begin = '-----BEGIN PRIVATE KEY-----', stop = '-----END PRIVATE KEY-----', state = 'container exited, exit code 3, restarts 2', cause = 'KeyError: DATABASE_HOST is not set';
    for (const log of [[begin, ...body, end, stop], [...body, end, stop], [begin, ...body], body, [`{"key":"${[begin, ...body, end, stop].join('\\n')}"}`]]) {
      const out = failureTail(['Candidate failed health check', ...[state, ...log, cause].map(l => `| ${l}`)].join('\n'));
      expect(out).toContain(`Candidate failed health check\n| ${state}\n`);
      expect(out).toEndWith(`| ${cause}`);
      expect(out).toContain('[private key]');
      expect(out).not.toMatch(/MIIEv|c2hvcnQ/);
    }
  });
});
