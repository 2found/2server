// Maintenance runs the real edge scripts: a fake `ssh` executes them against a
// temporary edge root. `docker` is a stub, except in the DOCKER_TESTS run.
import { afterAll,afterEach,beforeAll,expect,test } from 'bun:test';
import { chmod,mkdir,mkdtemp,readFile,readdir,readlink,rm,symlink,writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema,type Config } from '../src/modules/config/application/config';
import { clearMaintenance,readMaintenance,setMaintenance } from '../src/modules/domains/application/maintenance';
import { retireDomain } from '../src/modules/domains/application/retire';
import { maintenanceCliOperations,maintenanceCommand } from '../src/modules/domains/cli/maintenance';
import type { Cloudflare } from '../src/modules/domains/infrastructure/cloudflare';
import { installDomains,readEdgeDigests,verifyOrigin } from '../src/modules/domains/infrastructure/edge';
import { maintenancePage } from '../src/modules/domains/infrastructure/maintenance';
import { baseCaddyfile,renderSite } from '../src/modules/domains/infrastructure/render';
import { probePublic,verifyPublic } from '../src/modules/domains/infrastructure/verify';
import { run,setSshTransport } from '../src/shared/infrastructure/process';

const has = (tool:string) => !!Bun.which(tool);
const mv = process.platform === 'darwin' ? 'gmv' : 'mv';
const shell = has('bash') && has('jq') && has('flock') && has(mv) && has('openssl') ? test : test.skip;
const docker = process.env.DOCKER_TESTS === '1' ? shell : test.skip;

const domain = (name:string, hosts:string[], target = 'web:8080') =>
  ({name,zone:'example.com',hosts,upstream:{kind:'proxy' as const,target}});
const config = (edge:Record<string,unknown> = {}, domains = [domain('web',['example.com','www.example.com']), domain('api',['api.example.com'])]) =>
  configSchema.parse({version:1,name:'prod',ssh:{kind:'ssh',host:'192.0.2.10',user:'operator'},edge:{mode:'managed',...edge},domains});

const saved = {PATH:process.env.PATH,MUX:process.env.TWO_SERVER_SSH_MUX};
const spawn = Bun.spawn;
const cli = {...maintenanceCliOperations};
const sha = (v:string) => new Bun.CryptoHasher('sha256').update(v).digest('hex');
let dirs:string[] = [];
beforeAll(() => { process.env.TWO_SERVER_SSH_MUX = '0'; });
afterEach(async () => {
  Bun.spawn = spawn;
  Object.assign(maintenanceCliOperations, cli);
  setSshTransport();
  for (const dir of dirs.splice(0)) await rm(dir,{recursive:true,force:true});
});
afterAll(() => { if (saved.MUX === undefined) delete process.env.TWO_SERVER_SSH_MUX; else process.env.TWO_SERVER_SSH_MUX = saved.MUX; });

async function certificate(dir:string, hosts:string[]) {
  await run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','30','-keyout',join(dir,'key'),'-out',join(dir,'cert'),
    '-subj',`/CN=${hosts[0]}`,'-addext',`subjectAltName=${hosts.map(h=>'DNS:'+h).join(',')}`]);
  return {cert:await readFile(join(dir,'cert'),'utf8'),key:await readFile(join(dir,'key'),'utf8')};
}

