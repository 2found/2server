// A file that parses but does not fit gets a code and names it. Field names and
// schema messages only: no value is echoed.
import { z } from 'zod';
import { coded } from '../domain/codes';

export function invalidFile(file: string, error: unknown): unknown {
  if (!(error instanceof z.ZodError)) return error;
  const issues = error.issues.map(i => `${i.path.join('.') || 'the document'}: ${i.message}`);
  return coded('E_INVALID_FILE', `${file} is not valid: ${issues.slice(0, 10).join('; ')}${issues.length > 10 ? `; and ${issues.length - 10} more` : ''}`,
    {details: {file, fields: error.issues.map(i => i.path.join('.'))}});
}
