// What the plan id covers, per kind of source file: the file command with its
// session and effects replaced, so that one input can change between the plan
// and the deploy.
import { afterEach,beforeEach,expect,test } from 'bun:test';
import { mkdtemp,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema,type Config } from '../src/modules/config/application/config';
import { fileCommand,fileOperations } from '../src/modules/source/cli/command';
import { extensionTemplate } from '../src/modules/source/application/templates';
import { canonical,planId } from '../src/modules/source/domain/plan-id';
import { zoneOperations } from '../src/modules/zones/application/reconcile';
import { zoneSchema } from '../src/modules/zones/domain/schema';
import { setSessionState } from '../src/shared/infrastructure/operator-state';
import { setVmSecrets } from '../src/shared/infrastructure/vm-secrets';

const original = {...fileOperations}, zoneOriginal = {...zoneOperations};
const image = 'registry.example.com/api@sha256:' + 'a'.repeat(64);
const domain = {name: 'api', zone: 'example.com', hosts: ['api.example.com'], upstream: {kind: 'import', name: 'up_two_api'}};
const app = {apiVersion: '2server.app/v1', kind: 'App', metadata: {name: 'api'}, spec: {image, port: 8080, memoryMb: 128, cpus: 1}, domains: [domain]};
const base = configSchema.parse({version: 1, name: 'server', ssh: {kind: 'ssh', host: 'host.example', user: 'operator'}, edge: {mode: 'managed'}});
const conn = ['--ssh', 'operator@vm'];
let recorded: Record<string, any>;
let dir: string, server: string, effects: string[], dns: string, duringLockWait: (() => Promise<void>) | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'two-approval-'));
  server = join(dir, 'server.json');
  [effects, dns, duringLockWait, recorded] = [[], 'keep', undefined, {}];
  await save(base);
  setSessionState(join(dir, 'state'));
  setVmSecrets({api: {PASSWORD: 'first-value'}, cache: {REDIS_PASSWORD: 'first-value-of-a-long-password'}});
  Object.assign(fileOperations, {
    connectedCommand: async (args: string[], run: Function) => {
      await run([...args, '-f', server], {prepareDomains: async () => { await duringLockWait?.(); }, record: (fields: object) => { Object.assign(recorded, fields); }});
      return true;
    },
    resolveImage: async (_c: Config, ref: string) => ref.includes('@') ? ref : `${ref}@sha256:${'b'.repeat(64)}`,
    planSourceDomains: async () => [{domain: 'api', dns: [{host: 'api.example.com', action: dns}], ssl: 'keep strict'}],
    preflightEdge: async () => '',
    deployApp: async () => { effects.push('rollout'); },
    deployExtension: async () => { effects.push('template'); },
    domainChanges: async () => ({reason: 'api spec changed'}),
    resourceCommand: async (args: string[]) => { if (args.includes('--apply')) effects.push(args.slice(0, 2).join(' ')); return true; },
    currentGeneration: async () => 'blue',
  });
});
afterEach(async () => {
  Object.assign(fileOperations, original); Object.assign(zoneOperations, zoneOriginal);
  setVmSecrets(); setSessionState();
  await rm(dir, {recursive: true, force: true});
});

const save = (config: unknown) => writeFile(server, JSON.stringify(config));
const file = async (document: unknown, name = 'file.yaml') => { await writeFile(join(dir, name), Bun.YAML.stringify(document)); return join(dir, name); };
async function printed(run: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [], {log, warn} = console;
  console.log = (...parts: unknown[]) => { lines.push(parts.join(' ')); };
  console.warn = () => {};
  try { await run(); } finally { Object.assign(console, {log, warn}); }
  return lines.join('\n');
}
async function plan(path: string, verb = 'plan', ...flags: string[]): Promise<string> {
  const id = /^Plan: ([a-f0-9]{12})$/m.exec(await printed(() => fileCommand([verb, '-f', path, ...flags, ...conn])))?.[1];
  expect(id).toBeString();
  return id!;
}
const apply = (path: string, id: string, verb = 'deploy', ...flags: string[]) => printed(() => fileCommand([verb, '-f', path, ...flags, ...conn, '--apply', '--if-plan', id]));
async function refused(run: Promise<unknown>) {
  await expect(run).rejects.toMatchObject({code: 'E_PLAN_CHANGED'});
  expect(effects).toEqual([]);
}

