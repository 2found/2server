import { registerEnv,registerSecrets } from './redact';
let secrets:Record<string,Record<string,string>>|undefined;
// `environments` names the Apps whose namespace is a whole environment.
export function setVmSecrets(value?:Record<string,Record<string,string>>,environments:string[]=[]) {
 secrets=value;
 for(const [app,values] of Object.entries(value??{})) {
  if(environments.includes(app))registerEnv(values);
  else registerSecrets(Object.values(values));
 }
}
export function vmSecret(app:string,key:string):string|undefined {
 if(!secrets) throw new Error('VM secrets require a connected session');
 return secrets[app]?.[key];
}
// Drop an app's whole secret namespace from the connected session; the session
// commit then removes it from the current control revision. Returns key names.
export function deleteVmSecrets(app:string):string[]|undefined {
 if(!secrets) return undefined;
 const keys=Object.keys(secrets[app]??{}).sort();
 delete secrets[app];
 return keys;
}
