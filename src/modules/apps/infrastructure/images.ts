import { CommandError,remote } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import { imageReference } from '../domain/image';
import { isTransportError } from '../../../shared/infrastructure/causes';
import { coded } from '../../../shared/domain/codes';
export const imageOperations={remote};
export function imageRepository(ref:string) {
 const name=ref.split('@')[0]; const last=name.slice(name.lastIndexOf('/')+1);
 return last.includes(':') ? name.slice(0,name.lastIndexOf(':')) : name;
}
// Resolve on the target platform. A failed registry read never falls back to cache.
export async function resolveImage(c:Config,ref:string,pullPinned=false):Promise<string> {
 imageReference.parse(ref);
 const pinned=ref.includes('@sha256:');
 if(pinned && !pullPinned) return ref;
 let output:string;
 try { output=await imageOperations.remote(c,`set -euo pipefail
python3 - <<'PY'
import subprocess,re,sys
r=subprocess.run(['docker','pull',${JSON.stringify(ref)}],capture_output=True,text=True)
if r.returncode:
    print(r.stderr, file=sys.stderr)
    raise SystemExit(1)
if ${pinned ? 'True' : 'False'}: raise SystemExit(0)
digests=re.findall(r'^Digest: (sha256:[a-f0-9]{64})$',r.stdout,re.M)
if len(set(digests))!=1: raise RuntimeError('Registry did not return one immutable digest')
print(digests[0])
PY`); } catch (error) {
   if(isTransportError(error)) throw error;
   const why=error instanceof CommandError?`\n${error.message}`:'';
   throw coded('E_IMAGE_PULL',`Registry resolution failed; no cached image fallback. Check VM registry credentials and connectivity.${why}`,{step:'resolve'});
 }
 if(pinned) return ref;
 const digest=output.trim();
 if(!/^sha256:[a-f0-9]{64}$/.test(digest)) throw coded('E_IMAGE_PULL','Invalid registry digest');
 return `${imageRepository(ref)}@${digest}`;
}
