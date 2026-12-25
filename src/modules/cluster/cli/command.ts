import { isIPv4 } from 'node:net';
import type { CommandResult } from '../../../shared/cli/result';
import { CliError } from '../../../shared/domain/errors';
import { connectionLost } from '../../../shared/infrastructure/process';
import { addNode } from '../application/add';
import { removeNode,replaceNode } from '../application/remove';
import { listNodes,nodeStatus } from '../application/status';
import { connectedSsh,connectionFlags,hostFile } from './connection';

export const nodeSynopsis = '2srv node add NAME --to FILE [--endpoint IP] [--apply] | node list | node status [NAME] | node remove NAME [--allow-outage a,b] [--lost] [--apply] | node replace NAME --to FILE [--apply]';
const usage = (message: string) => new CliError('E_USAGE', message, {exit: 2, hint: nodeSynopsis});

const allowed: Record<string, {name: 'required' | 'optional' | 'none'; values: string[]; switches: string[]}> = {
  add: {name: 'required', values: ['--to', '--endpoint'], switches: ['--apply']},
  list: {name: 'none', values: [], switches: []},
  status: {name: 'optional', values: [], switches: []},
  remove: {name: 'required', values: ['--allow-outage'], switches: ['--apply', '--lost']},
  replace: {name: 'required', values: ['--to'], switches: ['--apply']},
};

function parse(args: string[]) {
  const sub = args[0] ?? '';
  const shape = Object.hasOwn(allowed, sub) ? allowed[sub]! : undefined;
  if (!shape) throw usage('node needs add, list, status, remove or replace');
  const found: Record<string, string> = {};
  let name: string | undefined;
  for (let i = 1; i < args.length; i++) {
    const flag = args[i]!;
    if (Object.hasOwn(found, flag)) throw usage(`${flag} is given twice`);
    if (shape.switches.includes(flag)) found[flag] = 'true';
    else if (shape.values.includes(flag) || connectionFlags.includes(flag)) {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw usage(`${flag} needs a value`);
      found[flag] = value;
    } else if (flag.startsWith('-')) throw usage(`unknown option ${flag}`);
    else if (name !== undefined || shape.name === 'none') throw usage('unexpected argument');
    else name = flag;
  }
  if (shape.name === 'required' && !name) throw usage(`node ${sub} needs a node name`);
  if (shape.values.includes('--to') && !found['--to']) throw usage(`node ${sub} needs --to FILE`);
  if (found['--endpoint'] && !isIPv4(found['--endpoint'])) throw usage('--endpoint is an IPv4 address');
  return {sub, name, found};
}

export async function nodeCommand(args: string[]): Promise<CommandResult> {
  const {sub, name, found} = parse(args);
  const apply = !!found['--apply'];
  try {
    const target = found['--to'] ? await hostFile(found['--to']) : undefined;
    const ssh = await connectedSsh(found, usage);
    if (sub === 'list') return await listNodes(ssh);
    if (sub === 'status') return await nodeStatus(ssh, name);
    if (sub === 'add') return await addNode({ssh, name: name!, target: target!, endpoint: found['--endpoint'], apply});
    if (sub === 'replace') return await replaceNode({ssh, name: name!, target: target!, apply});
    return await removeNode({ssh, name: name!, apply, lost: !!found['--lost'],
      allowOutage: found['--allow-outage']?.split(',').map(a => a.trim()).filter(Boolean)});
  } catch (error) {
    if (!(error instanceof CliError) && connectionLost(error))
      throw new CliError('E_SSH_UNREACHABLE', (error as Error).message, {exit: 4, retryable: true});
    throw error;
  }
}
