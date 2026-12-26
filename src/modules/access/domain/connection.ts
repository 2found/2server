// What the holder of a read key gets: a connection file and the server's host
// key for known_hosts. Printed by `server access add` and `show`.
import { iapSchema } from '../../../shared/domain/schema';
import type { Config } from '../../config/application/config';
import { readUser } from './public-key';

export const tunnelRole = 'roles/iap.tunnelResourceAccessor';
export interface HandOver { file: string; knownHosts?: string; notes: string[]; role?: string; warnings: string[] }

export function handOver(ssh: Config['ssh'], originIp: string | undefined, hostKey: string | undefined): HandOver {
  const warnings: string[] = [];
  const identity = '# identityFile: ./read_key  # the private key, relative to this file';
  const iap = ssh.kind === 'gcp' && ssh.iap !== false
    ? iapSchema.safeParse({instance: ssh.instance, project: ssh.project, zone: ssh.zone}).data : undefined;
  if (iap) {
    // Not an address: the name under which known_hosts keeps this server's key.
    const alias = `iap.${iap.instance}.${iap.zone}.${iap.project.replace(':', '.')}`;
    const file = ['kind: ssh', `host: ${JSON.stringify(alias)}`, `user: ${readUser}`, 'port: 22', 'access: read', 'iap:',
      `  instance: ${JSON.stringify(iap.instance)}`, `  project: ${JSON.stringify(iap.project)}`, `  zone: ${JSON.stringify(iap.zone)}`, identity].join('\n') + '\n';
    return {file, ...(hostKey ? {knownHosts: `${alias} ${hostKey}`} : {}), role: tunnelRole, warnings, notes: [
      `The holder connects through GCP IAP with their own key. They need gcloud, logged in as an account that has ${tunnelRole}`,
      `on the VM ${iap.instance} or its project ${iap.project}. No OS Login and no instance metadata change.`]};
  }
  const host = ssh.kind === 'ssh' ? ssh.host : originIp;
  const port = ssh.kind === 'ssh' ? ssh.port : 22;
  if (!host) warnings.push('This server is reached through gcloud; put the address the key holder can reach over plain SSH in `host`.');
  else if (ssh.kind === 'gcp') warnings.push('A read key connects with plain SSH: check that this address accepts SSH from the holder, or give them a tunnel to port 22.');
  const file = ['kind: ssh', `host: ${JSON.stringify(host ?? 'CHANGE-ME')}`, `user: ${readUser}`, `port: ${port}`, 'access: read', identity].join('\n') + '\n';
  return {file, ...(host && hostKey ? {knownHosts: `${port === 22 ? host : `[${host}]:${port}`} ${hostKey}`} : {}), notes: [], warnings};
}
