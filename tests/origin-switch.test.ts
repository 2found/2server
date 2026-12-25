import { afterEach,expect,test } from 'bun:test';
import { configSchema } from '../src/modules/config/application/config';
import { applyOriginSwitch,planOriginSwitch,revertOriginSwitch,switchOperations,waitForMarker } from '../src/modules/domains/application/switch';
import { Cloudflare } from '../src/modules/domains/infrastructure/cloudflare';

const OLD = '203.0.113.10', NEW = '198.51.100.20';
const saved = {...switchOperations};
afterEach(() => { Object.assign(switchOperations, saved); });

const domain = (name:string, zone:string, hosts:string[]) => ({name,zone,hosts,upstream:{kind:'proxy' as const,target:'web:8080'}});
const config = (extensions:Record<string,unknown> = {}) => configSchema.parse({
  version:1,name:'prod',ssh:{kind:'ssh',host:OLD,user:'operator'},edge:{mode:'managed'},extensions,
  domains:[domain('web','example.com',['example.com','www.example.com']), domain('shop','example.org',['shop.example.org'])],
});

type Row = {id:string;name:string;type:string;content:string;comment?:string};
const row = (id:string, name:string, comment:string|undefined, content = OLD, type = 'A'):Row => ({id,name,type,content,comment});
// Two zones behind the real client; a batch applies all of its patches or none.
function cloudflare(zones:Record<string,Row[]>) {
  const batches:{zone:string;patches:{id:string;content:string}[]}[] = [];
  const fail = new Set<string>(), lose = new Set<string>();
  const reply = (result:unknown) => Response.json({success:true,result});
  const request = (async (input:string, init:RequestInit) => {
    const url = new URL(input), path = url.pathname.replace('/client/v4','');
    if (path === '/zones') return reply([{id:`zone-${url.searchParams.get('name')}`,name:url.searchParams.get('name'),status:'active'}]);
    const [, zone, batch] = /^\/zones\/zone-([^/]+)\/dns_records(\/batch)?$/.exec(path)!;
    if (!batch) {
      const size = Number(url.searchParams.get('per_page')), page = Number(url.searchParams.get('page'));
      return reply(structuredClone(zones[zone!]!.slice((page-1)*size, page*size)));
    }
    expect(init.method).toBe('POST');
    const {patches} = JSON.parse(String(init.body)) as {patches:{id:string;content:string}[]};
    if (fail.has(zone!)) return Response.json({success:false,errors:[{code:9000}]},{status:400});
    batches.push({zone:zone!,patches});
    for (const patch of patches) zones[zone!]!.find(r => r.id === patch.id)!.content = patch.content;
    if (lose.delete(zone!)) throw new Error('connection reset');
    return reply({});
  }) as typeof fetch;
  switchOperations.client = () => new Cloudflare('token', request);
  const content = () => Object.values(zones).flat().map(r => `${r.id}=${r.content}`);
  return {batches,fail,lose,content};
}
const owned = () => ({
  'example.com':[row('a','example.com','2server:prod:web'), row('b','www.example.com','2server:prod:web')],
  'example.org':[row('c','shop.example.org','2server:prod:shop')],
});

test('the preview lists owned records, service domains included, and leaves everything else alone', async () => {
  const cf = cloudflare({
    'example.com':[
      row('a','example.com','2server:prod:web'),
      row('b','www.example.com','2server:prod:web',NEW),
      row('m','metrics.example.com','2server:prod:two-server-monitoring'),
      row('g','gone.example.com','2server:prod:removed'),
      row('o','other.example.com','2server:staging:web'),
      row('t','example.com','2server:prod:web','text','TXT'),
      row('mx','example.com',undefined,'mail.example.com','MX'),
      row('l','legacy.example.com',undefined),
    ],
    'example.org':[row('f','shop.example.org',undefined,'192.0.2.99')],
  });
  const plan = await planOriginSwitch(config({monitoring:{zone:'example.com',hostname:'metrics.example.com'}}), OLD, NEW);
  expect(plan.changes.map(c => [c.domain,c.host,c.recordId,c.zoneId,c.from,c.to])).toEqual([
    ['web','example.com','a','zone-example.com',OLD,NEW],
    ['two-server-monitoring','metrics.example.com','m','zone-example.com',OLD,NEW],
  ]);
  expect(plan.blockers).toEqual([]);
  expect(plan.kept).toEqual([
    `www.example.com: already points to ${NEW}`,
    `gone.example.com: 2server record, but no configured domain uses this host; it keeps pointing to ${OLD}`,
    `other.example.com: no configured domain uses this host; it keeps pointing to ${OLD}`,
    `legacy.example.com: no configured domain uses this host; it keeps pointing to ${OLD}`,
    'example.com: other records, not touched: 1 TXT, 1 MX',
    "shop.example.org: A record to 192.0.2.99 is not 2server's",
  ]);
  expect(plan.stale).toEqual(['gone.example.com','other.example.com','legacy.example.com']);
  expect(cf.batches).toEqual([]);
});

