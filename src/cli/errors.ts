// What the entry point can still tell about an error that came up without a
// code. A syntax error gets one where the file is read: here it could as well
// come from a VM's or a tool's output.
import { resolve } from 'node:path';
import { coded } from '../shared/domain/codes';
import { invalidFile } from '../shared/infrastructure/operator-file';

function givenFile(args: string[]): string | undefined {
  const flag = args.findIndex(a => ['-f', '--file', '--spec', '--to'].includes(a));
  return flag >= 0 ? args[flag + 1] : args.find(a => /\.(json|ya?ml|tfvars)$/.test(a));
}

export function normalizeError(error: unknown, args: string[]): unknown {
  const file = givenFile(args);
  const fs = error as NodeJS.ErrnoException;
  // Only a file the operator named; anything else is not their mistake.
  if (fs?.code === 'ENOENT' && fs.path && args.some(a => !a.startsWith('-') && resolve(a) === resolve(fs.path!)))
    return coded('E_INVALID_FILE', `cannot read ${fs.path}: no such file`, {details: {file: fs.path}});
  return file ? invalidFile(file, error) : error;
}