// An edge root as setup leaves it, plus the fake remote host around it.
async function host(c:Config, container?:string) {
  const dir = await mkdtemp(join(tmpdir(),'two-urqa7ldq-'));
  dirs.push(dir);
  const root = join(dir,'edge'), bin = join(dir,'bin');
  await mkdir(join(root,'releases/initial/sites'),{recursive:true});
  await mkdir(join(root,'apps'),{recursive:true});
  await mkdir(bin);
  await writeFile(join(root,'owner'),c.name+'\n');
  await symlink('releases/initial',join(root,'current'));
  const script = async (name:string, body:string) => { await writeFile(join(bin,name),`#!/bin/bash\n${body}\n`); await chmod(join(bin,name),0o755); };
  await script('ssh', `cmd="\${@: -1}"
rewrite() { sed -e 's#/opt/2server/edge#${root}#g' -e 's#/var/lock/2server-edge.lock#${root}/edge.lock#g' -e 's#mv -Tf#${mv} -Tf#g' -e 's#sudo -n ##'; }
if [ "$cmd" = "sudo -n bash -se" ]; then rewrite | bash -se; else bash -c "$(printf '%s' "$cmd" | rewrite)"; fi`);
  if (container) {
    // The edge tree is copied in before each validate, not bind-mounted: Docker
    // Desktop keeps serving a switched symlink from its cache.
    await script('sync-edge', `'${Bun.which('docker')}' exec ${container} sh -c 'rm -rf /etc/2server/*' && '${Bun.which('docker')}' cp '${root}/.' ${container}:/etc/2server/`);
    await script('docker', `case "$*" in *"caddy validate"*) sync-edge ;; esac\nexec '${Bun.which('docker')}' "$@"`);
  }
  else {
    await script('docker', `case "$*" in *"caddy validate"*) [ ! -e '${dir}/invalid' ] ;; esac`);
    await script('curl', 'echo 200');
  }
  // Only `ssh` is redirected: its script then resolves the stubs beside it.
  const env = {...process.env, PATH:`${bin}:${saved.PATH}`};
  Bun.spawn = ((args:string[], options:object) => args[0] === 'ssh'
    ? spawn([join(bin,'ssh'),...args.slice(1)],{...options,env}) : spawn(args,options)) as typeof Bun.spawn;
  const pairs:Record<string,{cert:string;key:string}> = {};
  for (const d of c.domains) pairs[d.name] = await certificate(dir,d.hosts);
  const current = (path:string) => readFile(join(root,'current',path),'utf8');
  return {dir,root,pairs,current,sync:() => run([join(bin,'sync-edge')]),release:() => readlink(join(root,'current'))};
}

shell('on holds every published site, a deploy keeps it held, off restores the new site', async () => {
  const c = config(), edge = await host(c);
  await installDomains(c, edge.pairs);
  const webSite = renderSite(c.domains[0]!);
  expect(await edge.current('sites/web.caddy')).toBe(webSite);

  const state = await setMaintenance(c,{domains:'all',retryAfterSeconds:300,marker:'1f2e3d4c'});
  expect(state).toMatchObject({on:true,domains:['api','web'],retryAfterSeconds:300});
  expect(state.since).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  const held = await edge.current('sites/web.caddy');
  expect(held).toStartWith('example.com, www.example.com {\n  tls /etc/2server/current/tls/web/cert.pem');
  for (const line of ['Retry-After 300','Cache-Control no-store','X-2server-Maintenance 1f2e3d4c','method GET','status 503'])
    expect(held).toContain(line);
  // Route guards grep sites/ for upstreams; the held one must stay visible.
  expect(held).toContain('#     reverse_proxy web:8080');
  expect(held.split('\n').filter(l => !l.startsWith('#')).join('\n')).not.toContain('reverse_proxy');
  expect(await edge.current('live/web.caddy')).toBe(webSite);
  expect(await edge.current('maintenance/index.html')).toBe(maintenancePage);
  expect(Buffer.byteLength(maintenancePage)).toBeLessThan(4096);

  // Running it again changes settings, keeps the start time and never holds the maintenance site as live.
  const again = await setMaintenance(c,{domains:['web'],retryAfterSeconds:600,marker:'abc',page:'<p>later</p>'});
  expect(again).toEqual({on:true,domains:['api','web'],since:state.since!,retryAfterSeconds:600});
  expect(await edge.current('sites/api.caddy')).toContain('X-2server-Maintenance abc');
  expect(await edge.current('live/web.caddy')).toBe(webSite);

  // A merged deploy of one domain, with a new host and upstream.
  const next = {...c.domains[1]!, hosts:['api.example.com','v2.example.com'], upstream:{kind:'proxy' as const,target:'api-next:9000'}};
  await installDomains({...c,domains:[next]}, {api:edge.pairs.api!}, {}, true);
  expect(await edge.current('live/api.caddy')).toBe(renderSite(next));
  expect(await edge.current('sites/api.caddy')).toStartWith('api.example.com, v2.example.com {\n');
  expect(await edge.current('sites/api.caddy')).toContain('status 503');
  expect(await edge.current('sites/web.caddy')).toContain('status 503');
  expect(await readMaintenance(c)).toMatchObject({on:true,domains:['api','web']});
  // Unchanged-domain detection compares with the held site, not the page.
  expect((await readEdgeDigests(c,['api'])).digests['sites/api.caddy']).toBe(sha(renderSite(next)));

  // A full publish keeps the hold too.
  await installDomains({...c,domains:[c.domains[0]!,next]}, edge.pairs);
  expect(await edge.current('sites/web.caddy')).toContain('status 503');
  expect(await edge.current('live/api.caddy')).toBe(renderSite(next));

  // The origin check reports a held host instead of failing the deploy on 503.
  const warnings:string[] = [], warn = console.warn;
  console.warn = (m:string) => { warnings.push(m); };
  try { await verifyOrigin({...c,domains:[next]}); } finally { console.warn = warn; }
  expect(warnings).toEqual(['api','v2'].map(h => `warning: ${h}.example.com shows the maintenance page; origin check skipped`));

  expect(await clearMaintenance(c,['web'])).toMatchObject({on:true,domains:['api']});
  expect(await edge.current('sites/web.caddy')).toBe(webSite);
  expect(await clearMaintenance(c)).toEqual({on:false,domains:[]});
  expect(await edge.current('sites/api.caddy')).toBe(renderSite(next));
  for (const gone of ['live','maintenance.json']) expect(existsSync(join(edge.root,'current',gone))).toBe(false);
  // Caddy reads the page through `current` until it has reloaded; without it visitors get a 404.
  expect(await readdir(join(edge.root,'current/maintenance'))).toEqual(['index.html']);
  const release = await edge.release();
  expect(await clearMaintenance(c)).toEqual({on:false,domains:[]});
  expect(await edge.release()).toBe(release);
}, 30000);

