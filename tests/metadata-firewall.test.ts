import { expect,test } from 'bun:test';
import { run } from '../src/shared/infrastructure/process';

test('metadata policy denies by default and binds explicit grants to veth plus IP',async()=>{
 const file=new URL('../scripts/metadata-firewall.py',import.meta.url).pathname;
 const output=await run(['python3','-B','-c',`
import importlib.util,json
spec=importlib.util.spec_from_file_location('policy',${JSON.stringify(file)})
p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
def container(name,allow=False):
 return {'Name':'/'+name,'Config':{'Labels':{'io.2server.cloud-metadata':'allow'} if allow else {}},'State':{'Running':True},'HostConfig':{'NetworkMode':'edge'}}
def peers(c): return [('172.18.0.2','vethabc123')]
denied=p.rules([container('web')],peers,set())
allowed=p.rules([container('api',True)],peers,set())
legacy=p.rules([container('legacy-api')],peers,{'legacy-api'})
# An unrelated new container reusing this IP never gets an allow rule.
reused=p.rules([container('web')],lambda c:[('172.18.0.2','vethnew456')],set())
explicit_deny=container('legacy-api')
explicit_deny['Config']['Labels']={'cloud-metadata':'deny'}
source_allow=container('api')
source_allow['Config']['Labels']={'cloud-metadata':'allow'}
reserved_deny=container('legacy-api')
reserved_deny['Config']['Labels']={'io.2server.cloud-metadata':'deny','cloud-metadata':'allow'}
print(json.dumps({'denied':denied,'allowed':allowed,'legacy':legacy,'reused':reused,
 'explicitDeny':p.rules([explicit_deny],peers,{'legacy-api'}),
 'sourceAllow':p.rules([source_allow],peers,set()),
 'reservedDeny':p.rules([reserved_deny],peers,{'legacy-api'})}))
`]);
 const policy=JSON.parse(output);
 expect(policy.denied).toEqual(['-A TWO-METADATA -j REJECT --reject-with icmp-port-unreachable']);
 expect(policy.allowed[0]).toBe('-A TWO-METADATA -s 172.18.0.2/32 -m physdev --physdev-in vethabc123 -j ACCEPT');
 expect(policy.legacy).toEqual(policy.allowed);
 expect(policy.reused).toEqual(policy.denied);
 expect(policy.explicitDeny).toEqual(policy.denied);
 expect(policy.reservedDeny).toEqual(policy.denied);
 expect(policy.sourceAllow).toEqual(policy.allowed);
});

test('metadata policy refreshes once at start and once per container start event, not on a fast poll',async()=>{
 const { metadataPolicyFiles } = await import('../src/modules/server/infrastructure/security');
 const { chmod,mkdtemp,rm } = await import('node:fs/promises');
 const { tmpdir } = await import('node:os');
 const { join } = await import('node:path');
 const files=await metadataPolicyFiles();
 // Polling is only the safety net for a missed event.
 expect(files['2server-metadata.timer']).toContain('OnUnitInactiveSec=60s');
 expect(files['2server-metadata-events.service']).toContain('ExecStart=/bin/bash /opt/2server/security/metadata-events.sh');
 expect(files['2server-metadata-events.service']).toContain('Restart=always');
 expect(files['2server-metadata-events.service']).toContain('PartOf=docker.service');
 // Docker 29's events.Message has no top-level `.ID`; that template exited the
 // stream at once and the unit restarted every 5s. `.Action` is in every version.
 expect(files['metadata-events.sh']).toContain("--format '{{.Action}}'");
 expect(files['metadata-events.sh']).not.toContain('{{.ID}}');
 const root=await mkdtemp(join(tmpdir(),'two-metadata-events-'));
 try {
  // Three starts arrive in one burst while a slow refresh runs: none is lost.
  await Bun.write(join(root,'docker'),'#!/bin/bash\n[ "$1" = events ] || exit 9\nprintf "a\\nb\\nc\\n"\n');
  await Bun.write(join(root,'policy'),`#!/bin/bash\nsleep 0.1\necho run >> '${root}/runs'\n`);
  for (const f of ['docker','policy']) await chmod(join(root,f),0o755);
  const script=files['metadata-events.sh'].replaceAll('/usr/bin/python3 /opt/2server/security/metadata-firewall.py',join(root,'policy'));
  const p=Bun.spawn(['bash','-c',script],{env:{...process.env,PATH:`${root}:${process.env.PATH}`},stderr:'pipe'});
  expect(await p.exited,await new Response(p.stderr).text()).toBe(0);
  expect((await Bun.file(join(root,'runs')).text()).trim().split('\n')).toHaveLength(4);
 } finally { await rm(root,{recursive:true,force:true}); }
});

