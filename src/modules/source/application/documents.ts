import { z } from 'zod';
import { appSchema } from '../../apps/domain/schema';
import { domainSchema } from '../../domains/domain/schema';
import { extensionCliNames,extensionForCliName,unknownTemplate } from '../../extensions/application/registry';
import { documentSchema,type Document } from "../domain/document";
import { coded } from '../../../shared/domain/codes';
const invalid = (message: string) => coded('E_INVALID_FILE', message);
// A part parsed by itself still names its place in the file.
function under<T>(field:string,parse:()=>T):T {
 try{return parse();}
 catch(e){if(e instanceof z.ZodError)throw new z.ZodError(e.issues.map(i=>({...i,path:[field,...i.path]})));throw e;}
}
export function parseDocument(raw:unknown):Document {
 if(raw&&typeof raw==='object'&&!Array.isArray(raw)&&(raw as any).kind==='App'&&(raw as any).template)raw={...raw,kind:'Extension'};
 const {kind,spec}=(raw??{}) as {kind?:unknown;spec?:unknown};
 if((kind==='Extension'||kind==='Service') && spec && typeof spec==='object' && 'isolated' in spec)throw invalid('isolated applies to Apps from an image; template Apps and Services stay on the shared network');
 const d=documentSchema.parse(raw);
 if(d.kind==='App') {
  if([...Object.values(d.spec.secrets),...Object.values(d.spec.preDeploy?.secrets??{})].some(s=>s.provider!=='vm'))throw invalid('Source App files use provider: vm secret references; import values with secret set --app NAME');
  under('spec',()=>appSchema.parse({...d.spec,name:d.metadata.name,image:'example/app@sha256:'+'a'.repeat(64)}));
  if (!!d.spec.compose !== !!d.runtimeFile) throw invalid('Compose apps require explicit runtimeFile; native apps must omit it');
  if(d.spec.compose?.sourceFiles || d.spec.compose?.runtime || d.spec.compose?.generated !== undefined || d.spec.compose?.volumeBindings) throw invalid('Runtime control fields belong to VM state, not source documents');
  if(d.runtimeFile && (d.spec.capabilities.length || d.spec.healthCheck || d.spec.volumeMounts.length || Object.keys(d.spec.instanceEnv).length || Object.keys(d.spec.labels).length))throw invalid('Use one App file without compose/runtimeFile for capabilities, healthCheck, volumeMounts, instanceEnv and labels');
 }
 if(d.kind==='Extension') {
  const ext=extensionForCliName(d.template??d.metadata.name);
  if(!ext) throw d.template ? unknownTemplate(d.template) : coded('E_UNKNOWN_TEMPLATE', `Extension name must be ${extensionCliNames()} (use template with a named App)`);
  if(d.expose&&!d.template)throw invalid('expose applies to a named template App or a Service file');
  if(!ext.acceptsWebhooks&&d.webhooks.length)throw invalid('This template does not accept webhooks');
  if(d.template && !('dataPath' in d.spec)) {
    const defaults=under('spec',()=>ext.schema.parse(d.spec)) as Record<string,unknown>;
    if(defaults.dataPath)d.spec.dataPath=`/opt/2server/data/${d.metadata.name}`;
  }
  d.spec=under('spec',()=>ext.schema.parse(d.spec)) as Record<string,unknown>;
  ext.source?.validateDocument?.(d);
 }
 if(d.kind==='Service'&&extensionForCliName(d.metadata.name))throw invalid(`Service name ${d.metadata.name} conflicts with a declared extension`);
 if(d.kind==='Domain') under('spec',()=>domainSchema.parse({...d.spec,name:d.metadata.name}));
 return d;
}
