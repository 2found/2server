// `2srv schema` and the field names a file may use: both come from the schemas
// that parse the files.
import { afterAll,beforeAll,describe,expect,test } from 'bun:test';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extensionRegistry } from '../src/modules/extensions/application/registry';
import { appSchema } from '../src/modules/apps/domain/schema';
import { parseDocument } from '../src/modules/source/application/documents';
import { appTemplate,extensionTemplate,serviceTemplate,templateApp } from '../src/modules/source/application/templates';
import { schemaCommand } from '../src/modules/source/cli/schema';
import { invalidFile } from '../src/shared/infrastructure/operator-file';

const root = new URL('..', import.meta.url).pathname;
const cli = join(root, 'src/cli.ts');
let dir: string;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'two-schema-')); });
afterAll(() => rm(dir, {recursive: true, force: true}));

type Node = Record<string, any>;
// Only what zod writes. An unknown keyword fails, so nothing passes unchecked.
const ignored = new Set(['$schema', 'title', 'description', 'default', 'format']);
function problems(schema: Node | boolean, value: any, at = ''): string[] {
  if (typeof schema === 'boolean') return schema ? [] : [`${at}: not allowed`];
  const fail = (why: string) => [`${at || '.'}: ${why}`];
  const object = !!value && typeof value === 'object' && !Array.isArray(value);
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value;
  return Object.entries(schema).flatMap(([key, rule]: [string, any]): string[] => {
    switch (key) {
      case 'type': return type === rule || type === 'integer' && rule === 'number' ? [] : fail(`not ${rule}`);
      case 'const': return value === rule ? [] : fail(`not ${rule}`);
      case 'enum': return rule.includes(value) ? [] : fail('not in enum');
      case 'pattern': return typeof value !== 'string' || new RegExp(rule).test(value) ? [] : fail('pattern');
      case 'minLength': return typeof value !== 'string' || value.length >= rule ? [] : fail(key);
      case 'maxLength': return typeof value !== 'string' || value.length <= rule ? [] : fail(key);
      case 'minimum': return typeof value !== 'number' || value >= rule ? [] : fail(key);
      case 'maximum': return typeof value !== 'number' || value <= rule ? [] : fail(key);
      case 'exclusiveMinimum': return typeof value !== 'number' || value > rule ? [] : fail(key);
      case 'minItems': return !Array.isArray(value) || value.length >= rule ? [] : fail(key);
      case 'maxItems': return !Array.isArray(value) || value.length <= rule ? [] : fail(key);
      case 'uniqueItems': return !Array.isArray(value) || new Set(value.map(v => JSON.stringify(v))).size === value.length ? [] : fail(key);
      case 'items': return Array.isArray(value) ? value.flatMap((v, i) => problems(rule, v, `${at}.${i}`)) : [];
      case 'required': return object ? rule.filter((k: string) => !(k in value)).map((k: string) => `${at}.${k}: missing`) : [];
      case 'properties': return object ? Object.entries(rule).flatMap(([k, s]) => k in value ? problems(s as Node, value[k], `${at}.${k}`) : []) : [];
      case 'propertyNames': return object ? Object.keys(value).flatMap(k => problems(rule, k, `${at}.${k}`)) : [];
      case 'additionalProperties': return object ? Object.keys(value).filter(k => !(k in (schema.properties ?? {})))
        .flatMap(k => problems(rule, value[k], `${at}.${k}`)) : [];
      case 'anyOf': return rule.some((s: Node) => !problems(s, value, at).length) ? [] : fail(`none of anyOf (${problems(rule[0], value, at).join(', ')})`);
      case 'oneOf': { const hits = rule.filter((s: Node) => !problems(s, value, at).length).length;
        return hits === 1 ? [] : fail(`${hits} of oneOf (${rule.map((s: Node) => `${s.title}: ${problems(s, value, at)[0]}`).join(', ')})`); }
      case 'allOf': return rule.flatMap((s: Node) => problems(s, value, at));
      case 'not': return problems(rule, value, at).length ? [] : fail('matches not');
      default: return ignored.has(key) ? [] : fail(`keyword ${key} is not checked by this test`);
    }
  });
}
const printed = (...args: string[]) => (schemaCommand(['schema', ...args]).data as {schema: Node}).schema;
const all = printed();
const kindOf = (doc: any) => doc.kind as string;

