import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { configSchema, type Config } from '../src/modules/config/application/config';
import { CommandError } from '../src/shared/infrastructure/process';
import { assertBindingsReady, bindingOperations, resolveBindings } from '../src/modules/extensions/application/bindings';
import { extensionFor } from '../src/modules/extensions/application/registry';
import { statefulFiles } from '../src/modules/extensions/application/stateful';
import { parseDocument } from '../src/modules/source/application/documents';
import { CliError } from '../src/shared/domain/errors';
import { setVmSecrets } from '../src/shared/infrastructure/vm-secrets';

const image = `registry.example/app@sha256:${'a'.repeat(64)}`;
const password = 'p'.repeat(24);
const wg = `${'A'.repeat(43)}=`;
const cluster = { cidr: '10.213.0.0/24', port: 51820, endpoint: '203.0.113.10', publicKey: wg,
  nodes: [{ name: 'worker-1', ssh: { kind: 'ssh', host: '198.51.100.31', user: 'root', port: 22 }, address: '10.213.0.2', endpoint: '198.51.100.31', publicKey: wg.replace('A', 'B') }] };
const redis = (expose?: object) => ({ template: 'redis', spec: { passwordEnv: 'REDIS_PASSWORD' },
  secrets: { REDIS_PASSWORD: { provider: 'vm', key: 'REDIS_PASSWORD' } }, ...(expose ? { expose } : {}) });
const server = (more: object = {}) => ({ version: 1, name: 'prod', ssh: { kind: 'ssh', host: '203.0.113.10', user: 'root', port: 22 },
  originIp: '203.0.113.10', edge: { mode: 'managed' }, ...more });
const app = { name: 'api', image, port: 8080, healthPath: '/', memoryMb: 64, cpus: 0.5, bindings: { REDIS_URL: { extension: 'cache', output: 'url' } } };
const refused = (config: object) => configSchema.safeParse(config).error?.issues.map(i => i.message) ?? [];
const bindings = app.bindings;

const realRemote = bindingOperations.remote;
afterEach(() => { bindingOperations.remote = realRemote; setVmSecrets(); });
const withSecrets = () => setVmSecrets({ cache: { REDIS_PASSWORD: password } });

async function composeOf(c: Config, name: string) {
  const files = await statefulFiles(c, extensionFor(c, name)!);
  return JSON.parse(files['compose.json']!) as { services: Record<string, { ports?: string[] }> };
}

test('expose publishes the connection port on the cluster address only', async () => {
  withSecrets();
  const c = configSchema.parse(server({ cluster, extensionApps: { cache: redis({ cluster: 6390 }) } }));
  expect((await composeOf(c, 'cache')).services['two-prod-cache']!.ports).toEqual(['10.213.0.1:6390:6379']);
  const plain = configSchema.parse(server({ cluster, extensionApps: { cache: redis() } }));
  expect((await composeOf(plain, 'cache')).services['two-prod-cache']!.ports).toBeUndefined();
});

test('a Service with a port can be exposed', async () => {
  const c = configSchema.parse(server({ cluster, extensions: { services: { search: { image, port: 7000, expose: { cluster: 7001 } } } } }));
  expect((await composeOf(c, 'search')).services['two-prod-search']!.ports).toEqual(['10.213.0.1:7001:7000']);
});

test.each([
  ['without worker nodes', { extensionApps: { cache: redis({ cluster: 6379 }) } }, 'add one first'],
  ['on a port the master uses', { cluster, extensionApps: { cache: redis({ cluster: 443 }) } }, 'already in use'],
  ['twice on one port', { cluster, extensionApps: { cache: redis({ cluster: 6379 }), other: redis({ cluster: 6379 }) } }, 'exposed twice'],
  ['for a template without a connection', { cluster, extensionApps: { bus: { template: 'nats', spec: { tokenEnv: 'NATS_TOKEN' },
    secrets: { NATS_TOKEN: { provider: 'vm', key: 'NATS_TOKEN' } }, expose: { cluster: 4222 } } } }, 'no connection to expose'],
  ['for a Service without a port', { cluster, extensions: { services: { job: { image, expose: { cluster: 7001 } } } } }, 'expose needs port'],
])('expose is refused %s', (_label, more, message) => {
  expect(refused(server(more)).join('; ')).toContain(message);
});

