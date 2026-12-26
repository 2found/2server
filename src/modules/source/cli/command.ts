import { defaultNetwork,masterAddress } from '../../cluster/domain/placement';
import { lstat,mkdir,open,writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname,join,resolve } from 'node:path';
import { resourceCommand } from '../../../cli/resources';
import { markChanging } from '../../../shared/infrastructure/interrupt';
import { operatorState } from '../../../shared/infrastructure/operator-state';
import { removeTemp,tempDir } from '../../../shared/infrastructure/temp';
import { readData } from '../../../shared/infrastructure/serialization';
import { vmSecret } from '../../../shared/infrastructure/vm-secrets';
import { bindWorkload } from '../../apps/application/bind-workload';
import { currentGeneration,deployApp } from '../../apps/application/deploy';
import { resolveEnv } from '../../apps/application/environment';
import { imageReference } from '../../apps/domain/image';
import { appSchema } from '../../apps/domain/schema';
import { confirmComposeMigrations,validateTemplate } from '../../apps/infrastructure/compose';
import { resolveImage } from '../../apps/infrastructure/images';
import { configSchema,type Config } from '../../config/application/config';
import { readConfig } from '../../config/infrastructure/file';
import { appResources } from '../../control/application/scope';
import { connectedCommand } from '../../control/application/session';
import { secretKeys } from '../../control/domain/secrets';
import { findConnection } from '../../control/infrastructure/files';
import { planSourceDomains } from '../../domains/application/reconcile';
import { domainChanges,verifyUnchanged } from '../../domains/application/unchanged';
import { domainSchema } from '../../domains/domain/schema';
import { preflightEdge } from '../../domains/infrastructure/edge';
import { movedSatellites } from '../../extensions/application/bindings';
import { deployExtension } from '../../extensions/application/deploy';
import { SatelliteFailure } from '../../extensions/application/satellites';
import { configFileRefs,configFileSchema,MAX_CONFIG_FILE_BYTES,type ConfigFile } from '../../extensions/domain/config-files';
import { extensionByName,extensionCliNames,extensionFor,extensionForCliName,extensionRegistry,withExtensionDomains } from '../../extensions/application/registry';
import { documentAdvisories } from '../application/advisories';
import { parseDocument } from '../application/documents';
import type { Document } from '../domain/document';
import type { PlanDecision } from '../../extensions/domain/types';
import { appTemplate,extensionTemplate,serverTemplate,serviceTemplate,templateApp } from '../application/templates';
import { pullTemplateImages,templateImages } from '../application/template-images';
import { assertBindings,authoritativeApp } from "../domain/app";
import { changes,domainActions } from '../domain/changes';
import { canonical,isPlanId } from '../domain/plan-id';
import { planApproval } from '../application/plan-approval';
import { serviceSchema } from '../../extensions/domain/service';
import { reconcileZone } from '../../zones/application/reconcile';
import { isJson,report,sessionRevision } from '../../../shared/cli/output';
import { coded,usageError } from '../../../shared/domain/codes';
import { redact } from '../../../shared/infrastructure/redact';
import { invalidFile } from '../../../shared/infrastructure/operator-file';

export const fileHelp=`Source configuration (YAML or JSON):
  2srv init server NAME -o server.local.json  # empty bootstrap manifest; edit SSH
  2srv init app NAME -o app/2server/deploy.yaml  # app + domain; edit image/hostname
  2srv validate -f app/2server/deploy.yaml
  2srv apply -f platform/zone.yaml [--apply]  # Cloudflare zone policy; no workload restart
  2srv <plan|apply|deploy|delete|get|rollback> -f FILE [--connection FILE|--ssh user@host] [--apply]
  delete -f FILE --purge [--apply]  # template App/Service: removes owned data, also after a plain delete
  apply/deploy: [--image repository:tag|repository@sha256:...] [--migrations-applied]
  apply/deploy/delete --apply --if-plan ID  # only the change that the plan with this id showed
  native template App / kind: SootSource: deploy -f FILE --apply  # plans and applies in one step
    it asks before replacing edits made on the instance; --replace-edits answers yes (CI)
    offline review: plan --plan-output PRIVATE_FILE; deploy --plan-file PRIVATE_FILE --apply
  2srv init soot-source ID --runtime APP -o REPO/soot-source/deploy.yaml  # beside soot spawn --source ID
  2srv init extension NAME -o platform/NAME.yaml  # NAME: ${extensionCliNames()}
  2srv init service NAME -o platform/NAME.yaml   # arbitrary single-container extension
  2srv secret list [--app NAME]
  2srv secret set [--app NAME] --env-file /private/secrets.env [--apply]
  2srv secret delete [--app NAME] --key KEY [--apply]
  Connection discovery: nearest .2server/connection.yaml (legacy .json supported).
  Tags are resolved from the registry on every plan/apply; no cached-tag fallback.`;
export const fileOperations={connectedCommand,currentGeneration,deployApp,resolveEnv,preflightEdge,resourceCommand,resolveImage,planSourceDomains,deployExtension,reconcileZone,domainChanges,verifyUnchanged};
function parseArgs(args:string[]) {
 const result:Record<string,string>={};
 for(let i=1;i<args.length;i++) {
  const flag=args[i]==='--file'?'-f':args[i];
  if(!['-f','--image','--connection','--ssh','--port','--identity','--apply','--migrations-applied','--plan-output','--plan-file','--purge','--replace-edits','--if-plan'].includes(flag)) throw usageError(`unknown option ${flag}`,`Run 2srv ${args[0]} --help`);
  if(flag in result) throw usageError(`${flag} is given twice`);
  if(['--apply','--migrations-applied','--purge','--replace-edits'].includes(flag)) result[flag]='true';
  else { const value=args[++i]; if(!value||value.startsWith('-')) throw usageError(`Missing ${flag}`);result[flag]=value; }
 }
 if(!result['-f']) throw usageError('Specify a source config with -f FILE');
 return result;
}
// configFiles name files beside the App file; their text (never a secret
// value) becomes part of the App's desired state, so the VM holds what ran.
// `init` never replaces a file of the operator.
async function writeNew(file:string,content:string,mode:number) {
  await writeFile(file,content,{flag:'wx',mode}).catch(error=>{throw (error as NodeJS.ErrnoException).code==='EEXIST'?usageError(`${file} already exists; init does not overwrite it`,'Choose another file with -o, or remove that one first'):error;});
}