// Every source file under examples/, and every file `init` writes.
async function sources(): Promise<[string, any][]> {
  const found: [string, any][] = [];
  for await (const file of new Bun.Glob('examples/**/*.{yaml,yml,json}').scan({cwd: root})) {
    const text = await Bun.file(join(root, file)).text();
    if (!text.includes('2server.app/v1')) continue;
    found.push([file, file.endsWith('.json') ? JSON.parse(text) : Bun.YAML.parse(text)]);
  }
  expect(found.length).toBeGreaterThanOrEqual(3);
  found.push(['init app', appTemplate('api')], ['init service', serviceTemplate('cache')]);
  for (const ext of extensionRegistry.filter(e => e.template)) {
    const name = ext.cliName ?? ext.name;
    found.push([`init extension ${name}`, extensionTemplate(name)], [`init app --template ${name}`, templateApp('one', name)]);
  }
  return found;
}

describe('schema', () => {
  test('a new App file has a network of its own; a file without the field keeps the shared one', () => {
    expect(appTemplate('api').spec).toMatchObject({isolated: true});
    expect(appSchema.parse({name: 'api', image: 'example/api@sha256:' + 'a'.repeat(64), port: 8080, healthPath: '/', memoryMb: 64, cpus: 0.1}).isolated).toBeUndefined();
  });

  test('every example and init file validates against what schema prints', async () => {
    for (const [name, doc] of await sources()) {
      expect([name, problems(all, doc)]).toEqual([name, []]);
      expect([name, problems(printed(kindOf(doc)), doc)]).toEqual([name, []]);
      const template = doc.template ?? (doc.kind === 'Extension' ? doc.metadata.name : undefined);
      if (template) expect([name, problems(printed('--template', template), doc.spec)]).toEqual([name, []]);
    }
  });

  test('Zone, Domain and SootSource files validate, and wrong ones do not', () => {
    const file = (kind: string, spec: object) => ({apiVersion: '2server.app/v1', kind, metadata: {name: 'web'}, spec});
    const good = [file('Zone', {zone: 'example.com', cacheRules: [{name: 'a', hosts: ['example.com'], paths: [{exact: '/a'}]}]}),
      file('Domain', {zone: 'example.com', hosts: ['app.example.com'], upstream: {kind: 'proxy', target: 'api:80'}}),
      file('SootSource', {runtime: 'helper', bundle: '.'})];
    for (const doc of good) { parseDocument(doc); expect(problems(all, doc)).toEqual([]); }
    for (const doc of [file('Domain', {zone: 'example.com'}), file('Zone', {zone: 'example.com', cache: []}),
      {...appTemplate('api'), spec: {...appTemplate('api').spec, prot: 1}}, {...appTemplate('api'), kind: 'Apps'}])
      expect(problems(all, doc).length).toBeGreaterThan(0);
  });

  test('a kind prints only that kind; defaults are optional to write', () => {
    expect(printed('domain').properties.kind.const).toBe('Domain');
    expect(printed('App').anyOf.map((s: Node) => s.properties.kind.const)).toEqual(['App', 'App']);
    expect(printed('App').anyOf[0].properties.spec.required).toEqual(['image', 'port', 'memoryMb', 'cpus']);
    expect(all.oneOf).toHaveLength(7);
    for (const schema of [all, printed('App'), printed('--template', 'redis')]) expect(JSON.stringify(schema)).not.toContain('$ref');
  });

  // The real entry point with nothing on PATH: no tool and no server is reached.
  async function ask(...args: string[]) {
    const p = Bun.spawn([process.execPath, '--no-env-file', cli, ...args], {cwd: dir, env: {HOME: dir, PATH: dir}, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe'});
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return {code, out, err};
  }

  test('the command is offline: text is the schema, --json wraps it, a wrong name exits 2', async () => {
    const [text, json] = await Promise.all([ask('schema', 'Zone'), ask('schema', 'Zone', '--json')]);
    expect([text.code, JSON.parse(text.out)]).toEqual([0, printed('Zone')]);
    expect(JSON.parse(json.out)).toMatchObject({ok: true, command: 'schema', data: {schema: {title: 'Zone'}}});
    for (const [args, message] of [
      [['schema', 'Ap'], 'E_USAGE: No kind Ap. Did you mean: App?'],
      [['schema', '--template', 'reddis'], 'E_UNKNOWN_TEMPLATE: reddis. Did you mean: redis?'],
      [['schema', '--ssh', 'a@b'], 'E_USAGE: Use schema [KIND]'],
    ] as const) {
      const bad = await ask(...args);
      expect([bad.code, bad.out]).toEqual([2, '']);
      expect(bad.err).toStartWith(message);
    }
  });

  test('validate names an unknown field and the closest one', async () => {
    await Bun.write(join(dir, 'api.yaml'), `apiVersion: 2server.app/v1\nkind: App\nmetadata: {name: api}\nspec: {image: "a/b:1", prot: 80, memoryMb: 64, cpus: 1}\n`);
    const {code, out} = await ask('validate', '-f', 'api.yaml', '--json');
    const {error} = JSON.parse(out);
    expect([code, error.code]).toEqual([2, 'E_INVALID_FILE']);
    expect(error.message).toContain('spec.prot: unknown field; did you mean port?');
    expect(error.details.fields).toContain('spec.prot');
  });
});

describe('unknown fields', () => {
  const file = (kind: string, spec: object, extra: object = {}) => ({apiVersion: '2server.app/v1', kind, metadata: {name: 'web'}, spec, ...extra});
  const app = {image: 'a/b:1', port: 80, memoryMb: 64, cpus: 1};
  function message(doc: object): string {
    try { parseDocument(doc); } catch (error) { return (invalidFile('f.yaml', error) as Error).message; }
    throw new Error('parsed');
  }

  test('every kind of document names the path and the closest valid field', () => {
    const domain = {zone: 'example.com', hosts: ['a.example.com'], upstream: {kind: 'proxy', target: 'a:1'}};
    for (const [doc, found] of [
      [file('App', app, {domain: []}), 'domain: unknown field; did you mean domains?'],
      [file('App', {...app, healthCheck: {command: ['a'], intervalSecond: 1}}), 'spec.healthCheck.intervalSecond: unknown field; did you mean intervalSeconds?'],
      [{...file('App', app), metadata: {name: 'web', nam: 'x'}}, 'metadata.nam: unknown field; did you mean name?'],
      [file('App', {maxmemroyMb: 3}, {template: 'redis'}), 'spec.maxmemroyMb: unknown field; did you mean maxmemoryMb?'],
      [file('Extension', {digset: {}}, {metadata: {name: 'monitoring'}}), 'spec.digset: unknown field; did you mean digest?'],
      [file('Service', {image: 'redis:1', memryMb: 64}), 'spec.memryMb: unknown field; did you mean memoryMb?'],
      [file('Domain', {...domain, requireAut: true}), 'spec.requireAut: unknown field; did you mean requireAuth?'],
      [file('Domain', {...domain, upstream: {kind: 'proxy', target: 'a:1', targt: 'a:1'}}), 'spec.upstream.targt: unknown field; did you mean target?'],
      [file('Zone', {zone: 'example.com', cacheRules: [{name: 'a', hosts: ['example.com'], paths: [{prefx: '/a'}]}]}),
        'spec.cacheRules.0.paths.0.prefx: unknown field; did you mean prefix?'],
      [file('SootSource', {runtime: 'helper', bundel: '.'}), 'spec.bundel: unknown field; did you mean bundle?'],
      [file('App', {...app, zzzzzz: 1}), 'spec.zzzzzz: unknown field'],
    ] as const) expect(message(doc)).toContain(found);
  });

  test('no value is echoed, not even one written where a field name belongs', () => {
    const said = message(file('App', {...app, prot: 'value-canary-91', 'TOKEN=value canary 92': null}));
    expect(said).not.toContain('canary');
    expect(said).toContain('(a name that is not shown): unknown field');
  });
});