test('the id ignores key order and tells absent from null apart only as JSON does', async () => {
  const subject = {server: 's', resource: 'App/a', before: null, after: {b: 1, a: {d: 2, c: [1, 2]}}, domains: null};
  expect(await planId(subject)).toBe(await planId({...subject, before: undefined, after: {a: {c: [1, 2], d: 2}, b: 1, gone: undefined}}));
  for (const other of [{server: 't'}, {resource: 'App/b'}, {before: {}}, {after: {b: 1, a: {d: 2, c: [2, 1]}}}, {domains: []}])
    expect(await planId({...subject, ...other})).not.toBe(await planId(subject));
  expect(canonical({'a': 1, 'B': 2})).toBe('{"B":2,"a":1}');
});

test('App: what Cloudflare would change and the file\'s domains on the server are part of it', async () => {
  const path = await file(app);
  const id = await plan(path);
  dns = 'upsert';
  await refused(apply(path, id));
  dns = 'keep';
  await save({...base, domains: [{...domain, requireAuth: true}]});
  await refused(apply(path, id));
  // Another resource's domain and App are not.
  await save({...base, apps: [{name: 'web', image, port: 80, memoryMb: 64, cpus: 1}], domains: [{...domain, name: 'web', hosts: ['web.example.com'], upstream: {kind: 'import', name: 'up_two_web'}}]});
  await apply(path, id);
  expect(effects).toContain('rollout');
});

test('App: a secret value is not part of the id, a plain env value is', async () => {
  const withSecret = {...app, spec: {...app.spec, env: {MODE: 'one'}, secrets: {PASSWORD: {provider: 'vm', key: 'PASSWORD'}}}};
  const path = await file(withSecret);
  const id = await plan(path);
  setVmSecrets({api: {PASSWORD: 'second-value'}});
  expect(await plan(path)).toBe(id);
  await file({...withSecret, spec: {...withSecret.spec, env: {MODE: 'two'}}});
  await refused(apply(path, id));
});

test('App: a domain changed while the domain lock was awaited is not overwritten', async () => {
  const path = await file(app);
  const id = await plan(path);
  duringLockWait = async () => {
    const now = await Bun.file(server).json();
    await save({...now, domains: [{...domain, requireAuth: true}]});
  };
  await expect(apply(path, id)).rejects.toMatchObject({code: 'E_PARTIAL'});
  expect(effects).toEqual(['rollout']);
});

test('template App: its spec and the text of its config files are part of it', async () => {
  const redis = extensionTemplate('redis') as any;
  const document = {...redis, template: 'redis', metadata: {name: 'cache'}, configFiles: [{source: 'redis.conf', mountPath: '/etc/redis/own.conf'}]};
  await writeFile(join(dir, 'redis.conf'), 'maxclients 10\n');
  const path = await file(document);
  const id = await plan(path);
  await writeFile(join(dir, 'redis.conf'), 'maxclients 20\n');
  await refused(apply(path, id));
  await writeFile(join(dir, 'redis.conf'), 'maxclients 10\n');
  await file({...document, spec: {...document.spec, memoryMb: 512}});
  await refused(apply(path, id));
  await file(document);
  await apply(path, id);
  expect(effects).toEqual(['template']);
});

test('delete: a plain delete does not approve a purge, and a changed entry is refused', async () => {
  const redis = extensionTemplate('redis') as any;
  const document = {...redis, template: 'redis', metadata: {name: 'cache'}};
  const entry = {template: 'redis', spec: document.spec, secrets: document.secrets};
  await save(configSchema.parse({...base, extensionApps: {cache: entry}}));
  const path = await file(document);
  const removal = await plan(path, 'delete'), purge = await plan(path, 'delete', '--purge');
  expect(purge).not.toBe(removal);
  await refused(apply(path, removal, 'delete', '--purge'));
  await save(configSchema.parse({...base, extensionApps: {cache: {...entry, spec: {...entry.spec, memoryMb: 1024}}}}));
  await refused(apply(path, removal, 'delete'));
  await save(configSchema.parse({...base, extensionApps: {cache: entry}}));
  await apply(path, removal, 'delete');
  expect(effects).toEqual(['delete app']);
});

