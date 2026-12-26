// A file that parses but does not fit gets a code and names it. Field names and
// schema messages only: no value is echoed.
import { z } from 'zod';
import { closest,coded } from '../domain/codes';

// Zod names an unknown field but not the fields the object has; this keeps them,
// under the issue's own list of unknown names.
const knownFields = new WeakMap<object, string[]>();
type Shape = Record<string, {_zod: {def: {type: string; innerType?: Shape[string]}}}>;
const never = (schema: Shape[string]): boolean => schema._zod.def.type === 'never' || !!schema._zod.def.innerType && never(schema._zod.def.innerType);
z.config({customError: issue => {
  const shape = (issue as {inst?: {_zod?: {def?: {shape?: Shape}}}}).inst?._zod?.def?.shape;
  if (issue.code === 'unrecognized_keys' && shape)
    knownFields.set(issue.keys, Object.keys(shape).filter(key => !never(shape[key]!)));
  return undefined;
}});

type Issue = z.core.$ZodIssue;
interface Problem { path: PropertyKey[]; message: string }
const unknownField = (path: PropertyKey[], key: string, known: string[]): Problem => {
  const near = closest(key, known)[0];
  return {path: [...path, key], message: near ? `unknown field; did you mean ${near}?` : 'unknown field'};
};

function problems(issue: Issue, at: PropertyKey[]): Problem[] {
  const path = [...at, ...issue.path];
  if (issue.code === 'unrecognized_keys') return issue.keys.map(key => unknownField(path, key, knownFields.get(issue.keys) ?? []));
  if (issue.code === 'invalid_union' && issue.errors.length) {
    // The branches of the right type say what is wrong inside; the others do not apply.
    const branches = issue.errors.filter(errors => !errors.some(i => i.code === 'invalid_type' && !i.path.length));
    if (branches.length === 1) return branches[0]!.flatMap(i => problems(i, path));
    const unknown = branches.map(errors => errors.flatMap(i => i.code === 'unrecognized_keys' && !i.path.length ? [i] : []));
    const inAll = [...new Set(unknown[0]?.flatMap(i => i.keys))].filter(key => unknown.every(list => list.some(i => i.keys.includes(key))));
    if (inAll.length) {
      const known = [...new Set(unknown.flat().flatMap(i => knownFields.get(i.keys) ?? []))];
      return inAll.map(key => unknownField(path, key, known));
    }
  }
  return [{path, message: issue.message}];
}
// A field name is the file's own text: one that does not look like a name may be
// a mistyped value, so it is not shown.
const shown = (part: PropertyKey) => /^[A-Za-z0-9_.\/@-]{1,64}$/.test(String(part)) ? String(part) : '(a name that is not shown)';

export function invalidFile(file: string, error: unknown): unknown {
  if (!(error instanceof z.ZodError)) return error;
  const found = error.issues.flatMap(issue => problems(issue, [])).map(p => ({field: p.path.map(shown).join('.'), message: p.message}));
  const lines = found.map(p => `${p.field || 'the document'}: ${p.message}`);
  return coded('E_INVALID_FILE', `${file} is not valid: ${lines.slice(0, 10).join('; ')}${lines.length > 10 ? `; and ${lines.length - 10} more` : ''}`,
    {details: {file, fields: found.map(p => p.field)}});
}