shell('a failed validation, an unknown or unpublished domain and a foreign edge change nothing', async () => {
  const c = config(), edge = await host(c);
  await expect(setMaintenance(c,{domains:['shop'],retryAfterSeconds:300})).rejects.toMatchObject(
    {code:'E_USAGE',message:'no domain named shop; this server has: web, api',options:{exit:2}});
  // Nothing published yet: `all` is a no-op, a named domain is refused.
  expect(await setMaintenance(c,{domains:'all',retryAfterSeconds:300})).toEqual({on:false,domains:[]});
  await installDomains({...c,domains:[c.domains[0]!]}, {web:edge.pairs.web!});
  await expect(setMaintenance(c,{domains:['api'],retryAfterSeconds:300})).rejects.toThrow('api is not published');
  const release = await edge.release();
  await writeFile(join(edge.dir,'invalid'),'');
  await expect(setMaintenance(c,{domains:'all',retryAfterSeconds:300})).rejects.toThrow();
  expect(await edge.release()).toBe(release);
  expect(await edge.current('sites/web.caddy')).toBe(renderSite(c.domains[0]!));
  await rm(join(edge.dir,'invalid'));
  const releases = (await run(['ls',join(edge.root,'releases')])).trim().split('\n');
  expect(releases.length).toBe(2); // initial and the deploy: refused attempts left nothing behind
  await writeFile(join(edge.root,'owner'),'other\n');
  await expect(setMaintenance(c,{domains:'all',retryAfterSeconds:300})).rejects.toThrow();
  await expect(readMaintenance(c)).rejects.toThrow();
  expect(await edge.release()).toBe(release);
}, 30000);

shell('retiring a held domain drops its hold', async () => {
  const c = config(), edge = await host(c);
  await installDomains(c, edge.pairs);
  await setMaintenance(c,{domains:'all',retryAfterSeconds:300});
  const cf = {zone:async()=>'z',records:async()=>[],ruleset:async()=>undefined} as unknown as Cloudflare;
  const retire = (d:Config['domains'][number]) => retireDomain(c,d,cf,(_,script) =>
    run(['ssh','host','sudo -n bash -se'],script.replace('sleep 300','true')));
  await retire(c.domains[1]!);
  expect(await readMaintenance(c)).toMatchObject({on:true,domains:['web']});
  await retire(c.domains[0]!);
  expect(await readMaintenance(c)).toEqual({on:false,domains:[]});
  expect(existsSync(join(edge.root,'current/maintenance.json'))).toBe(false);
}, 30000);

