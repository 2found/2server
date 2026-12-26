import { expect,test } from 'bun:test';
import { configSchema } from '../src/modules/config/application/config';
import { agentName,historyEntries,historyTarget,trimHistory,withRecord,type HistoryRecord } from '../src/modules/control/domain/history';
import { mergeControl } from '../src/modules/control/domain/merge';
import { statePath } from '../src/modules/control/domain/state';

const at = (i: number) => new Date(Date.UTC(2020, 0, 1, 0, i)).toISOString();
const state = (count: number, pad = '') => Object.fromEntries(Array.from({length: count}, (_, i) =>
  [`deployments/${String(i).padStart(3, '0')}.json`, JSON.stringify({appliedAt: at(i), pad})]));
const kept = (rows: Record<string, string>) => Object.values(rows).map(text => JSON.parse(text).appliedAt).sort();

test('history keeps the newest 50, by appliedAt, and leaves other state alone', () => {
  const rows = {...state(60), 'compose/api/template.json': 'x'};
  trimHistory(rows);
  expect(Object.keys(rows)).toHaveLength(51);
  const times = Object.entries(rows).filter(([path]) => path.startsWith('deployments/')).map(([, text]) => JSON.parse(text).appliedAt).sort();
  expect([times[0], times.at(-1)]).toEqual([at(10), at(59)]);
});

test('the oldest records go first when together they pass 2 MiB; the newest always stays', () => {
  const rows = state(10, 'x'.repeat(300 * 1024));
  trimHistory(rows);
  expect(kept(rows)).toEqual([4, 5, 6, 7, 8, 9].map(at));
  expect(Object.values(rows).join('').length).toBeLessThan(2 * 1024 * 1024);
  const one = state(1, 'x'.repeat(3 * 1024 * 1024));
  trimHistory(one);
  expect(Object.keys(one)).toHaveLength(1);
});

test('merge applies the same bounds to records that arrived from other sessions', () => {
  const config = configSchema.parse({version: 1, name: 'test', ssh: {kind: 'ssh', host: 'vm.example', user: 'ops'}, edge: {mode: 'managed'}});
  const base = {config, env: {}, state: state(50)};
  const next = {...base, state: {...base.state, 'deployments/mine.json': JSON.stringify({appliedAt: at(100)})}};
  const current = {...base, state: {...base.state, 'deployments/theirs.json': JSON.stringify({appliedAt: at(99)})}};
  const merged = mergeControl(base, next, current).state;
  expect(Object.keys(merged)).toHaveLength(50);
  expect(kept(merged).slice(-2)).toEqual([at(99), at(100)]);
  expect(kept(merged)[0]).toBe(at(2));
});

test('a record is a state file an older CLI accepts, and one that is too large loses its configuration', () => {
  const record: HistoryRecord = {action: 'deploy', resource: 'App/api', ok: true, appliedAt: at(1), by: {user: 'u', host: 'h'},
    appliedConfig: {blob: 'x'.repeat(300 * 1024)}, document: {kind: 'App', metadata: {name: 'api'}, spec: {blob: 'y'}}};
  const [[path, text]] = Object.entries(withRecord({}, record)) as [[string, string]];
  expect(statePath.safeParse(path).success).toBe(true);
  expect(text.length).toBeLessThan(2000);
  // Purge of an App finds its records by the document.
  expect(JSON.parse(text)).toEqual({action: 'deploy', resource: 'App/api', ok: true, appliedAt: at(1), by: {user: 'u', host: 'h'}, document: {kind: 'App', metadata: {name: 'api'}}});
});

test('entries show only known fields, printable, with records of an older CLI', () => {
  const rows = historyEntries({
    'deployments/old.json': JSON.stringify({appliedAt: at(1), appliedConfig: {env: {A: 'value'}}, document: {kind: 'Extension', template: 'redis', metadata: {name: 'cache'}}, resolvedImage: 'redis@sha256:1'}),
    'deployments/new.json': JSON.stringify({action: 'deploy\x1b[31m', resource: 'App/api', ok: false, code: 'E_FAILED', appliedAt: at(2), by: {user: 'u\nroot', host: 'h', agent: 'a'}, requestedImage: 'api:next', resolvedImage: 'api:old', env: 'value'}),
    'deployments/torn.json': '{', 'certificates/api/pair.json': '{}',
  });
  expect(rows).toEqual([
    {time: at(2), action: 'deploy[31m', resource: 'App/api', ok: false, code: 'E_FAILED', by: {user: 'uroot', host: 'h', agent: 'a'}, image: 'api:next'},
    {time: at(1), action: null, resource: 'App/cache', ok: true, by: null, image: 'redis@sha256:1'},
  ]);
});

test('who: the declared actor, else a known marker; a malformed name is ignored', () => {
  expect(agentName({TWO_SERVER_ACTOR: 'ci.release_2', CLAUDECODE: '1'})).toBe('ci.release_2');
  for (const bad of ['Bad Name', '-x', 'x'.repeat(65), 'a\nb', '']) expect(agentName({TWO_SERVER_ACTOR: bad})).toBeUndefined();
  expect(agentName({TWO_SERVER_ACTOR: 'NOPE', CLAUDECODE: '1'})).toBe('claude-code');
  expect(agentName({GITHUB_ACTIONS: 'true'})).toBe('github-actions');
  expect(agentName({GITHUB_ACTIONS: 'false', CLAUDECODE: '0'})).toBeUndefined();
});

test('action and resource come from the label of the lock', () => {
  for (const [rest, label, action, resource] of [
    [['file-action'], 'deploy App/api', 'deploy', 'App/api'],
    [['file-action'], 'apply SootSource/team_docs', 'apply', 'SootSource/team_docs'],
    [['delete', 'pod', 'two-srv-api-blue'], 'delete Pod/two-srv-api-blue', 'delete', 'Pod/two-srv-api-blue'],
    [['app-action', 'db', 'backup'], 'app db backup', 'app backup', 'App/db'],
    [['secret', 'set', '--app', 'api', '--env-file', 'x'], 'secret set', 'secret set', 'App/api'],
    [['secret', 'set'], 'secret set', 'secret set', 'server'],
    [['server', 'env'], 'server env', 'server env', 'server'],
    [['backup', 'postgres'], 'backup postgres', 'backup postgres', 'server'],
  ] as const) expect(historyTarget([...rest], label)).toEqual({action, resource});
});
