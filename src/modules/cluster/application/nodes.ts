import { CliError } from '../../../shared/domain/errors';
import { directHost } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';

// The config to run a command on one node. Like directHost, call it last.
export function nodeConfig(c: Config, node: string): Config {
  if (node === 'master') return c;
  const found = c.cluster?.nodes.find(n => n.name === node);
  if (!found) throw new CliError('E_UNKNOWN_NODE', `Unknown node ${node}`, {exit: 2});
  return directHost(c, found.ssh);
}