test('our record with other content, or a foreign record on the old server, blocks the switch', async () => {
  const cf = cloudflare({
    'example.com':[row('a','example.com','2server:prod:web','192.0.2.77'), row('b','www.example.com',undefined)],
    'example.org':[row('c','shop.example.org','2server:prod:shop'), row('v6','shop.example.org','2server:prod:shop','2001:db8::1','AAAA')],
  });
  const plan = await planOriginSwitch(config(), OLD, NEW);
  expect(plan.blockers.map(b => b.host)).toEqual(['example.com','www.example.com','shop.example.org']);
  expect(plan.blockers[0]!.reason).toContain('192.0.2.77');
  expect(plan.blockers[1]!.reason).toContain('not marked as created by 2server for domain web');
  await expect(applyOriginSwitch(config(), plan)).rejects.toMatchObject({code:'E_DNS_NOT_OWNED',options:{exit:3}});
  expect(cf.batches).toEqual([]);
  for (const bad of [[OLD,OLD],['nope',NEW]]) await expect(planOriginSwitch(config(), bad[0]!, bad[1]!)).rejects.toMatchObject({code:'E_USAGE'});
});

test('one batch per zone, rerun is a no-op, revert returns the same records', async () => {
  const cf = cloudflare(owned());
  const plan = await planOriginSwitch(config(), OLD, NEW);
  await applyOriginSwitch(config(), plan);
  expect(cf.batches).toEqual([
    {zone:'example.com',patches:[{id:'a',content:NEW},{id:'b',content:NEW}]},
    {zone:'example.org',patches:[{id:'c',content:NEW}]},
  ]);
  await applyOriginSwitch(config(), plan);
  expect(cf.batches.length).toBe(2);
  await revertOriginSwitch(config(), plan);
  expect(cf.content()).toEqual([`a=${OLD}`,`b=${OLD}`,`c=${OLD}`]);
  await revertOriginSwitch(config(), plan);
  expect(cf.batches.length).toBe(4);
});

test('a zone holds more records than one page and one batch', async () => {
  const hosts = Array.from({length:50}, (_,i) => `h${i}.example.com`);
  const domains = Array.from({length:5}, (_,d) => domain(`d${d}`,'example.com',hosts.map(h => `d${d}-${h}`)));
  const c = configSchema.parse({...config(), domains});
  const filler = Array.from({length:990}, (_,i) => row(`x${i}`,`x${i}.example.com`,undefined,'192.0.2.1'));
  const cf = cloudflare({'example.com':[...filler, ...domains.flatMap(d => d.hosts.map(h => row(h,h,`2server:prod:${d.name}`)))]});
  const plan = await planOriginSwitch(c, OLD, NEW);
  expect(plan.changes.length).toBe(250);
  await applyOriginSwitch(c, plan);
  expect(cf.batches.map(b => b.patches.length)).toEqual([200,50]);
});

test('a batch error leaves every record on the old address, also when its answer was lost', async () => {
  for (const mode of ['fail','lose'] as const) {
    const cf = cloudflare(owned());
    const plan = await planOriginSwitch(config(), OLD, NEW);
    cf[mode].add('example.org');
    await expect(applyOriginSwitch(config(), plan)).rejects.toMatchObject({code:'E_FAILED',options:{retryable:true}});
    expect(cf.content()).toEqual([`a=${OLD}`,`b=${OLD}`,`c=${OLD}`]);
  }
});

test('a record changed since the preview stops the switch, and revert never overwrites it', async () => {
  const zones = owned(), cf = cloudflare(zones);
  const plan = await planOriginSwitch(config(), OLD, NEW);
  zones['example.org'][0]!.comment = 'taken over';
  await expect(applyOriginSwitch(config(), plan)).rejects.toMatchObject({code:'E_DNS_NOT_OWNED'});
  expect(cf.batches).toEqual([]);

  zones['example.org'][0]!.comment = '2server:prod:shop';
  await applyOriginSwitch(config(), plan);
  zones['example.com'][0]!.content = '192.0.2.77';
  await expect(revertOriginSwitch(config(), plan)).rejects.toMatchObject(
    {code:'E_PARTIAL',options:{exit:5,details:{hosts:['example.com']}}});
  expect(cf.content()).toEqual(['a=192.0.2.77',`b=${OLD}`,`c=${OLD}`]);
});

test('waiting ends when every host answers with the marker, else E_DNS_VERIFY', async () => {
  let calls = 0;
  const urls:string[] = [];
  switchOperations.sleep = async () => {};
  switchOperations.probe = async (url) => { urls.push(url); return {status:503,marker:url.includes('www') && ++calls < 3 ? 'old' : 'new'}; };
  await waitForMarker(config(), ['example.com','www.example.com','*.example.org'], 'new');
  expect(urls).toEqual([
    'https://example.com/','https://www.example.com/','https://2server-check.example.org/',
    'https://www.example.com/','https://www.example.com/',
  ]);
  switchOperations.probe = async (url) => ({status:200,marker:url.includes('www') ? undefined : 'new'});
  await expect(waitForMarker(config(), ['example.com','www.example.com'], 'new', 0)).rejects.toMatchObject(
    {code:'E_DNS_VERIFY',message:'public HTTPS for www.example.com still answers from another origin'});
});

test('on the way back a record set to the old address by hand counts as returned; elsewhere it does not', async () => {
  const zones = owned(), cf = cloudflare(zones), plan = await planOriginSwitch(config(), OLD, NEW);
  await applyOriginSwitch(config(), plan);
  zones['example.org'] = [row('new-id','shop.example.org',undefined,'192.0.2.99')];
  await expect(revertOriginSwitch(config(), plan)).rejects.toMatchObject({code:'E_PARTIAL'});
  expect(cf.content()).toContain('new-id=192.0.2.99');
  zones['example.org'][0]!.content = OLD;
  await revertOriginSwitch(config(), plan);
  expect(cf.content()).toEqual([`a=${OLD}`,`b=${OLD}`,`new-id=${OLD}`]);
});
