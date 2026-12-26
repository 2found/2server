import { expect,spyOn,test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { documentAdvisories } from '../src/modules/source/application/advisories';
import { parseDocument } from '../src/modules/source/application/documents';
import { extensionTemplate } from '../src/modules/source/application/templates';
import { fileCommand } from '../src/modules/source/cli/command';

const app = (kind: 'App'|'Service', spec: Record<string, unknown>) =>
  parseDocument({apiVersion:'2server.app/v1',kind,metadata:{name:'api'},spec:{image:'example/api:1',...spec}});
const noHomeUrl = 'https://go.example.com/ answers 404; versions before 0.3.0 redirected it. To redirect it, set homeUrl: https://... under spec.';

test('one list covers App and Service probe cost and a template\'s own notes', () => {
  expect(documentAdvisories(app('App',{port:8080,memoryMb:128,cpus:0.25,healthPath:'/'}))).toEqual([expect.stringContaining("'/' health path")]);
  expect(documentAdvisories(app('Service',{healthCheck:{command:['pg_isready'],intervalSeconds:5}}))).toEqual([expect.stringContaining('every 5s')]);
  expect(documentAdvisories(app('Service',{}))).toEqual([]);
  const shortener = extensionTemplate('url-shortener');
  expect(documentAdvisories(parseDocument(shortener))).toEqual([noHomeUrl]);
  expect(documentAdvisories(parseDocument({...shortener,spec:{...shortener.spec as object,homeUrl:'https://acme.example/'}}))).toEqual([]);
  // A template without the capability has nothing to add.
  expect(documentAdvisories(parseDocument(extensionTemplate('redis')))).toEqual([]);
});

test('validate and plan each print a template advisory once', async () => {
  const doc = extensionTemplate('url-shortener');
  const file = join(tmpdir(), `2server-advisory-${crypto.randomUUID()}.yaml`);
  await Bun.write(file, Bun.YAML.stringify(doc));
  const {accountId,zone} = doc.spec as Record<string, string>;
  const warn = spyOn(console,'warn').mockImplementation(() => {});
  const log = spyOn(console,'log').mockImplementation(() => {});
  const original = globalThis.fetch, previous = process.env.CLOUDFLARE_API_TOKEN;
  process.env.CLOUDFLARE_API_TOKEN = 'test-token';
  globalThis.fetch = (async (url: string|URL) => {
    const path = new URL(String(url)).pathname.replace('/client/v4','');
    const result = path === '/zones' ? [{id:'zone-1',name:zone,status:'active'}] : path === '/zones/zone-1' ? {account:{id:accountId}} : [];
    return Response.json({success:true,result});
  }) as typeof fetch;
  try {
    for (const command of ['validate','plan']) {
      warn.mockClear();
      expect(await fileCommand([command,'-f',file])).toBe(true);
      expect(warn.mock.calls).toEqual([[`Advisory: ${noHomeUrl}`]]);
    }
  } finally {
    warn.mockRestore(); log.mockRestore();
    globalThis.fetch = original;
    if (previous === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = previous;
    await rm(file,{force:true});
  }
});
