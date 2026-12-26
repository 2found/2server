import { join } from 'node:path';
import { CliError } from '../../../shared/domain/errors';
import { operatorState,requiredStateText } from '../../../shared/infrastructure/operator-state';
import type { ClusterNode } from '../../cluster/domain/schema';
import { type Config } from '../../config/application/config';
import { resolveBindings } from '../../extensions/application/bindings';
import { workerNodes } from '../domain/placement';
import { appSchema,type App } from '../domain/schema';

import { volumeName,type Color } from "../domain/workload";
export function placedNode(c:Config,a:Pick<App,'name'>,node:string):ClusterNode {
 const found=c.cluster?.nodes.find(n=>n.name===node);
 if(!found)throw new CliError('E_UNKNOWN_NODE',`${a.name}: placement names ${node}, which is not a node of ${c.name}`,{exit:2,hint:'List them with 2srv node list'});
 return found;
}
// Placement names infrastructure the schema cannot see. Checked here, so a
// source plan fails on an unknown node or an unexposed binding.
export function assertPlacement(c:Config,a:App):void {
 for(const node of workerNodes(a)) {
  placedNode(c,a,node);
  if(Object.keys(a.bindings).length)resolveBindings(c,a.bindings,node,a.name);
 }
}
// Only infrastructure identities are inherited from VM state. Desired fields
// (including omissions) always come from the caller's source checkout.
export async function bindWorkload(c:Config,a:App,old?:App):Promise<App> {
 assertPlacement(c,a);
 if(a.compose || !old?.compose)return a;
 const p=old.compose;
 const file=join(operatorState(c.name),'compose',a.name,'template.json');
 const t=JSON.parse(await requiredStateText(file));
 if(t['x-2server']?.owner!==c.name || t['x-2server']?.app!==a.name)throw new Error('Compose template ownership mismatch');
 const volumeBindings:Record<string,Record<Color,string>>={...p.volumeBindings};
 for(const mount of a.volumeMounts) {
  const names={} as Record<Color,string>;
  for(const color of ['blue','green'] as const) {
   const matches=(t.services[p.services[color]]?.volumes??[]).filter((v:any)=>v.target===mount.mountPath);
   if(matches.length>1)throw new Error(`Ambiguous VM volume binding for ${mount.name}`);
   const saved=p.volumeBindings?.[mount.name]?.[color];
   const existing=matches[0];
   if(existing && (existing.type!=='volume' || !t.volumes?.[existing.source]?.external || !t.volumes?.[existing.source]?.name))throw new Error(`Cannot bind ${mount.name}: explicit external VM volume required`);
   names[color]=saved??(existing?t.volumes[existing.source].name:volumeName(c,a,mount.name,color));
  }
  if(!mount.readOnly && names.blue===names.green)throw new Error('Blue/green writers cannot share a writable volume');
  volumeBindings[mount.name]=names;
 }
 return appSchema.parse({...a,compose:{project:p.project,services:p.services,containers:p.containers,upstreamFile:p.upstreamFile,upstreamName:p.upstreamName,generated:true,volumeBindings,gateTimeoutSeconds:a.progressDeadlineSeconds,migrationRequired:p.migrationRequired}});
}
