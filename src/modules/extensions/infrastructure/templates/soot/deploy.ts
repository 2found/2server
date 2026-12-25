import { readFileSync } from 'node:fs';
import type { Config } from '../../../../config/application/config';
import type { Domain } from '../../../../domains/domain/schema';
import { httpsRequest } from '../../../../domains/infrastructure/verify';
import { quote,ssh,sshArgs } from '../../../../../shared/infrastructure/process';
import { instanceSecret } from '../../../application/instance';
import { extensionProject,extensionRoot } from '../../../application/stateful';
import { instanceName,instanceRoot } from '../../../domain/instance';
import type { RuntimeReceipt } from './bundle';
import { goJSON,receiptSchema,RuntimeError,sha256,stateSchema,type DeployState,type Receipt } from './protocol';
import { z } from 'zod';

export const factsSchema=z.object({phase:z.enum(['absent','installed']),control_revision:z.string().regex(/^revisions\/[a-f0-9-]{36}$/),
  current:z.string(),image:z.string(),running:z.boolean()}).strict();
export type HostFacts=z.infer<typeof factsSchema>;
export const hostCode=readFileSync(new URL('./host.py',import.meta.url),'utf8');
export function identity(c:Config) {
  if(!c.instance)throw new Error('Soot requires an explicitly bound named instance');
  const spec=c.extensions.soot!;
  const instance=instanceName(c,'soot'),root=instanceRoot(c,extensionRoot('soot',c));
  if(spec.dataPath!==`/opt/2server/data/${instance}`)throw new Error('Soot state root must use its instance namespace');
  return {server:c.name,instance,root,data:spec.dataPath,container:extensionProject(c,'soot'),network:c.edge.network,owner:`${c.name}:${instance}:soot`};
}
export function operatorToken(c:Config):string {
  identity(c);
  const key=c.extensions.soot!.tokenEnv,value=instanceSecret(c,key);
  if(!value||value.length<32||!/^[A-Za-z0-9_-]+$/.test(value))throw new Error(`Missing valid VM secret ${key}; use secret set --app ${c.instance!.name} with a private env file`);
  return value;
}
// spec.secretEnv names app-scoped VM secrets the runtime reads from its
// environment (for example public_web.challenge_secret_env). They are written
// to a private env file before every start, so secret set + restart rotates them.
export function appEnv(c:Config):string|undefined {
  const s=c.extensions.soot!,keys=s.secretEnv??[];
  if(!keys.length)return undefined;
  return keys.map(key=>{
    if(key===s.tokenEnv)throw new Error(`secretEnv must not repeat tokenEnv ${key}`);
    const value=instanceSecret(c,key);
    // The value lands unquoted in a KEY=value env file, so it must stay free of
    // shell syntax; @ and % are not shell syntax and appear in PostgreSQL DSNs.
    if(!value||value.length>4096||!/^[A-Za-z0-9_.:+\/=@%-]+$/.test(value))throw new Error(`Missing or unsupported VM secret ${key}; use secret set --app ${c.instance!.name} (letters, digits and _.:+/=@%- only)`);
    return `${key}=${value}\n`;
  }).join('');
}
const starts=['initialize','handoff','restart','rotate-token'];
async function host(c:Config,input:Record<string,unknown>):Promise<any> {
  const env=starts.includes(input.action as string)?appEnv(c):undefined;
  const value=JSON.parse(await ssh(c,'sudo -n python3 -c '+quote(hostCode),JSON.stringify({...identity(c),...input,...(env===undefined?{}:{app_env:env})})));
  if(value.host_error)throw new Error(`Soot host ${/^[a-z_]{1,64}$/.test(value.host_error)?value.host_error:'operation_failed'}; inspect instance and replan`);
  return value;
}
async function api(c:Config,path:string,body?:unknown):Promise<any> {
  const result=await sootOperations.host(c,{action:'api',path,token:operatorToken(c),...(body===undefined?{}:{body})});
  if(result.error&&(result.error.code==='unauthorized'||result.status===401))throw new RuntimeError('unauthorized',`the runtime rejects VM secret ${c.extensions.soot!.tokenEnv}; after secret set, apply it with app ${c.instance?.name??'soot'} rotate-token --apply`);
  if(result.error)throw new RuntimeError(result.error.code,result.error.reason,result.error.message);
  return path==='/readyz'?result:result.value;
}
export const sootOperations={host,api,
  inspect: async(c:Config):Promise<HostFacts>=>factsSchema.parse(await sootOperations.host(c,{action:'inspect'})),
  state: async(c:Config):Promise<DeployState>=>stateSchema.parse(await sootOperations.api(c,'/v1/settings/deploy/state')),
  pause: async()=>{await Bun.sleep(1000);},
  publicPause: async()=>{await Bun.sleep(3000);},
};
export function runtimeIdentity(c:Config):string {
  return sha256(goJSON({version:1,instance:identity(c).instance,root:'/transactions',config:'/config',state:'/state',credentials:'/credentials',target:'/config/deployment.json'}));
}
// Bind the actual connected transport, including provider target identifiers;
// the control manifest's original SSH settings may differ from this session.
export const connectionDigest=(c:Config)=>sha256(goJSON(sshArgs(c,'')));
export function assertRuntime(c:Config,state:DeployState) {
  if(state.runtime_identity!==runtimeIdentity(c))throw new Error('runtime_identity_changed: instance/mount identity mismatch');
}
// The scratch runtime needs no root: host.py hands it its four writable mounts
// before every start (and back to root when an older release is restored).
export const SOOT_RUNTIME_USER='65532:65532';
export function supervisor(c:Config,image:string,release:string,initialize=false):Record<string,unknown> {
  const i=identity(c),s=c.extensions.soot!;
  const service={image,platform:'linux/amd64',container_name:i.container,user:SOOT_RUNTIME_USER,restart:'unless-stopped',stop_grace_period:'90s',
    mem_limit:`${s.memoryMb}m`,cpus:s.cpus,pids_limit:256,security_opt:['no-new-privileges:true'],cap_drop:['ALL'],
    read_only:true,tmpfs:['/tmp:rw,noexec,nosuid,size=64m'],
    labels:{'io.2server.owner':c.name,'io.2server.extension':i.instance,'io.2server.app':i.instance,'io.2server.release':release},
    env_file:[`${i.root}/credentials/operator.env`,...(s.secretEnv?.length?[`${i.root}/credentials/app.env`]:[])],environment:{SOOT_HOME:'/credentials/home'},
    entrypoint:['/bin/soot'],command:['serve','--config','/config/deployment.json','--instance-id',i.instance,
      '--transaction-root','/transactions','--config-root','/config','--state-root','/state','--credential-root','/credentials',
      '--runtime-receipt','/release/receipt.json',...(initialize?['--initialize-instance']:[])],
    volumes:[{type:'bind',source:`${i.root}/config`,target:'/config',bind:{create_host_path:false}},
      {type:'bind',source:`${i.root}/transactions`,target:'/transactions',bind:{create_host_path:false}},
      {type:'bind',source:i.data,target:'/state',bind:{create_host_path:false}},
      {type:'bind',source:`${i.root}/credentials`,target:'/credentials',bind:{create_host_path:false}},
      {type:'bind',source:`${i.root}/releases/${release}`,target:'/release',read_only:true,bind:{create_host_path:false}}],
    networks:[c.edge.network],logging:{driver:'json-file',options:{'max-size':'10m','max-file':'3'}},
  };
  // Compose interpolates dollars even in JSON; secret env is outside Compose.
  return JSON.parse(JSON.stringify({services:{[i.container]:service},networks:{[c.edge.network]:{external:true}}}).replaceAll('$','$$'));
}
export function releaseInput(c:Config,runtime:{receipt:RuntimeReceipt;receiptBytes:Buffer;receiptDigest:string},release:string,initialize=false) {
  return {release,image:c.extensions.soot!.image,package_digest:runtime.receipt.oci_manifest_digest.slice(7),
    receipt:runtime.receiptBytes.toString('base64'),receipt_digest:runtime.receiptDigest,compose:supervisor(c,c.extensions.soot!.image,release,initialize)};
}
export async function ready(c:Config,expected?:{source:string;pkg:string;request?:string}):Promise<DeployState> {
  let last:unknown;
  for(let n=0;n<60;n++) {
    try {
      await sootOperations.api(c,'/readyz');
      const state=await sootOperations.state(c);assertRuntime(c,state);
      if(expected&&(!state.baseline||state.baseline.source_digest!==expected.source||state.baseline.package_digest!==expected.pkg
        ||state.persisted_revision!==state.baseline.persisted_revision||state.active_revision!==state.baseline.active_revision
        ||!state.runtime_package_pins.includes(expected.pkg)))throw new Error('Acknowledged active deployment mismatch');
      return state;
    }catch(e){last=e;await sootOperations.pause();}
  }
  throw new Error(`Soot readiness failed; retained source/state and recovery fence require inspection${last instanceof RuntimeError?` (${last.code})`:''}`);
}
export async function settleReceipt(c:Config,request:string,initial:Receipt):Promise<Receipt> {
  let receipt=initial;
  for(let n=0;n<60&&receipt.state==='pending';n++) {
    await sootOperations.pause();
    try {receipt=receiptSchema.parse(await sootOperations.api(c,'/v1/settings/transactions/'+request));}
    catch(e){if(e instanceof RuntimeError)throw e;continue;} // read-only GET during listener handoff
    if(receipt.request_id!==request)throw new Error('Runtime transaction receipt changed request identity');
  }
  return receipt;
}
// DNS and Universal SSL can lag a freshly published host, and the operator's
// resolver may cache an earlier miss; retry and fall back to a DoH-resolved
// address before declaring the public phase unresolved.
export async function verifyPublic(c:Config,domains:Domain[],attempts=10) {
  const state=await ready(c);
  for(const domain of domains)for(const host of domain.hosts) {
    const endpoint='https://'+host;let last:unknown;
    for(let n=0;n<attempts;n++) {
      if(n)await sootOperations.publicPause();
      try {
        if((await httpsRequest(endpoint+'/readyz')).status!==200)throw new Error(`${host}: public HTTPS readiness failed`);
        if(![401,403].includes((await httpsRequest(endpoint+'/v1/settings/deploy/state')).status))throw new Error(`${host}: public API must reject missing bearer credentials`);
        const authenticated=await httpsRequest(endpoint+'/v1/settings/deploy/state','Bearer '+operatorToken(c));
        if(authenticated.status!==200)throw new Error(`${host}: public API authentication failed`);
        const publicState=stateSchema.parse(JSON.parse(authenticated.body));
        if(publicState.runtime_identity!==state.runtime_identity||publicState.active_revision!==state.active_revision||goJSON(publicState.baseline)!==goJSON(state.baseline))throw new RuntimeError('public_route_mismatch',`${host} is routed to a different runtime or receipt`);
        console.log(JSON.stringify({endpoint,status:'verified',activeRevision:publicState.active_revision}));last=undefined;break;
      }catch(e){if(e instanceof RuntimeError)throw e;last=e;}
    }
    if(last)throw last;
  }
}
export async function restart(c:Config) {
  operatorToken(c);const before=await sootOperations.state(c);assertRuntime(c,before);
  const facts=await sootOperations.inspect(c);
  if(facts.phase!=='installed')throw new Error('Runtime is not installed; use source plan/apply');
  // A bare runtime may have no complete-deployment baseline; it restarts on
  // the package it is already running.
  if(!before.runtime_package_pins.includes(facts.image.split('@sha256:')[1]??''))throw new Error('Package changed; use reviewed source plan/apply');
  await sootOperations.host(c,{action:'restart'});
  const after=await ready(c);
  if(after.active_revision!==before.active_revision||goJSON(after.baseline)!==goJSON(before.baseline))throw new Error('Restart acknowledgment changed; inspect runtime recovery');
}
function assertUnrouted(c:Config) {
  const i=identity(c);
  if(c.domains.some(d=>JSON.stringify([d.upstream,...d.routes.map(r=>r.upstream)]).includes(i.container+':')))throw new Error('Retire or reroute Soot domains before instance removal');
}
export async function retire(c:Config) {
  assertUnrouted(c);operatorToken(c);await sootOperations.host(c,{action:'retire'});
}
// Retire, then remove the owned root (config, transactions, credentials,
// releases), data store, container, unused release images and instance lock.
export async function purge(c:Config) {
  assertUnrouted(c);operatorToken(c);
  const r=await sootOperations.host(c,{action:'purge',image:c.extensions.soot!.image});
  return {container:r.container,extensionRoot:r.root,dataPath:r.data,images:{removed:r.images.removed,inUse:r.images.in_use},lock:r.lock};
}