async function loadConfigFiles(path:string,doc:Document):Promise<ConfigFile[]|undefined> {
 if(doc.kind!=='Extension'||!doc.configFiles?.length)return undefined;
 if(!doc.template||!extensionForCliName(doc.template)?.stateful)throw coded('E_INVALID_FILE','configFiles require a named App whose template runs a container');
 return Promise.all(doc.configFiles.map(async f=>{
  const file=Bun.file(resolve(dirname(path),f.source));
  if(!await file.exists())throw coded('E_INVALID_FILE',`Config file not found: ${f.source}`);
  if(file.size>MAX_CONFIG_FILE_BYTES)throw coded('E_INVALID_FILE',`Config file ${f.source} exceeds 256 KiB`);
  const content=await file.text();
  for(const key of configFileRefs(content))if(!doc.secrets[key])throw coded('E_INVALID_FILE',`Declare secrets.${key}; ${f.source} references it`);
  return configFileSchema.parse({mountPath:f.mountPath,content});
 }));
}
const configFileSummary=(files?:ConfigFile[])=>files?.map(f=>({mountPath:f.mountPath,bytes:Buffer.byteLength(f.content),sha256:new Bun.CryptoHasher('sha256').update(f.content).digest('hex')}));
function redacted(value:unknown):unknown {
 if(Array.isArray(value)) return value.map(redacted);
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,k==='env'||k==='environment'?Object.fromEntries(Object.keys(v as object).map(key=>[key,'<value hidden>'])):redacted(v)]));
 return value;
}
// Not prompt(): it blocks the process, and a signal would wait for the answer.
function askLine(question:string):Promise<string|null> {
 process.stdout.write(`${question} `);
 return new Promise(resolve=>{
  const done=(answer:string|null)=>{process.stdin.off('data',read).off('end',end).pause();resolve(answer);};
  const read=(data:Buffer)=>done(data.toString().split('\n')[0]!),end=()=>done(null);
  process.stdin.once('data',read).once('end',end).resume();
 });
}
// One-step deploy: plan and apply in the same locked session. A plan that
// replaces nothing on the instance is approved as-is; one that would discard
// edits made on the instance needs --replace-edits or the operator typing the
// name at an interactive terminal. Plan files remain the offline review path.
export async function decidePlan(planned:{artifact:unknown;decision?:PlanDecision},label:string,o:Record<string,string>,
  ask:(question:string)=>string|null|Promise<string|null>=question=>!isJson()&&process.stdin.isTTY&&process.stdout.isTTY?askLine(question):null):Promise<unknown> {
 const d=planned.decision;
 if(!d)throw coded('E_CONFIRM','This deployment needs a reviewed plan: plan --plan-output PRIVATE_FILE, review it, then deploy --plan-file PRIVATE_FILE --apply');
 console.log(`${d.kind==='replace'?'Review':'Plan'}: ${d.message}.`);
 if(d.kind==='replace'&&!o['--replace-edits']) {
  const answer=await ask(`Type ${label} to replace them (anything else cancels):`);
  if(answer===null)throw coded('E_CONFIRM',`${d.message}. Re-run with --replace-edits to replace them, or review a plan file (plan --plan-output)`);
  if(answer.trim()!==label)throw coded('E_CONFIRM','Not confirmed; nothing was changed');
 }
 return d.approve(planned.artifact);
}
async function readPlanFile(file:string):Promise<string> {
 // Reject links, loose permissions and oversized private review artifacts.
 const target=resolve(file),st=await lstat(target);
 if(!st.isFile()||st.nlink!==1||(st.mode&0o077)||st.size>1024*1024)throw coded('E_INVALID_FILE','Plan artifact must be a private regular file below 1 MiB');
 const opened=await open(target,constants.O_RDONLY|constants.O_NOFOLLOW);
 try {const now=await opened.stat();if(now.ino!==st.ino||now.dev!==st.dev)throw coded('E_SERVER_CHANGED','Plan artifact changed');return await opened.readFile('utf8');}
 finally{await opened.close();}
}
// A SootSource slice never changes VM control state: plan reads the runtime,
// apply stages and commits through the installed App's C3 lease.
async function sootSourceCommand(command:string,o:Record<string,string>,path:string,doc:Extract<Document,{kind:'SootSource'}>):Promise<boolean> {
 // Dispatch by capability: only the Soot template deploys source slices.
 const slice=extensionRegistry.find(e=>e.sourceSlice)?.sourceSlice;
 if(!slice)throw new Error('This build has no Soot source deployment');
 if(!['validate','plan','apply','deploy'].includes(command))throw usageError('SootSource supports validate, plan and apply/deploy; remove a source by deploying it with fewer Soots');
 if(o['--image']||o['--migrations-applied']||o['--purge'])throw usageError('SootSource inputs are declared in the document');
 const input={path,document:doc};
 await slice.validate(input);
 if(command==='validate'){report({valid:true,kind:'SootSource',name:doc.metadata.name,config:path});console.log(`Valid SootSource: ${doc.spec.source??doc.metadata.name} for App/${doc.spec.runtime}; config=${path}`);return true;}
 if(o['--apply']&&command==='plan')throw usageError('--apply is only valid for mutating commands');
 if(o['--plan-output']&&(o['--apply']||o['--plan-file']))throw usageError('--plan-output requires a read-only source plan');
 if(o['--plan-file']&&!o['--apply'])throw usageError('--plan-file requires deploy --apply');
 if(o['--replace-edits']&&(!o['--apply']||o['--plan-file']))throw usageError('--replace-edits applies to a one-step deploy --apply without a plan file');
 const conn:string[]=[];
 for(const flag of ['--connection','--ssh','--port','--identity'])if(o[flag])conn.push(flag,o[flag]);
 const connection=o['--connection']?resolve(o['--connection']):o['--ssh']??await findConnection();
 if(!connection)throw coded('E_NOT_CONNECTED','No connection found; run 2srv connect --ssh user@host, or pass --connection FILE');
 if(!conn.length)conn.push('--connection',connection);
 const dir=await tempDir('2server-document-');
 try {
  const pending=join(dir,'spec.json');await writeFile(pending,JSON.stringify(doc),{mode:0o600});
  const mutate=!!o['--apply'];
  await fileOperations.connectedCommand(['file-action','--spec',pending,...conn,...(mutate?['--apply']:[])],async internal=>{
   const c=await readConfig(internal.at(-1)!);
   console.log(`Config: ${path}\nConnection: ${connection}\nServer: ${c.name}\nResource: SootSource/${doc.spec.source??doc.metadata.name} -> App/${doc.spec.runtime}`);
   const bound=c.extensionApps[doc.spec.runtime]?extensionFor(c,doc.spec.runtime)?.sourceSlice:undefined;
   if(!bound)throw usageError(`App/${doc.spec.runtime} is not an installed Soot runtime; apply its App file first`);
   const id=doc.spec.source??doc.metadata.name;
   if(!mutate) {
    const result=await bound.plan({...input,config:c});
    if(o['--plan-output']){
     const target=resolve(o['--plan-output']);await mkdir(dirname(target),{recursive:true,mode:0o700});
     await writeFile(target,JSON.stringify(result.artifact,null,2)+'\n',{mode:0o600,flag:'wx'});
    }
    console.log(JSON.stringify(result.summary,null,2));
    console.log(`${result.decision.message}.\nDeploy: 2srv deploy -f ${path} --apply${result.decision.kind==='replace'?' (asks before replacing; --replace-edits in CI)':''}`);return;
   }
   let artifact:unknown;
   if(o['--plan-file'])artifact=await readPlanFile(o['--plan-file']);
   else {const planned=await bound.plan({...input,config:c});console.log(JSON.stringify(planned.summary,null,2));artifact=await decidePlan(planned,id,o);}
   await markChanging();
   const result=await bound.apply({...input,config:c,artifact});console.log(JSON.stringify(result.summary,null,2));
   if(result.status!=='applied')throw new Error(`SootSource deployment ${result.status}; inspect the runtime receipt before retrying`);
  },{marksChanges:true,operation:`${command} SootSource/${doc.spec.source??doc.metadata.name}`});
 } finally {await removeTemp(dir);}
 return true;
}
export async function fileCommand(args:string[]):Promise<boolean> {
 if(args[0]==='init'&&args[1]==='soot-source') {
  if(args.length!==7||args[3]!=='--runtime'||args[5]!=='-o')throw usageError('Use init soot-source ID --runtime APP -o FILE');
  const [id,runtime,file]=[args[2],args[4],resolve(args[6])];
  if(!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id))throw usageError(`Source id ${JSON.stringify(id)} must be lower-case letters, digits, - or _ (it names sources.d/<id>)`);
  if(!/^[a-z][a-z0-9-]{0,47}$/.test(runtime))throw usageError(`--runtime ${JSON.stringify(runtime)} must name the installed Soot App`);
  // Source ids may start with a digit (2found); 2server names may not.
  const name=/^[a-z][a-z0-9-]{0,47}$/.test(id)?id:('source-'+id.replaceAll('_','-')).slice(0,48);
  const doc={apiVersion:'2server.app/v1',kind:'SootSource',metadata:{name},spec:{runtime,bundle:'.',...(name===id?{}:{source:id})}};parseDocument(doc);
  await mkdir(dirname(file),{recursive:true});
  await writeNew(file,`# One repository's Soot slice (sources.d/${id}) on the Soot runtime App/${runtime}.\n# The bundle is this directory: soot spawn --source ${id} <dir>; after edits run\n# soot bundle --refresh <dir>, then: 2srv deploy -f <this file> --apply\n`+`apiVersion: 2server.app/v1\nkind: SootSource\nmetadata: {name: ${name}}\nspec:\n  runtime: ${runtime}\n  bundle: "."\n${name===id?'':`  source: "${id}"\n`}`,0o644);
  console.log(`Created SootSource/${id} -> App/${runtime}; its bundle is ${dirname(file)}.\nDeploy: 2srv deploy -f ${args[6]} --apply`);return true;
 }
 if(args[0]==='init'&&args[1]==='app'&&args.includes('--template')) {
  if(args.length!==7||args[3]!=='--template'||args[5]!=='-o')throw usageError('Use init app NAME --template TEMPLATE -o FILE');
  const file=resolve(args[6]),d=templateApp(args[2],args[4]);
  await mkdir(dirname(file),{recursive:true});await writeNew(file,Bun.YAML.stringify(d,null,2)+'\n',0o644);
  const source=extensionForCliName(args[4])?.source;
  console.log(`Created App/${args[2]} from ${args[4]}; ${source?.initHint??`set secrets with secret set --app ${args[2]} --env-file FILE --apply`}`);return true;
 }
 if(args[0]==='init') {
  if(args.length!==5||!['server','app','extension','service'].includes(args[1])||args[3]!=='-o')throw usageError('Use init server|app|extension|service NAME -o FILE');
  const templates={server:serverTemplate,app:appTemplate,service:serviceTemplate,extension:extensionTemplate};
  const d=templates[args[1] as keyof typeof templates](args[2]);const file=resolve(args[4]);
  if(args[1]==='server'&&!file.endsWith('.json'))throw usageError('Bootstrap server manifests use .json; source App/Extension files also support YAML');
  await mkdir(dirname(file),{recursive:true});await writeNew(file,file.endsWith('.json')?JSON.stringify(d,null,2)+'\n':Bun.YAML.stringify(d,null,2)+'\n',args[1]==='server'?0o600:0o644);
  console.log(`Created ${file}; ${args[1]==='server'?'put the address and SSH user of your VM in it':'edit it, and store the secrets it declares with 2srv secret set'} before --apply.`);
  if(args[1]==='app')console.log('The App has a network of its own (isolated: true): name the services it uses in spec.bindings, or it cannot reach them.');
  return true;
 }
 if(!args.includes('-f')&&!args.includes('--file')&&args[0]!=='apply')return false;
 if(!['validate','plan','apply','deploy','delete','get','rollback'].includes(args[0]) || (args[1]&&!args[1].startsWith('-')))return false;
 const o=parseArgs(args),path=resolve(o['-f']);
 // A document that does not fit the server it describes is the operator's file.
 const composed=<T>(parse:()=>T):T=>{try{return parse();}catch(e){throw invalidFile(o['-f'],e);}};
 const doc=parseDocument(await readData(path));
 const configFiles=await loadConfigFiles(path,doc);
 const native=doc.kind==='Extension'?extensionForCliName(doc.template??doc.metadata.name)?.sourceDeployment:undefined;
 const ifPlan=o['--if-plan'];
 if(ifPlan!==undefined) {
  if(!['apply','deploy','delete'].includes(args[0])||!o['--apply'])throw usageError('--if-plan applies to deploy, apply or delete -f FILE with --apply');
  if(!isPlanId(ifPlan))throw usageError('--if-plan takes the plan id that plan printed, or at least its first 12 characters');
  // Where the change is not two desired documents there is nothing to compare, so refuse.
  if(doc.kind==='SootSource'||(args[0]!=='delete'&&native))throw usageError('This deployment has no plan id; review a plan file with plan --plan-output, then deploy --plan-file');
  if(doc.kind==='Extension'&&extensionForCliName(doc.template??doc.metadata.name)?.source)throw usageError('This template deploys through its provider and has no plan id; --if-plan cannot be checked');
 }
 if(doc.kind==='SootSource')return sootSourceCommand(args[0],o,path,doc);
 if((o['--plan-output']||o['--plan-file'])&&!native)throw usageError('Reviewed plan files require a native source-deployment capability');
 if(o['--plan-output']&&(!['plan','apply','deploy'].includes(args[0])||o['--apply']||o['--plan-file']))throw usageError('--plan-output requires a read-only source plan');
 if(o['--plan-file']&&(!['apply','deploy'].includes(args[0])||!o['--apply']))throw usageError('--plan-file requires apply/deploy --apply');
 if(o['--replace-edits']&&(!native||!['apply','deploy'].includes(args[0])||!o['--apply']||o['--plan-file']))throw usageError('--replace-edits applies to a one-step native deploy --apply without a plan file');
 if(native&&(o['--image']||o['--migrations-applied']))throw usageError('Native reviewed source inputs must be declared in the document');
 if(native&&doc.kind==='Extension'&&['validate','plan','apply','deploy'].includes(args[0]))await native.validate({path,document:doc});
 if(o['--apply']&&['validate','plan','get'].includes(args[0]))throw usageError('--apply is only valid for mutating commands');
 if(o['--purge']&&(args[0]!=='delete'||!(doc.kind==='Service'||(doc.kind==='Extension'&&doc.template))))throw usageError('--purge applies to delete of a template App or Service file');
 if(o['--image']&&doc.kind!=='App')throw usageError('--image is only valid for App files');
 if(o['--migrations-applied']&&doc.kind!=='App')throw usageError('--migrations-applied is only valid for App files');
 if(!['apply','deploy','plan'].includes(args[0])&&(o['--image']||o['--migrations-applied']))throw usageError('Image/migration overrides require plan/apply/deploy');
 let runtime:Record<string,unknown>|undefined;
 if(doc.kind==='App'&&doc.runtimeFile) {
  runtime=await readData(resolve(dirname(path),doc.runtimeFile)) as Record<string,unknown>;
  if(!runtime||typeof runtime!=='object'||Array.isArray(runtime)||'x-2server' in runtime)throw coded('E_INVALID_FILE','runtimeFile must be a public Compose object without control metadata');
  const a=authoritativeApp(doc,'example/app@sha256:'+'a'.repeat(64),runtime);
  validateTemplate({...runtime,'x-2server':{}} as any,a);
 }
 if(['validate','plan','apply','deploy'].includes(args[0]))for(const note of documentAdvisories(doc))console.warn(`Advisory: ${note}`);
 if(args[0]==='validate') {report({valid:true,kind:doc.kind==='Extension'&&doc.template?'App':doc.kind,name:doc.metadata.name,config:path});console.log(`Valid ${doc.kind==='Extension'&&doc.template?'App':doc.kind}: ${doc.metadata.name}; config=${path}`);return true;}
 const source=doc.kind==='Extension'?extensionForCliName(doc.template??doc.metadata.name)?.source:undefined;
 if(source&&doc.kind==='Extension') {
  if(!source.operations.includes(args[0]))throw usageError(`This template supports ${source.operations.join('/')} from its source file; retirement requires its provider workflow`);
  const mutate=['apply','deploy'].includes(args[0])&&!!o['--apply'];
  const run=async(config?:Config)=>{
    if(mutate)await markChanging();
    const result=await source.run({operation:args[0],spec:doc.spec,instance:doc.metadata.name,template:doc.template??doc.metadata.name,apply:mutate,config});
    console.log(JSON.stringify(result,null,2));
    if(!mutate&&args[0]!=='get')console.log(source.planMessage);
  };
  if(o['--connection']||o['--ssh']) {
    if(source.connection==='none')throw usageError('This template does not use a VM connection');
    const conn=['--connection','--ssh','--port','--identity'].filter(flag=>o[flag]).flatMap(flag=>[flag,o[flag]]);
    // Credentials only: never publish external workload state or acquire a VM
    // mutation lock, even when the provider operation itself uses --apply.
    await fileOperations.connectedCommand(['extension-credentials',...conn],async internal=>{
      await run(await readConfig(internal.at(-1)!));
    });
  } else {
    if(o['--port']||o['--identity'])throw usageError('SSH options require --ssh or --connection');
    await run();
  }
  return true;
 }
 const conn:string[]=[];
 for(const flag of ['--connection','--ssh','--port','--identity'])if(o[flag])conn.push(flag,o[flag]);
 const connection=o['--connection']?resolve(o['--connection']):o['--ssh']??await findConnection();
 if(!connection)throw coded('E_NOT_CONNECTED','No connection found; run 2srv connect --ssh user@host, or pass --connection FILE');
 if(!conn.length)conn.push('--connection',connection);
 const dir=await tempDir('2server-document-');
 try {
  const pending=join(dir,'spec.json');await writeFile(pending,JSON.stringify(doc),{mode:0o600});
  const mutate=['apply','deploy','delete','rollback'].includes(args[0])&&!!o['--apply'];
  // Called right before each first effect: until then an interrupted run changed nothing.
  const begin=async()=>{if(mutate)await markChanging();};
  // Docker resolves each pull's returned digest; the shared layer cache does
  // not need a control lock, including plans that resolve mutable tags.
  const resources = doc.kind==='App' && ['apply','deploy','rollback'].includes(args[0])
    ? appResources({name:doc.metadata.name,compose:doc.spec.compose}) : doc.kind==='Domain' ? ['domains'] : undefined;
  // Preparation reuses a read-only session so VM credentials never escape their
  // existing lifetime. Revalidate everything against a fresh locked snapshot.
  const checkDependencies = (c:Config) => {
   for(const r of doc.requires) {
    const key=extensionByName(r.name)?.name??extensionForCliName(r.name)?.name??r.name;
    if(r.kind==='App'?!c.apps.some(a=>a.name===r.name)&&!c.extensionApps[r.name]&&!c.extensions.services[r.name]:!(c.extensions as Record<string,unknown>)[key]&&!c.extensions.services[key])throw coded('E_INVALID_FILE',`Missing dependency ${r.kind}/${r.name}; apply its file first`);
   }
  };
  const prepareApp = async (c:Config) => {
   if(doc.kind!=='App')throw usageError('Expected an image App');
   const name=doc.metadata.name;
   if(c.extensionApps[name] || c.extensions.services[name])throw usageError('Installed app uses a template or service, not an image App');
   checkDependencies(c);
   const old=c.apps.find(a=>a.name===name);
   const provisional=await bindWorkload(c,authoritativeApp(doc,'example/app@sha256:'+'a'.repeat(64),runtime),old);
   assertBindings(old,provisional);
   await fileOperations.resolveEnv(provisional,c);
   if(provisional.preDeploy)await fileOperations.resolveEnv({name:provisional.name,env:{},secrets:provisional.preDeploy.secrets??{}},c);
   // Check cross-resource collisions before any registry download.
   configSchema.parse({...c,apps:[...c.apps.filter(a=>a.name!==name),provisional]});
   dns=await fileOperations.planSourceDomains(c,doc.domains);
   return provisional;
  };
  // The domains of this file as the server has them, apart from other resources'.
  const byName=(a:{name:string},b:{name:string})=>a.name.localeCompare(b.name);
  const configured=(c:Config,wanted:{name:string}[])=>c.domains.filter(d=>wanted.some(w=>w.name===d.name)).sort(byName);
  let prepared: {image:string;server:string} | undefined;
  // What Cloudflare would be asked to change, as the plan printed it.
  let dns: unknown;
  if(mutate && doc.kind==='App' && ['apply','deploy'].includes(args[0])) {
   const requested=o['--image']??doc.spec.image;imageReference.parse(requested);
   await fileOperations.connectedCommand(['file-action','--spec',pending,...conn],async internal=>{
    const c=await readConfig(internal.at(-1)!);
    await prepareApp(c);
    prepared={image:await fileOperations.resolveImage(c,requested,true),server:c.name};
   },{resources});
  }
  let pulled: {server:string;digests:Map<string,string>} | undefined;
  if(mutate && ['apply','deploy'].includes(args[0]) && (doc.kind==='Extension'||doc.kind==='Service')) {
   const images=templateImages(doc.spec,doc.kind==='Service'?serviceSchema:extensionForCliName(doc.template??doc.metadata.name)?.schema);
   if(images.written.length||images.defaults.length) await fileOperations.connectedCommand(['file-action','--spec',pending,...conn],async internal=>{
    const c=await readConfig(internal.at(-1)!);
    pulled={server:c.name,digests:await pullTemplateImages(images,(ref,pull)=>fileOperations.resolveImage(c,ref,pull))};
   });
  }
  let deployed='';
  await fileOperations.connectedCommand(['file-action','--spec',pending,...conn,...(mutate?['--apply']:[])],async (internal,session)=>{
   const manifest=internal.at(-1)!;let c=await readConfig(manifest);
   // The server as a delete or rollback left it, for the history record.
   let left:Config|undefined;
   console.log(`Config: ${path}\nConnection: ${connection}\nServer: ${c.name}\nResource: ${doc.kind==='Extension'&&doc.template?'App':doc.kind}/${doc.metadata.name}`);
   const named=doc.kind==='Extension'&&!!doc.template;
   const resource=named?'app':doc.kind==='Service'?'extension':doc.kind.toLowerCase();const extDoc=doc.kind==='Extension'?extensionForCliName(doc.template??doc.metadata.name):undefined;const name=named?doc.metadata.name:extDoc?.name??doc.metadata.name;
   // The `--json` answer: what would change, and after a deploy what did.
   const label=`${named?'App':doc.kind}/${doc.metadata.name}`;
   if(['plan','apply','deploy'].includes(args[0]))report({revision:sessionRevision(),resource:label,changes:[],domains:[],restarts:[]});
   else if(args[0]!=='get')report({resource:label,applied:mutate});
   const approve=planApproval({server:c.name,resource:label,apply:mutate,given:ifPlan,
    // The options that are part of the id: without them the preview has another one.
    preview:args[0]==='delete'?`delete -f ${o['-f']}${o['--purge']?' --purge':''}`:`plan -f ${o['-f']}${o['--image']?` --image ${o['--image']}`:''}`});
   if(mutate)session?.record?.({configPath:path,...(doc.kind==='App'&&args[0]!=='delete'&&args[0]!=='rollback'?{requestedImage:o['--image']??doc.spec.image}:{})});
   if(doc.kind==='Zone'){
    if(['delete','rollback'].includes(args[0]))throw usageError('Zone policies are retained; disable owned rules in the Zone file and apply. Explicit retirement stays in Cloudflare.');
    if(args[0]==='get'){const found={zone:doc.spec.zone,configured:c.cloudflare.zones?.[doc.spec.zone]??null};report(found);console.log(JSON.stringify(found,null,2));return;}
    {const {zone,...wanted}=doc.spec;report({changes:changes(c.cloudflare.zones?.[zone],wanted,'spec')});}
    await begin();
    const {zone:zoneName,...policy}=doc.spec;
    await fileOperations.reconcileZone(c,doc.spec,mutate,async live=>{
     // Cloudflare's answer counts by what it would change, not by its rule count.
     const actions=(part?:{changes:{name?:string;action:string}[]})=>part?.changes.map(({name,action})=>({name,action}))??null;
     await approve({before:c.cloudflare.zones?.[zoneName]??null,after:policy,domains:{zone:zoneName,plan:live.plan,cacheRules:actions(live.cacheRules),rateLimit:actions(live.rateLimit),wafRules:actions(live.wafRules)}});
    });
    if(mutate){
     c=configSchema.parse({...c,cloudflare:{...c.cloudflare,zones:{...c.cloudflare.zones,[zoneName]:policy}}});
     await Bun.write(manifest,JSON.stringify(c));
     deployed=`Deployed ${label}.`;
    }
    return;
   }
   if(doc.kind==='Extension'&&doc.template) {
    if(c.apps.some(a=>a.name===name))throw usageError('Installed app uses an image, not this template');
    if(c.extensionApps[name]&&c.extensionApps[name].template!==doc.template)throw usageError('Cannot change an installed app template');
   }
   if(['get','delete','rollback'].includes(args[0])) {
    if(args[0]==='rollback'&&doc.kind!=='App')throw usageError('Stateful extensions require their restore/update workflow');
    const before=await Bun.file(manifest).text();
    if(args[0]==='delete') {
     const wanted='domains' in doc?doc.domains:[];
     const installed=named?c.extensionApps[name]:doc.kind==='Service'?c.extensions.services[name]:doc.kind==='App'?c.apps.find(a=>a.name===name)
      :doc.kind==='Domain'?c.domains.find(d=>d.name===name):(c.extensions as Record<string,unknown>)[name];
     // A purge also removes data, found through the file when the entry is gone.
     await approve({before:installed??null,after:o['--purge']?{purge:true,document:doc,configFiles:configFiles??null}:null,domains:{before:configured(c,wanted)}});
    }
    if(o['--purge']&&!(named?c.extensionApps[name]:c.extensions.services[name])) {
     // A plain delete stops the workload and drops its manifest entry but keeps
     // its root, data and secrets, so the source file names what to purge. The
     // VM still requires this server's ownership markers before removing anything.
     c=configSchema.parse(named?{...c,extensionApps:{...c.extensionApps,[name]:{template:doc.template,spec:doc.spec,secrets:doc.secrets,webhooks:doc.webhooks,...(configFiles?{configFiles}:{})}}}
      :{...c,extensions:{...c.extensions,services:{...c.extensions.services,[name]:doc.spec}}});
     await Bun.write(manifest,JSON.stringify(c));
    }
    await begin();
    try {await fileOperations.resourceCommand([args[0],resource,doc.metadata.name,'-f',manifest,...(o['--purge']?['--purge']:[]),...(mutate?['--apply']:[])]);}
    catch(e){await Bun.write(manifest,before);throw e;}
    if(!mutate){await Bun.write(manifest,before);return;}
    left=await readConfig(manifest);
   } else {
    checkDependencies(c);
    if(doc.kind==='App') {
     const requested=o['--image']??doc.spec.image;imageReference.parse(requested);
     const old=c.apps.find(a=>a.name===name);
     if(prepared && prepared.server!==c.name)throw coded('E_SERVER_CHANGED','Server identity changed during image preparation; reconnect explicitly');
     const provisional=await prepareApp(c);
     const image=prepared?.image??await fileOperations.resolveImage(c,requested);
     const next=composed(()=>appSchema.parse({...provisional,image}));
     const updated=composed(()=>configSchema.parse({...c,apps:[...c.apps.filter(a=>a.name!==name),next]}));
     report({changes:changes(old,next,'spec'),domains:domainActions(c.domains,doc.domains),image,previous:old?.image??null});
     if(!old?.isolated!==!next.isolated)console.log(old?`network: ${old.isolated?'isolated → shared':'shared → isolated'}`:'network: isolated');
     console.log(JSON.stringify({requestedImage:requested,resolvedImage:image,before:redacted(old??null),after:redacted(next),domains:doc.domains},null,2));
     const domainsBefore=configured(c,doc.domains);
     await approve({before:old??null,after:next,domains:{before:domainsBefore,after:[...doc.domains].sort(byName),dns}});
     if(!mutate){console.log('Plan only; pass --apply to deploy. Registry image layers may have been pulled.');return;}
     confirmComposeMigrations(!!o['--migrations-applied']);
     try {await fileOperations.preflightEdge(withExtensionDomains(updated),false);await begin();await fileOperations.deployApp(updated,next);}
     finally {confirmComposeMigrations(false);}
     await Bun.write(manifest,JSON.stringify(updated)); c=updated;
     // Only for the answer: the rollout succeeded, so a failed read must not fail it.
     if(isJson())report({generation:await fileOperations.currentGeneration(c,name).catch(()=>null)});
     // Unchanged domains are only verified: no `domains` reservation, so another
     // app's deploy never waits behind this one's routine re-apply.
     const unchanged=doc.domains.length?await fileOperations.domainChanges(c,doc.domains,operatorState(c.name)):undefined;
     if(unchanged&&'auth' in unchanged&&await fileOperations.verifyUnchanged(c,doc.domains,unchanged.auth)) {
      console.log('Domains unchanged; verified origin and public routes without the domains lock');
     } else {
      if(unchanged)console.log(`Domains: ${'reason' in unchanged?unchanged.reason:'verification failed'}; reconciling under the domains lock`);
      if(doc.domains.length) {await session?.prepareDomains();c=await readConfig(manifest);}
      // Another command may have changed a domain of this file before the lock was ours.
      if(ifPlan!==undefined&&canonical(configured(c,doc.domains))!==canonical(domainsBefore))
       throw coded('E_PARTIAL',`${label} was released, but its domains changed on the server after the plan; they were not applied`,{hint:`Run plan -f ${o['-f']} again, review it, then deploy it`});
      for(const domain of doc.domains) {
       const f=join(dir,'domain.json');await Bun.write(f,JSON.stringify(domain));
       await fileOperations.resourceCommand([c.domains.some(d=>d.name===domain.name)?'update':'create','domain',domain.name,'-f',manifest,'--spec',f,'--apply']);
       c=await readConfig(manifest);
      }
     }
    } else {
     if(pulled && pulled.server!==c.name)throw coded('E_SERVER_CHANGED','Server identity changed during image preparation; reconnect explicitly');
     const spec:Record<string,any>=doc.kind==='Domain'?{...doc.spec,name}:structuredClone(doc.spec);
     // `expose` sits beside `spec` in the file; a Service entry holds both together.
     if(doc.kind==='Service'&&doc.expose)spec.expose=doc.expose;
     const published=doc.kind==='Extension'&&doc.template?{...(doc.expose?{expose:doc.expose}:{})}:{};
     if(doc.kind==='Domain')dns=await fileOperations.planSourceDomains(c,[domainSchema.parse({...doc.spec,name})]);
     if(doc.kind==='Extension') {
       // Named apps resolve their own VM namespace; legacy inputs retain global scope.
       const refs=doc.secrets;
       const required=new Set([...secretKeys([spec,doc.webhooks]),...(configFiles??[]).flatMap(f=>configFileRefs(f.content))]);
       for(const key of required)if(!refs[key])throw coded('E_INVALID_FILE',`Declare secrets.${key} in the extension file`);
       for(const [key,ref] of Object.entries(refs)) {
         if(!required.has(key))throw coded('E_INVALID_FILE',`Unused extension secret declaration ${key}`);
         if(!named&&key!==ref.key)throw coded('E_INVALID_FILE','Extension secret reference key must match its Env field');
         if(!(named?vmSecret(name,ref.key):process.env[ref.key]))throw coded('E_MISSING_SECRET',`Missing VM secret ${ref.key}; use 2srv secret set ${named?`--app ${name} `:''}--env-file FILE --apply`);
       }
     }
     if(doc.kind==='Extension'&&doc.template) {
       const preview=configSchema.parse({...c,extensionApps:{...c.extensionApps,[name]:{template:doc.template,spec,secrets:doc.secrets,webhooks:doc.webhooks,...(configFiles?{configFiles}:{}),...published}}});
       const generated=extensionFor(preview,name)?.domains?.(preview)??[];
       // Generated template domains are extension-owned, so inspect separately
       // from configSchema's user-domain collision check during reconciliation.
       dns=await fileOperations.planSourceDomains(c,doc.domains);
       if(generated.length) {
         const {cloudflareClient,inspectDomains}=await import('../../domains/application/reconcile');
         const {resolveOrigin}=await import('../../domains/infrastructure/origin');
         await resolveOrigin(preview);
         const own=(await inspectDomains(cloudflareClient(preview),{...preview,domains:generated})).map(p=>({domain:p.domain.name,hosts:p.domain.hosts,ssl:p.sslChange?'set zone Full (strict)':'keep strict'}));
         dns={file:dns,generated:own};
         console.log(JSON.stringify(own,null,2));
       }
     }
     if(doc.kind==='Extension'||doc.kind==='Service') {
       const pin=async(ref:string)=>ref.includes('@sha256:')?ref:`${ref}@${pulled?.digests.get(ref)??(await begin(),await fileOperations.resolveImage(c,ref)).split('@')[1]}`;
       if(typeof spec.image==='string')spec.image=await pin(spec.image);
       // A change already has its digests. A plan asks here, one registry pull per
       // tag on the VM, all at once.
       const images=(spec as Record<string,unknown>).images;if(images&&typeof images==='object')await Promise.all(Object.entries(images).map(async([key,value])=>{if(typeof value==='string')(images as Record<string,string>)[key]=await pin(value);}));
     }
     const existing=doc.kind==='Extension'?(named?c.extensionApps[name]?.spec:(c.extensions as Record<string,unknown>)[name]):doc.kind==='Service'?c.extensions.services[name]:c.domains.find(d=>d.name===name);
     if((doc.kind==='Extension'||doc.kind==='Service')&&existing) {
       const locked=doc.kind==='Service'?['dataPath']:(extDoc?.immutable??[]);
       for(const field of locked)if((existing as Record<string,unknown>)[field]!==(spec as Record<string,unknown>)[field])throw coded('E_INVALID_FILE',`Changing ${field} requires explicit stateful data migration; refusing implicit replacement`);
     }
     if(doc.kind==='Service'||(doc.kind==='Extension'&&doc.template)) {
       const entry=doc.kind==='Service'?c.extensions.services[name]:c.extensionApps[name], was=entry?.expose?.cluster, now=doc.expose?.cluster;
       if(was!==now)console.log(`${name}: ${now?`publish port ${now} on the cluster address ${masterAddress(c.cluster?.cidr??defaultNetwork.cidr)} (not on the internet)`:'stop publishing on the cluster address'}${entry?`\nRestarts ${name} once.`:''}`);
     }
     // Both sides as the server stores them, so a default is not a change.
     const entry=named?c.extensionApps[name]:undefined;
     const next=named?composed(()=>configSchema.parse({...c,extensionApps:{...c.extensionApps,[name]:{template:doc.template,spec,secrets:doc.secrets,webhooks:doc.webhooks,...(configFiles?{configFiles}:{}),...published}}})):undefined;
     {
      const domain=doc.kind==='Domain'?domainSchema.parse(spec):undefined;
      const changed=next?changes(entry,next.extensionApps[name],'')
        :changes(existing,doc.kind==='Service'?serviceSchema.parse(spec):domain??extDoc!.schema.parse(spec),'spec');
      const image=(value:unknown)=>(value as {image?:unknown}|undefined)?.image??null;
      report({changes:changed,
        domains:domainActions(c.domains,domain?[domain]:'domains' in doc?doc.domains:[]),
        restarts:existing&&changed.length&&doc.kind!=='Domain'?[doc.metadata.name]:[],
        ...(doc.kind==='Domain'?{}:{image:image(spec),previous:image(existing)})});
     }
     console.log(JSON.stringify({before:redacted(existing??null),after:redacted(spec),...(named&&(configFiles||c.extensionApps[name]?.configFiles)?{configFiles:{before:configFileSummary(c.extensionApps[name]?.configFiles)??null,after:configFileSummary(configFiles)??null}}:{})},null,2));
     if(!native) {
      const wanted='domains' in doc?[...doc.domains].sort(byName):[];
      let before:unknown=(named?entry:existing)??null;
      let after:unknown=next?next.extensionApps[name]:doc.kind==='Service'?serviceSchema.parse(spec):doc.kind==='Domain'?domainSchema.parse(spec):extDoc!.schema.parse(spec);
      // A singleton that takes webhooks replaces the server's list with the file's.
      if(doc.kind==='Extension'&&!named&&extDoc?.acceptsWebhooks) {
       before={spec:before,webhooks:c.extensions.webhooks,alertWebhookEnv:c.extensions.alertWebhookEnv??null};
       after={spec:after,webhooks:doc.webhooks,alertWebhookEnv:null};
      }
      await approve({before,after,domains:{before:configured(c,wanted),after:wanted,dns}});
     }
     if(doc.kind==='Extension'&&doc.template) {
       if(c.extensionApps[name]&&c.extensionApps[name].template!==doc.template)throw usageError('Cannot change an installed app template');
       const updated=next!;
       const capability=extensionFor(updated,name)?.sourceDeployment;
       if(capability) {
         const input={path,document:doc,config:updated};
         if(!mutate){
           const result=await capability.plan(input);
           if(o['--plan-output']){
             const target=resolve(o['--plan-output']);await mkdir(dirname(target),{recursive:true,mode:0o700});
             await writeFile(target,JSON.stringify(result.artifact,null,2)+'\n',{mode:0o600,flag:'wx'});
           }
           console.log(JSON.stringify(result.summary,null,2));
           if(result.decision)console.log(`${result.decision.message}.\nDeploy: 2srv deploy -f ${path} --apply${result.decision.kind==='replace'?' (asks before replacing; --replace-edits in CI)':''}`);
           return;
         }
         let artifact:unknown;
         if(o['--plan-file'])artifact=await readPlanFile(o['--plan-file']);
         else {const planned=await capability.plan(input);console.log(JSON.stringify(planned.summary,null,2));artifact=await decidePlan(planned,name,o);}
         await fileOperations.preflightEdge(withExtensionDomains(updated),false);
         await begin();
         const result=await capability.apply({...input,artifact});console.log(JSON.stringify(result.summary,null,2));
         if(result.status==='rejected'||result.status==='pending')throw new Error(`Native source deployment ${result.status}; inspect runtime receipt before retrying`);
         const applied=configSchema.parse({...updated,extensionApps:{...updated.extensionApps,[name]:{...updated.extensionApps[name],spec:result.spec}}});
         await Bun.write(manifest,JSON.stringify(applied));c=applied;
         if(result.status==='initialized')return;
         try {
           if(doc.domains.length){await session?.prepareDomains();c=await readConfig(manifest);}
           for(const domain of doc.domains) {
             const f=join(dir,'domain.json');await Bun.write(f,JSON.stringify(domain));
             await fileOperations.resourceCommand([c.domains.some(d=>d.name===domain.name)?'update':'create','domain',domain.name,'-f',manifest,'--spec',f,'--apply']);
             c=await readConfig(manifest);
           }
           await capability.verify?.({...input,config:c});
         }catch(e){throw coded('E_PARTIAL',`Native runtime deployment acknowledged; domain/TLS/API phase unresolved (${redact(String((e as Error)?.message??e))}). Inspect release status and private recovery before retrying.`);}
         return;
       }
       for(const line of await movedSatellites(c,updated,name))console.warn(line);
       if(!mutate){
         for(const line of await extensionFor(updated,name)?.stateful?.plan?.(updated,entry?.spec)??[])console.log(line);
         console.log('Plan only; pass --apply to deploy this app template.');return;
       }
       await begin();
       try {await fileOperations.deployExtension(updated,name,operatorState(c.name));}
       catch(e) {
         // It runs on the master, so the server has to know what it runs.
         if(e instanceof SatelliteFailure)await Bun.write(manifest,JSON.stringify(updated));
         throw e;
       }
       await Bun.write(manifest,JSON.stringify(updated));c=updated;
       for(const domain of doc.domains) {
         const f=join(dir,'domain.json');await Bun.write(f,JSON.stringify(domain));
         await fileOperations.resourceCommand([c.domains.some(d=>d.name===domain.name)?'update':'create','domain',domain.name,'-f',manifest,'--spec',f,'--apply']);
         c=await readConfig(manifest);
       }
     } else {
     const f=join(dir,'resource.json');await Bun.write(f,JSON.stringify(spec));
     const before=await Bun.file(manifest).text();
     if(doc.kind==='Extension'&&extDoc?.acceptsWebhooks)await Bun.write(manifest,JSON.stringify({...c,extensions:{...c.extensions,webhooks:doc.webhooks,alertWebhookEnv:undefined}}));
     await begin();
     try {await fileOperations.resourceCommand([existing?'update':'create',resource,doc.metadata.name,'-f',manifest,'--spec',f,...(mutate?['--apply']:[])]);}
     catch(e){await Bun.write(manifest,before);throw e;}
     if(!mutate)await Bun.write(manifest,before);
     }
    }
   }
   if(mutate) {
    const applied=doc.kind==='App'?(left??c).apps.find(a=>a.name===name):undefined;
    // A delete or rollback has already said what it did.
    if(!left)deployed=`Deployed ${label}${applied?`: ${applied.image}`:'.'}`;
    // Nothing is applied after a delete, and a purge leaves no copy of the file.
    session?.record?.({...(args[0]==='delete'?{}:{appliedConfig:doc.kind==='App'?applied:doc.spec}),...(o['--purge']?{}:{document:doc}),...(applied?{resolvedImage:applied.image}:{})});
   }
  },{resources,marksChanges:true,operation:`${args[0]} ${doc.kind==='Extension'&&doc.template?'App':doc.kind}/${doc.metadata.name}`});
  // Only when the server has saved it.
  if(deployed)console.log(deployed);
 } finally {await removeTemp(dir);}
 return true;
}