test('a refusal names the preview with the options that are part of the id', async () => {
  const redis = extensionTemplate('redis') as any;
  const cache = await file({...redis, template: 'redis', metadata: {name: 'cache'}}, 'cache.yaml'), api = await file(app);
  const hint = async (run: Promise<unknown>) => String((await run.then(() => undefined, e => e))?.options?.hint);
  const stale = '0'.repeat(12), other = 'registry.example.com/api:next';
  expect(await hint(apply(cache, stale, 'delete', '--purge'))).toContain(`delete -f ${cache} --purge again`);
  expect(await hint(apply(cache, stale, 'delete'))).toContain(`delete -f ${cache} again`);
  expect(await hint(apply(api, stale, 'deploy', '--image', other))).toContain(`plan -f ${api} --image ${other} again`);
  expect(await hint(apply(api, stale))).toContain(`plan -f ${api} again`);
  // Followed as printed, it gives an id that is accepted.
  await apply(cache, await plan(cache, 'delete', '--purge'), 'delete', '--purge');
  expect(effects).toEqual(['delete app']);
});

test('a delete or rollback never says Deployed, and records what is left', async () => {
  const old = 'registry.example.com/api@sha256:' + 'c'.repeat(64), entry = {...app.spec, name: 'api'};
  const path = await file(app), run = (...args: string[]) => { recorded = {}; return printed(() => fileCommand([...args, ...conn, '--apply'])); };
  const leaving = (config: object) => { fileOperations.resourceCommand = (async () => { await save(configSchema.parse(config)); return true; }) as any; };
  await save({...base, apps: [entry]});
  expect(await run('deploy', '-f', path)).toContain(`Deployed App/api: ${image}`);
  leaving({...base, apps: [{...entry, image: old}]});
  expect(await run('rollback', '-f', path)).not.toContain('Deployed');
  expect(recorded).toMatchObject({appliedConfig: {image: old}, resolvedImage: old});
  leaving(base);
  expect(await run('delete', '-f', path)).not.toContain('Deployed');
  expect(recorded).toHaveProperty('document');
  for (const field of ['appliedConfig', 'resolvedImage']) expect(recorded).not.toHaveProperty(field);
  // A purge removes the records that hold the file; its own holds none.
  const redis = extensionTemplate('redis') as any;
  const cache = await file({...redis, template: 'redis', metadata: {name: 'cache'}}, 'cache.yaml');
  expect(await run('delete', '-f', cache, '--purge')).not.toContain('Deployed');
  for (const field of ['appliedConfig', 'document']) expect(recorded).not.toHaveProperty(field);
});

test('Zone: the stored policy and what Cloudflare would change are part of it', async () => {
  let action = 'create';
  Object.assign(zoneOperations, {
    cloudflareClient: () => ({}),
    inspectZone: async () => ({zone: 'example.com', zoneId: 'z', plan: 'Free', rateLimit: {scope: 'zone', occupied: 0, changes: [{name: 'login', action, rule: {}}]}}),
    applyZone: async () => { effects.push('zone'); },
  });
  const spec = {zone: 'example.com', rateLimit: {scope: 'zone', rules: [{name: 'login', paths: [{match: 'prefix', value: '/login'}], requests: 20, period: 10, mitigationSeconds: 10}]}};
  zoneSchema.parse(spec);
  const path = await file({apiVersion: '2server.app/v1', kind: 'Zone', metadata: {name: 'example'}, spec});
  const id = await plan(path);
  action = 'update';
  await refused(apply(path, id, 'apply'));
  action = 'create';
  await apply(path, id, 'apply');
  expect(effects).toEqual(['zone']);
});

test('a plan says when an App joins or leaves a network of its own, and the id covers it', async () => {
  const isolatedApp = await file({...app, spec: {...app.spec, isolated: true}}, 'isolated.yaml');
  expect(await printed(() => fileCommand(['plan', '-f', isolatedApp, ...conn]))).toMatch(/^network: isolated$/m);
  const shared = await file(app);
  await save({...base, apps: [{...app.spec, name: 'api'}]});
  expect(await printed(() => fileCommand(['plan', '-f', isolatedApp, ...conn]))).toContain('network: shared → isolated');
  expect(await printed(() => fileCommand(['plan', '-f', shared, ...conn]))).not.toContain('network:');
  await refused(apply(isolatedApp, await plan(shared)));
  await save({...base, apps: [{...app.spec, name: 'api', isolated: true}]});
  expect(await printed(() => fileCommand(['plan', '-f', shared, ...conn]))).toContain('network: isolated → shared');
});
