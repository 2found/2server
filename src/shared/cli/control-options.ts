import { usageError } from '../../shared/domain/codes';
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
export function connectionOptions(args: string[]) {
  const flags = connectionFlags;
  const rest: string[] = [], conn: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (flags.includes(args[i])) conn.push(args[i], args[++i]);
    else rest.push(args[i]);
  }
  return {opts: options(conn, flags), rest};
}