test('a worker binds to the master cluster address, the master to the container', () => {
  withSecrets();
  const c = configSchema.parse(server({ cluster, extensionApps: { cache: redis({ cluster: 6390 }) }, apps: [app] }));
  expect(resolveBindings(c, bindings)).toEqual({ REDIS_URL: `redis://default:${password}@two-prod-cache:6379` });
  expect(resolveBindings(c, bindings, 'worker-1')).toEqual({ REDIS_URL: `redis://default:${password}@10.213.0.1:6390` });
});

test('a worker without an exposed port is told what to add', () => {
  withSecrets();
  const c = configSchema.parse(server({ cluster, extensionApps: { cache: redis() }, apps: [app] }));
  try {
    resolveBindings(c, c.apps[0]!.bindings, 'worker-1', 'api');
    throw new Error('expected E_NOT_EXPOSED');
  } catch (error) {
    expect((error as CliError).code).toBe('E_NOT_EXPOSED');
    expect((error as CliError).message).toBe('api on worker-1 binds to cache, which only the master can reach');
    expect((error as CliError).options).toMatchObject({ exit: 2, hint: 'Add to cache.yaml:  expose: {cluster: 6379}' });
  }
});

test('the worker is checked from the worker, under its guard', async () => {
  withSecrets();
  const c = configSchema.parse(server({ cluster, extensionApps: { cache: redis({ cluster: 6390 }) } }));
  const scripts: string[] = [];
  let answer = '';
  bindingOperations.remote = async (_c, script) => { scripts.push(script); return scripts.length % 2 ? '' : answer; };
  await assertBindingsReady(c, bindings, 'worker-1');
  expect(scripts).toHaveLength(2);
  expect(scripts[0]).toContain('two-prod-cache');
  expect(scripts[1]).toContain('/opt/2server/node.json');
  expect(scripts[1]).toContain('/dev/tcp/10.213.0.1/6390');
  answer = '10.213.0.1:6390\n';
  await expect(assertBindingsReady(c, bindings, 'worker-1')).rejects.toThrow('worker-1 cannot connect to cache at 10.213.0.1:6390');
  // The check on the master passes, then the worker refuses the key or is another host.
  const refusing = (error: Error) => { let calls = 0; bindingOperations.remote = async () => { if (calls++) throw error; return ''; }; };
  refusing(new CommandError('ops@worker-1 refused the key', 'ssh', 255, { code: 'E_SSH_AUTH', message: '', options: { exit: 4 } }));
  await expect(assertBindingsReady(c, bindings, 'worker-1')).rejects.toMatchObject({ code: 'E_NODE_UNREACHABLE', message: 'worker-1 does not answer: ops@worker-1 refused the key' });
  refusing(new CommandError('ssh failed (exit 1)', 'ssh', 1));
  await expect(assertBindingsReady(c, bindings, 'worker-1')).rejects.toMatchObject({ code: 'E_NODE_UNREACHABLE', message: 'worker-1 does not answer as this node' });
});

const document = (more: object) => ({ apiVersion: '2server.app/v1', metadata: { name: 'cache' }, ...more });
test('expose sits beside spec in App and Service files', () => {
  const file = { kind: 'App', template: 'redis', spec: { passwordEnv: 'REDIS_PASSWORD' }, expose: { cluster: 6379 } };
  expect(parseDocument(document(file))).toMatchObject({ kind: 'Extension', expose: { cluster: 6379 } });
  expect(parseDocument(document({ kind: 'Service', spec: { image, port: 80 }, expose: { cluster: 7001 } }))).toMatchObject({ expose: { cluster: 7001 } });
  expect(() => parseDocument(document({ kind: 'Service', spec: { image, port: 80, expose: { cluster: 7001 } } }))).toThrow('beside spec');
  expect(() => parseDocument({ ...document({ kind: 'Extension', spec: { passwordEnv: 'REDIS_PASSWORD' }, expose: { cluster: 1234 } }), metadata: { name: 'redis' } })).toThrow('named template App');
  expect(() => parseDocument(document({ ...file, expose: { public: 6379 } }))).toThrow();
});

// AC8: a single VM's configuration gains no key from this version.
test.each(['server.json', 'stateful.json', 'existing-caddy.json'])('examples/%s is written back without cluster or expose keys', file => {
  const raw = JSON.parse(readFileSync(resolve(import.meta.dir, '../examples', file), 'utf8'));
  const written = JSON.stringify(configSchema.parse(raw));
  expect(written).not.toMatch(/"(cluster|expose|placement)":/);
  expect(JSON.stringify(configSchema.parse(JSON.parse(written)))).toBe(written);
});