shell('out-of-range maintenance settings are refused before any effect', async () => {
  for (const bad of [{retryAfterSeconds:0},{retryAfterSeconds:86401},{marker:'a\n}'},{page:'x'.repeat(65537)},{page:' '}])
    await expect(setMaintenance(config(),{domains:'all',retryAfterSeconds:300,...bad})).rejects.toMatchObject({code:'E_USAGE'});
});

test('public verification skips a host that shows the maintenance page, and no other 503', async () => {
  const c = config({},[domain('web',['example.com'])]);
  const warnings:string[] = [], warn = console.warn;
  console.warn = (m:string) => { warnings.push(m); };
  try {
    await verifyPublic(c, async () => new Response('',{status:503,headers:{'X-2server-Maintenance':'1f2e'}}), 1, 0);
  } finally { console.warn = warn; }
  expect(warnings).toEqual(['warning: example.com shows the maintenance page; public check skipped']);
  await expect(verifyPublic(c, async () => new Response('',{status:503}), 1, 0)).rejects.toThrow('public HTTPS verification failed');
  // A move asks for a real answer: the page may come from the VM it leaves.
  await expect(verifyPublic(c, async () => new Response('',{status:503,headers:{'X-2server-Maintenance':'1f2e'}}), 1, 0, {}, false)).rejects.toThrow('public HTTPS verification failed');
});

test('the DoH fallback still reads status and marker when the local resolver is stale', async () => {
  const fetch = globalThis.fetch;
  globalThis.fetch = (async (url:string) => {
    if (url.startsWith('https://dns.google/')) return Response.json({Answer:[{data:'192.0.2.1'}]});
    throw new Error('stale resolver');
  }) as typeof globalThis.fetch;
  let head = 'HTTP/2 503 \r\nretry-after: 300\r\nX-2server-Maintenance: 1f2e3d4c\r\n\r\n503';
  Bun.spawn = ((_:string[], options:object) => spawn(['printf','%s',head],options)) as typeof Bun.spawn;
  try {
    expect(await probePublic('https://example.com/')).toEqual({status:503,marker:'1f2e3d4c'});
    head = 'HTTP/2 200 \r\n\r\n200';
    expect(await probePublic('https://example.com/')).toEqual({status:200,marker:undefined});
    head = '000';
    expect(await probePublic('https://example.com/')).toEqual({status:0});
  } finally { globalThis.fetch = fetch; }
});

test('the CLI routes `server maintenance` and reports its usage errors', async () => {
  const cwd = await mkdtemp(join(tmpdir(),'two-maintenance-cli-'));
  dirs.push(cwd);
  const ask = async (...args:string[]) => {
    const p = spawn([process.execPath,join(import.meta.dir,'../src/cli.ts'),'server','maintenance',...args,'--json'],{cwd,stdin:'ignore',stdout:'pipe',stderr:'pipe'});
    const out = await new Response(p.stdout).text();
    return [await p.exited,JSON.parse(out).error.code];
  };
  expect(await ask('sideways')).toEqual([2,'E_UNKNOWN_COMMAND']);
  expect(await ask('status')).toEqual([4,'E_NOT_CONNECTED']);
});

