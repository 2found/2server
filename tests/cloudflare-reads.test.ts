import { expect,test } from 'bun:test';
import { configSchema } from '../src/modules/config/application/config';
import { Cloudflare,inspectDomains,readAll } from '../src/modules/domains/infrastructure/cloudflare';

test('reads overlap up to the limit and keep input order',async()=>{
  let active=0,peak=0;
  const out=await readAll([30,5,20,1,10],async(ms)=>{active++;peak=Math.max(peak,active);await Bun.sleep(ms);active--;return ms*2;},2);
  expect(out).toEqual([60,10,40,2,20]);
  expect(peak).toBe(2);
});

test('the first failure in input order is thrown only after every read settles',async()=>{
  const settled:number[]=[];
  const failure=readAll([1,2,3],async(n)=>{await Bun.sleep(n===1?30:1);settled.push(n);if(n>1)throw new Error(`read ${n}`);return n;},3);
  await expect(failure).rejects.toThrow('read 2');
  expect(settled.sort()).toEqual([1,2,3]);
  expect(await readAll([],async()=>1)).toEqual([]);
});

// One routine App deploy reads the zone three times: the preview, the check under
// the lock that the plan id is compared with, and before it writes.
test('a deploy looks a zone id up once and reads everything else fresh each time',async()=>{
  const c=configSchema.parse({version:1,name:'prod',originIp:'192.0.2.10',ssh:{kind:'ssh',host:'unused',user:'operator'},edge:{mode:'managed'},
    domains:[{name:'web',zone:'example.com',hosts:['example.com','www.example.com'],cache:'app',upstream:{kind:'proxy',target:'web:8080'}}]});
  const gets:string[]=[];let content='192.0.2.10',zones=0,fail=true;
  const request=(async(url:string)=>{
    const u=new URL(url),path=u.pathname.replace('/client/v4','');gets.push(path);
    if(path==='/zones'){if(fail){fail=false;return Response.json({success:false,errors:[{code:10000}]},{status:403});}zones++;return Response.json({success:true,result:[{id:'z1',name:'example.com'}]});}
    const result=path.endsWith('/settings/ssl')?{value:'strict'}
      :path.endsWith('/dns_records')?[{id:'r',name:u.searchParams.get('name'),type:'A',content,proxied:true,comment:'2server:prod:web'}]
      :{id:'rs',rules:[]};
    return Response.json({success:true,result});
  }) as unknown as typeof fetch;
  const read=()=>inspectDomains(new Cloudflare('zone-test-token',request),c);
  // A lookup that failed is not remembered.
  await expect(read()).rejects.toMatchObject({code:'E_CLOUDFLARE_AUTH'});
  gets.length=0;
  const first=await read();
  // Changed outside 2server between two reads: the later read sees it.
  content='192.0.2.99';
  await read();
  const last=await read();
  expect([first[0]!.dns[0]!.change,last[0]!.dns[0]!.change]).toEqual([false,true]);
  expect(zones).toBe(1);
  // Before: 15 reads (3 zone lookups). After: 13.
  expect(gets).toHaveLength(13);
  for(const path of ['/zones/z1/settings/ssl','/zones/z1/rulesets/phases/http_request_cache_settings/entrypoint'])
    expect(gets.filter(g=>g===path)).toHaveLength(3);
  expect(gets.filter(g=>g.endsWith('/dns_records'))).toHaveLength(6);
  // Another token proves its own access to the zone.
  await inspectDomains(new Cloudflare('other-test-token',request),c);
  expect(zones).toBe(2);
});
