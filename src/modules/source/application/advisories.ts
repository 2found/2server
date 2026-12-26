import { probeAdvisories } from '../../apps/domain/probe-cost';
import { extensionForCliName } from '../../extensions/application/registry';
import type { Document } from '../domain/document';

// One list for `validate`, `plan`, `deploy` and `doctor -f`: what a source file
// should change before its next deploy. None of it blocks a deploy.
export function documentAdvisories(doc: Document): string[] {
 if(doc.kind==='App')return probeAdvisories(doc.spec);
 if(doc.kind==='Service')return probeAdvisories({kind:'worker',healthCheck:doc.spec.healthCheck});
 if(doc.kind==='Extension')return extensionForCliName(doc.template??doc.metadata.name)?.source?.advisories?.(doc.spec)??[];
 return [];
}