test('the command previews without a lock, locks `domains` to change, and reports what answers after off', async () => {
  const c = config(), log:string[] = [];
  let held:string[] = [];
  const state = () => held.length ? {on:true,domains:held,since:'2027-01-14T02:00:00Z',retryAfterSeconds:600} : {on:false,domains:[]};
  Object.assign(maintenanceCliOperations, {
    readConfig: async () => c,
    findConnection: async () => undefined,
    acquire: async (_:Config, operation:string, resources:string[]) => { log.push(`lock ${operation} ${resources}`); return 'token'; },
    release: async () => { log.push('release'); },
    set: async (_:Config, o:{domains:string[]|'all';retryAfterSeconds:number}) => { log.push(`set ${o.domains} ${o.retryAfterSeconds}`); held = o.domains === 'all' ? ['api','web'] : o.domains; return state(); },
    clear: async (_:Config, names?:string[]) => { log.push(`clear ${names ?? 'all'}`); held = held.filter(n => names && !names.includes(n)); return state(); },
    read: async () => state(),
    probe: async (url:string) => ({status:url.includes('api.') ? 502 : 200}),
    sleep: async () => {},
  });
  const command = (...args:string[]) => maintenanceCommand(['server','maintenance',...args,'-f','server.json']);

  const preview = await command('on');
  expect(preview.lines).toEqual([
    'Show the maintenance page (503, Retry-After 300) on 3 domains: example.com, www.example.com, api.example.com',
    'Apps keep running. Nothing changed. Pass --apply to run it.',
  ]);
  expect(log).toEqual([]);

  const on = await command('on','--domains','web','--retry-after','600','--apply');
  expect(on).toMatchObject({command:'server maintenance on',server:'prod',lines:['Maintenance page on: example.com, www.example.com'],warnings:[]});
  expect(log.splice(0)).toEqual(['lock server maintenance on domains','set web 600','release']);
  expect((await command('status')).data).toEqual(state());

  await command('on','--apply');
  log.length = 0;
  const off = await command('off','--apply');
  expect(off.lines).toEqual(['Maintenance page off. example.com and www.example.com answer 200.']);
  expect(off.warnings).toEqual(['api.example.com: public check answered 502']);
  expect(log).toEqual(['lock server maintenance off domains','clear all','release']);
  expect((await command('off','--apply')).lines).toEqual(['Maintenance page is already off there.']);

  for (const bad of [['on','--domains','shop'],['on','--retry-after','0'],['on','--page','/missing'],['status','--apply'],['pause'],['on','--domains',',']])
    await expect(command(...bad)).rejects.toMatchObject({code:'E_USAGE'});
  await expect(maintenanceCommand(['server','maintenance','status'])).rejects.toMatchObject({code:'E_NOT_CONNECTED',options:{exit:4}});

  // A failed change still releases the reservation.
  log.length = 0;
  Object.assign(maintenanceCliOperations,{set:async () => { throw new Error('reload failed'); }});
  await expect(command('on','--apply')).rejects.toThrow('reload failed');
  expect(log).toEqual(['lock server maintenance on domains','release']);
});

docker('real Caddy: on, deploy a domain, off; every method gets 503 and TLS stays valid', async () => {
  const id = 'two-urqa7ldq-' + crypto.randomUUID().slice(0,8);
  const c = config({container:id,network:id},[domain('web',['example.com'],'127.0.0.1:8081')]);
  const edge = await host(c, id);
  // The managed Caddyfile plus two local upstreams standing in for App releases.
  await writeFile(join(edge.dir,'Caddyfile'),baseCaddyfile + ':8081 {\n  respond "old"\n}\n:8082 {\n  respond "new"\n}\n');
  try {
    await run(['docker','network','create',id]);
    await run(['docker','run','-d','--name',id,'--network',id,'-p','127.0.0.1::443',
      '-v',`${edge.dir}/Caddyfile:/etc/caddy/Caddyfile:ro`,'caddy:2.10.2-alpine',
      'sh','-c','mkdir -p /etc/2server && exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile']);
    const port = (await run(['docker','port',id,'443/tcp'])).trim().split(':').at(-1)!;
    for (let i = 0; ; i++) {
      try { await run(['docker','exec',id,'wget','-qO-','http://127.0.0.1:2019/config/']); break; }
      catch (e) { if (i > 80) throw e; await Bun.sleep(100); }
    }
    await edge.sync();
    await installDomains(c, edge.pairs);
    await writeFile(join(edge.dir,'ca.pem'),edge.pairs.web!.cert);
    // Certificate and host name are verified on every request.
    const request = (...args:string[]) => run(['curl','-s','-i','--max-time','10','--cacert',join(edge.dir,'ca.pem'),
      '--connect-to',`example.com:443:127.0.0.1:${port}`,...args]);
    expect(await request('https://example.com/')).toContain('old');

    await setMaintenance(c,{domains:'all',retryAfterSeconds:300,marker:'1f2e3d4c'});
    const maintained = async () => {
      for (const args of [['https://example.com/deep/path?q=1'],['-X','POST','-d','a=1','https://example.com/api'],['-I','https://example.com/']]) {
        const answer = (await request(...args)).toLowerCase();
        expect(answer).toContain(' 503');
        expect(answer).toContain('retry-after: 300');
        expect(answer).toContain('cache-control: no-store');
        expect(answer).toContain('x-2server-maintenance: 1f2e3d4c');
        expect(answer.includes('down for maintenance')).toBe(args[0] !== '-I');
      }
    };
    await maintained();

    const next = {...c.domains[0]!, upstream:{kind:'proxy' as const,target:'127.0.0.1:8082'}};
    await installDomains({...c,domains:[next]}, edge.pairs, {}, true);
    await maintained();
    await verifyOrigin({...c,domains:[next]});

    expect(await clearMaintenance(c)).toEqual({on:false,domains:[]});
    const live = await request('https://example.com/');
    expect(live).toContain(' 200');
    expect(live).toContain('new');
    expect(live.toLowerCase()).not.toContain('x-2server-maintenance');
  } finally {
    await run(['docker','rm','-f',id]).catch(()=>{});
    await run(['docker','network','rm',id]).catch(()=>{});
  }
}, 180000);

