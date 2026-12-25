import { progress } from '../../../shared/cli/output';
import { CliError } from '../../../shared/domain/errors';
import { CommandError,remote } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import { controlGuard } from '../../control/infrastructure/lock';
import { treeKey,type Tree } from '../domain/host';
import { unsafeTree } from '../domain/trees';
import { prelude } from './prelude';

const busy = 75;
// Every script that reads or changes a VM waits for the one a killed CLI left running.
export const hostLock = `exec 9>/var/lock/2server-move.lock
flock -E ${busy} -w 600 9`;

// Grouped so bash has read the whole script before a command can eat the rest of stdin.
export async function bash(host: Config, body: string): Promise<string> {
  try { return await remote(host, `set -euo pipefail\n{\n${body}\n} </dev/null\n`); }
  catch (error) {
    if (error instanceof CommandError && error.exitCode === busy)
      throw new CliError('E_LOCKED', 'Another move script is still running on the VM', {exit: 3, retryable: true});
    throw error;
  }
}
export const locked = (host: Config, body: string) => bash(host, `${hostLock}\n${body}`);

// The values travel inside the script, which is read from stdin: never argv.
export const source = (code: string, input: unknown) =>
  `INPUT = '${Buffer.from(JSON.stringify(input ?? null)).toString('base64')}'\n${prelude}\n${code}`;
export const program = (code: string, input: unknown) => `python3 - <<'PY_2SERVER'\n${source(code, input)}\nPY_2SERVER`;

// A program ends with done(value) or refuse(message).
export function answer<T>(output: string): T {
  const reply = JSON.parse(output.trim().split('\n').at(-1) || '{}') as
    {ok?: T; refused?: string; code?: string; warnings?: string[]};
  for (const warning of reply.warnings ?? []) progress(`warning: ${warning}`);
  if (reply.refused !== undefined)
    throw new CliError(reply.code ?? 'E_FAILED', reply.refused, ['E_MOVE_INCOMPLETE', 'E_CONFIRM'].includes(reply.code ?? '') ? {exit: 3} : {});
  return reply.ok as T;
}

export async function python<T = null>(host: Config, code: string, input?: unknown): Promise<T> {
  return answer<T>(await locked(host, `${controlGuard}\n${program(code, input)}`));
}

export function checkTrees(trees: Tree[]): (Tree & {key: string})[] {
  return trees.map(t => {
    const reason = unsafeTree(t);
    if (reason) throw new CliError('E_FAILED', `Refusing ${t.kind} ${JSON.stringify(t.name)}: ${reason}`);
    return {...t, key: treeKey(t)};
  });
}