const program = new URL('../scripts/metadata-firewall.py', import.meta.url).pathname;
// main() against an in-memory iptables: what an upgraded server, a host without
// IPv6 filtering and a failing ip6tables look like to it.
async function firewall(scenario: string) {
  return JSON.parse(await run(['python3', '-B', '-c', `
import importlib.util,io,json,subprocess,sys,types
spec=importlib.util.spec_from_file_location('policy',${JSON.stringify(program)})
p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
tables={'iptables':{'FORWARD':['-j DOCKER-USER'],'DOCKER-USER':[]},'ip6tables':{'FORWARD':[]}}
writes=[];broken={}
def fake(args,**kwargs):
  done=lambda code,out='':subprocess.CompletedProcess(args,code,out,'')
  if args[0]=='docker': return done(0)
  tool=args[0].removesuffix('-restore')
  if broken.get(args[0])=='missing': raise FileNotFoundError(args[0])
  if broken.get(args[0]):
    if kwargs.get('check'): raise subprocess.CalledProcessError(broken[args[0]],args)
    return done(broken[args[0]])
  table=tables[tool]
  if args[0]!=tool:
    writes.append((tool,kwargs['input']))
    for line in kwargs['input'].splitlines():
      words=line.split()
      if line.startswith(':'): table[words[0][1:]]=[]
      elif line.startswith('-A '): table[words[1]].append(line)
      elif line.startswith('-I '): table[words[1]].insert(0,' '.join(words[3:]))
    return done(0)
  op,rest=args[3],args[4:]
  if op=='-S': return done(1) if rest and rest[0] not in table else done(0,'\\n'.join(['-N x',*table.get(rest[0] if rest else 'x',[])]))
  if op=='-N': table[rest[0]]=[];return done(0)
  if op=='-C': return done(0 if ' '.join(rest[1:]) in table.get(rest[0],[]) else 1)
  raise AssertionError(args)
p.subprocess.run=fake
p.ALLOW_FILE=types.SimpleNamespace(exists=lambda:False)
p.open=lambda *a:open('/dev/null','w')
p.IPV6=types.SimpleNamespace(exists=lambda:True)
def main(*argv):
  sys.argv=['policy',*argv];sys.stderr=errors=io.StringIO()
  try: p.main();return {'ok':True,'stderr':errors.getvalue()}
  except Exception as error: return {'ok':False,'error':type(error).__name__}
  finally: sys.stderr=sys.__stderr__
old=' '.join(p.jumps(4)[0])
${scenario}
`]));
}

test('an upgrade keeps the old jump in place, adds the rest in one write per IP version and then writes nothing', async () => {
  const r = await firewall(`
tables['iptables']['DOCKER-USER']=[old,'-s 10.0.0.0/8 -j DROP']
tables['iptables']['TWO-METADATA']=['-A TWO-METADATA -j REJECT --reject-with icmp-port-unreachable']
first=main();count=len(writes);second=main()
print(json.dumps({'first':first,'second':second,'writes':writes,'count':count,'tables':tables,'old':old}))`);
  expect([r.first.ok, r.second.ok, r.count, r.writes.length]).toEqual([true, true, 2, 2]);
  const v4 = r.tables.iptables['DOCKER-USER'] as string[], v6 = r.tables.ip6tables['DOCKER-USER'] as string[];
  expect(r.old).toBe('-d 169.254.169.254/32 -p tcp -m multiport --dports 80,443 -j TWO-METADATA');
  expect(v4.filter(rule => rule === r.old)).toHaveLength(1);
  expect(v4).toContain('-s 10.0.0.0/8 -j DROP');
  expect(v4).toContain('-d 168.63.129.16/32 -p tcp -m multiport --dports 80,32526 -j TWO-METADATA');
  expect(v4).toContain('-d 100.100.100.200/32 -p tcp -m multiport --dports 80,443 -j TWO-METADATA');
  expect(v6).toContain('-d fd00:ec2::254/128 -p tcp -m multiport --dports 80,443 -j TWO-METADATA');
  expect([v4.length, v6.length]).toEqual([6, 3]);
  expect(v4.concat(v6).join('\n')).not.toMatch(/\b53\b/);
  expect(r.tables.ip6tables.FORWARD).toEqual(['-j DOCKER-USER']);
  expect(r.tables.ip6tables['TWO-METADATA']).toEqual(['-A TWO-METADATA -j REJECT --reject-with icmp6-port-unreachable']);
  // Nothing is deleted, and DOCKER-USER is never declared, which would flush it.
  for (const [, input] of r.writes) expect(input).not.toMatch(/^-D|^:DOCKER-USER|-F DOCKER-USER/m);
});

test('a host without IPv6 filtering gets the IPv4 rules, and a failing ip6tables never stops Docker', async () => {
  const off = 'p.IPV6=types.SimpleNamespace(exists=lambda:False)';
  for (const state of ["broken['ip6tables']='missing'", "broken['ip6tables']=3", off]) {
    const r = await firewall(`
${state}
print(json.dumps({'runs':[main('--initialize'),main()],'v4':tables['iptables']['DOCKER-USER'],'writes':[w[0] for w in writes]}))`);
    expect(r.runs).toEqual([{ ok: true, stderr: '' }, { ok: true, stderr: '' }]);
    expect(r.v4).toHaveLength(5);
    expect(r.writes).toEqual(['iptables']);
  }
  const r = await firewall(`
broken['ip6tables-restore']=1
print(json.dumps({'start':main('--initialize'),'refresh':main(),'v4':tables['iptables']['DOCKER-USER']}))`);
  expect(r.start).toEqual({ ok: true, stderr: 'IPv6 metadata rules not installed (CalledProcessError)\n' });
  expect(r.refresh).toEqual({ ok: false, error: 'CalledProcessError' });
  expect(r.v4).toHaveLength(5);
});

test('allow rules follow the address family of the workload', async () => {
  const r = await firewall(`
c={'Name':'/api','Config':{'Labels':{'cloud-metadata':'allow'}},'State':{'Running':True},'HostConfig':{'NetworkMode':'edge'}}
peers=lambda c:[('172.18.0.2','vethabc'),('fd00:1::2','vethabc')]
print(json.dumps([p.rules([c],peers,set()),p.rules([c],peers,set(),6)]))`);
  expect(r.map((rules: string[]) => rules[0])).toEqual([
    '-A TWO-METADATA -s 172.18.0.2/32 -m physdev --physdev-in vethabc -j ACCEPT',
    '-A TWO-METADATA -s fd00:1::2/128 -m physdev --physdev-in vethabc -j ACCEPT']);
});
