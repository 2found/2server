import { usageError } from '../../shared/domain/codes';
import { quote } from '../infrastructure/process';
export function options(args: string[], allowed: string[]) {
  const result: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!allowed.includes(flag)) throw usageError(`unknown option ${flag}`, 'Run the command with --help');
    if (flag in result) throw usageError(`${flag} is given twice`);
    if (flag === '--apply') result[flag] = 'true';
    else {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw usageError(`Missing ${flag}`);
      result[flag] = value;
    }
  }
  return result;
}
export const connectionFlags = ['--ssh', '--port', '--identity', '--connection'];
// The connection flags of the running command, so a suggested command reaches the same VM.
let used = '';
export const connectionArgs = () => used;
export function connectionOptions(args: string[]) {
  const flags = connectionFlags;
  const rest: string[] = [], conn: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (flags.includes(args[i])) conn.push(args[i], args[++i]);
    else rest.push(args[i]);
  }
  const opts = options(conn, flags);
  used = conn.map(v => ` ${/^[\w@./:=-]+$/.test(v) ? v : quote(v)}`).join('');
  return {opts, rest};
}
