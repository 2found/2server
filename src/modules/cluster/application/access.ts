// Reaching one node. Kept free of feature imports: config validation loads it
// through bindings, so anything heavier here would be an import cycle.
import { CliError } from '../../../shared/domain/errors';
import { directHost,quote } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import type { ClusterNode } from '../domain/schema';

export function findNode(c: Config, node: string): ClusterNode {
  const found = c.cluster?.nodes.find(n => n.name === node);
  if (!found) throw new CliError('E_UNKNOWN_NODE', `Unknown node ${node}`, {exit: 2, hint: 'List them with 2srv node list'});
  return found;
}
// Key paths are not saved in server state: a node without one gets the connection's.
export function onHost(c: Config, ssh: Config['ssh']): Config {
  const key = c.ssh.kind === 'ssh' ? c.ssh.identityFile : undefined;
  return directHost(c, ssh.kind === 'ssh' && !ssh.identityFile && key ? {...ssh, identityFile: key} : ssh);
}
// What `node add` says when the file's key will not be there next time.
export function unsavedKey(c: Config, node: string, ssh: Config['ssh']): string[] {
  const key = ssh.kind === 'ssh' ? ssh.identityFile : undefined;
  return key && !(c.ssh.kind === 'ssh' && c.ssh.identityFile === key)
    ? [`  The key path for ${node} is not saved: later commands use your connection's key, SSH agent or ~/.ssh/config`] : [];
}
// The config to run a command on one node. Like directHost, call it last.
export function nodeConfig(c: Config, node: string): Config {
  return node === 'master' ? c : onHost(c, findNode(c, node).ssh);
}
// Shell prefix for every worker script: a wrong address cannot touch a foreign host.
export const nodeGuard = (c: Config, node: ClusterNode): string =>
  `jq -e --arg cluster ${quote(c.name)} --arg node ${quote(node.name)} --arg address ${quote(node.address)} '.cluster == $cluster and .node == $node and .address == $address' /opt/2server/node.json >/dev/null 2>&1 || { echo ${quote(`This host is not node ${node.name} of ${c.name}`)} >&2; exit 1; }`;