// Curl answers per host: `bad*` gets 502. It logs argv and stdin apart, and how
// many probes were in flight when each began.
async function originHost(hosts:string[]) {
  const c = configSchema.parse({version:1,name:'prod',ssh:{kind:'ssh',host:'192.0.2.10',user:'operator'},edge:{mode:'managed'},
    domains:[domain('web',hosts),{...domain('admin',['admin.example.com']),requireAuth:true}]});
  const edge = await host(c), bin = join(edge.dir,'bin'), log = (name:string) => join(edge.dir,name);
  await mkdir(log('running'));
  await writeFile(join(bin,'docker'),`#!/bin/bash\ncase "$1 $2" in 'inspect -f') echo 172.18.0.9;; 'network inspect') echo false;; 'run --rm') exec curl "$@";; esac\n`); // a slow machine takes the docker run path
  await writeFile(join(bin,'curl'),`#!/bin/bash
url="\${@: -1}"; echo "$*" >> '${log('argv')}'
auth=''; case "$*" in *'--config -'*) auth="$(cat)"; printf '%s\\n' "$auth" >> '${log('stdin')}';; esac
mkdir '${log('running')}'/$$; ls '${log('running')}' | wc -l >> '${log('peak')}'; sleep 0.2; rmdir '${log('running')}'/$$
case "$url" in https://bad*) echo 502;; https://admin*) if [ -n "$auth" ]; then echo 200; else echo 401; fi;; *) echo 200;; esac
`);
  const ssh = await readFile(join(bin,'ssh'),'utf8');
  await writeFile(join(bin,'ssh'),ssh.replace('\n',`\necho call >> '${log('ssh.log')}'\n`));
  const lines = async (name:string) => existsSync(log(name)) ? (await readFile(log(name),'utf8')).trim().split('\n') : [];
  return {c,lines};
}
const auth = {admin:{username:'admin',password:'hunter2-origin',passwordHash:'unused'}};

shell('the origin check asks every host in one SSH session, four at a time, with the credential on stdin only', async () => {
  const hosts = ['a','b','c','d','e','f'].map(h => `${h}.example.com`), edge = await originHost(hosts);
  await verifyOrigin(edge.c,auth);
  expect(await edge.lines('ssh.log')).toHaveLength(1);
  const argv = await edge.lines('argv'), header = 'Authorization: Basic ' + Buffer.from('admin:hunter2-origin').toString('base64');
  // Six open hosts, then the protected one without and with its credential.
  expect(argv).toHaveLength(8);
  const peak = Math.max(...(await edge.lines('peak')).map(Number));
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(4);
  expect(argv.join('\n')).not.toContain(header.split(' ').at(-1)!);
  expect(await edge.lines('stdin')).toEqual([`header = "${header}"`]);
}, 30000);

shell('the first failing host of the manifest is the error, and a missing credential probes nothing', async () => {
  const edge = await originHost(['a.example.com','bad1.example.com','c.example.com','d.example.com','bad2.example.com']);
  const error = await verifyOrigin(edge.c,auth).then(() => undefined, (e:Error & {code?:string}) => e);
  expect(error).toMatchObject({code:'E_FAILED',message:'ssh failed (exit 1):\norigin answered 502, expected 2xx|3xx'});
  expect(JSON.stringify(error)).not.toContain('hunter2');
  await expect(verifyOrigin(edge.c)).rejects.toMatchObject({code:'E_MISSING_SECRET'});
  expect(await edge.lines('ssh.log')).toHaveLength(1);
}, 30000);
