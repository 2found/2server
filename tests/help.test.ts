import { afterAll,beforeAll,describe,expect,test } from 'bun:test';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandLabel,commands,helpLines } from '../src/cli/commands';
import { closest } from '../src/shared/domain/codes';
import pkg from '../package.json';

const cli = new URL('../src/cli.ts', import.meta.url).pathname;
let dir: string;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'two-help-')); });
afterAll(() => rm(dir, {recursive: true, force: true}));

// The real entry point, with nothing on PATH: help never reaches a tool.
async function ask(...args: string[]) {
  const p = Bun.spawn([process.execPath, '--no-env-file', cli, ...args], {cwd: dir, env: {HOME: dir, PATH: dir}, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe'});
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return {code, out, err};
}

describe('version and help', () => {
  test('--version, -v and version print the package version', async () => {
    for (const flag of ['--version', '-v', 'version']) expect(await ask(flag)).toEqual({code: 0, out: `${pkg.version}\n`, err: ''});
    expect(JSON.parse((await ask('--version', '--json')).out)).toMatchObject({ok: true, command: 'version', data: {version: pkg.version}});
  });

  test('every command has help, and asking for it runs nothing', async () => {
    for (const command of commands) expect(helpLines(command.path)![0]).toBeString();
    for (const args of [['deploy', '--help'], ['deploy', '-f', 'missing.yaml', '--apply', '--help'], ['help', 'deploy']]) {
      const {code, out, err} = await ask(...args);
      expect([code, err]).toEqual([0, '']);
      expect(out.split('\n').slice(0, 3)).toEqual([
        'Release one App, template App or Domain from its file.',
        '  2srv deploy -f FILE [--ssh user@host | --connection FILE] [--image IMAGE@DIGEST] [--apply] [--json]',
        'Without --apply it prints the plan. See also: plan, validate, app NAME rollback.',
      ]);
    }
    for (const [args, expected] of [
      [['server', '--help'], '2srv server move --to FILE'], [['server', 'move', '--help'], '2srv server move status'],
      [['server', 'move', 'rollback', '-h'], '2srv server move rollback'], [['node', 'add', '--help'], '2srv node add NAME --to FILE'],
      [['app', 'api', '--help'], '2srv app NAME <template command>'], [['apps', 'get', '-h'], '2srv get <app|pod|'],
      [['get', 'app', 'api', '--help'], '2srv get <app|pod|'],
    ] as const) {
      const {code, out} = await ask(...args);
      expect([code, out.includes(expected)]).toEqual([0, true]);
    }
    expect((await ask('--help')).out).toContain('Use 2srv (2server is a compatibility alias).');
    expect((await ask()).out).toContain('COMMAND --help shows one command.');
    expect(JSON.parse((await ask('node', 'status', '--help', '--json')).out).data.usage).toContain('  2srv node status [NAME] [--json]');
  });
});

describe('typos', () => {
  test('an unknown command, subcommand or resource names the closest ones and exits 2', async () => {
    for (const [args, message] of [
      [['depoly', '-f', 'api.yaml'], 'depoly. Did you mean: deploy'],
      [['validat'], 'validat. Did you mean: validate?'],
      [['server', 'moev'], 'server moev. Did you mean: server move?'],
      [['server', 'move', 'stauts'], 'server move stauts. Did you mean: server move status?'],
      [['node', 'lst'], 'node lst. Did you mean: node list?'],
      [['secret', 'lsit'], 'secret lsit. Did you mean: secret list'],
      [['get', 'aps'], 'resource aps. Did you mean: app, apps'],
      [['app-actoin'], 'app-actoin.'],
    ] as const) {
      const {code, out, err} = await ask(...args);
      expect([code, out]).toEqual([2, '']);
      expect(err).toStartWith(`E_UNKNOWN_COMMAND: ${message}`);
    }
    const json = await ask('depoly', '-f', 'api.yaml', '--json');
    expect([json.code, json.err]).toEqual([2, '']);
    expect(JSON.parse(json.out)).toMatchObject({ok: false, command: 'depoly', error: {code: 'E_UNKNOWN_COMMAND', retryable: false}});
  });

  test('a wrong option is named, also one of the connection', async () => {
    for (const [args, message] of [
      [['deploy', '-f', 'api.yaml', '--imgae', 'x'], 'unknown option --imgae'],
      [['get'], 'get needs a resource, or a file with -f'],
      [['get', 'app', '--ssh', 'root@127.0.0.1:1'], '--ssh is not valid'],
      [['get', 'app', '--ssh', 'root@vm.example', '--port', 'x'], '--port is not valid'],
    ] as const) {
      const {code, out, err} = await ask(...args);
      expect([code, out]).toEqual([2, '']);
      expect(err).toStartWith(`E_USAGE: ${message}`);
    }
    expect((await ask('get-log', '--help')).out).toStartWith('Print recent container or VM logs.');
  });

  test('an unknown template lists the templates and the closest one', async () => {
    for (const args of [['init', 'app', 'cache', '--template', 'reddis', '-o', 'cache.yaml'], ['init', 'extension', 'reddis', '-o', 'cache.yaml']]) {
      const {code, err} = await ask(...args);
      expect(code).toBe(2);
      expect(err).toContain('E_UNKNOWN_TEMPLATE: reddis. Did you mean: redis');
      expect(err).toMatch(/Templates: .*postgres.*redis/);
    }
    expect(await Bun.file(join(dir, 'cache.yaml')).exists()).toBe(false);
  });

  test('an unknown option is a usage error, not a missing file', async () => {
    for (const args of [['--verson'], ['validate', '-f', 'a.yaml', '--aply'], ['server', 'status-of']]) {
      const {code, err} = await ask(...args);
      expect([code, err.includes('ENOENT')]).toEqual([2, false]);
    }
  });

  test('only names within two edits are offered', () => {
    expect(closest('depoly', ['deploy', 'delete', 'plan'])).toEqual(['deploy']);
    expect(closest('zzz', ['deploy'])).toEqual([]);
    // A two letter word must not "mean" every other two letter word.
    expect(closest('ab', ['cd'])).toEqual([]);
  });

  test('the envelope name never takes a flag or its value', () => {
    expect(commandLabel(['get', 'app', 'api', '--ssh', 'a@b'])).toBe('get app');
    expect(commandLabel(['app', 'get'])).toBe('get app');
    expect(commandLabel(['node', 'add', 'vm-a', '--to', 'x.json'])).toBe('node add');
    expect(commandLabel(['server', 'maintenance', 'on', '--domains', 'web'])).toBe('server maintenance on');
    expect(commandLabel(['--version'])).toBe('--version');
  });
});
