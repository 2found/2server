// `2srv schema`: the JSON Schema of the source files, made from the schemas that
// parse them. Offline; no file or server is read.
import { z } from 'zod';
import type { CommandResult } from '../../../shared/cli/result';
import { didYouMean,usageError } from '../../../shared/domain/codes';
import { domainSchema } from '../../domains/domain/schema';
import { extensionForCliName,extensionRegistry,unknownTemplate } from '../../extensions/application/registry';
import { documentSchema } from '../domain/document';

type Node = Record<string, any>;
// What may be written in a file, so fields with a default are optional.
const jsonSchema = (schema: z.ZodType): Node => {
  const {$schema, ...rest} = z.toJSONSchema(schema, {io: 'input'}) as Node;
  return rest;
};
const kinds = ['App', 'Extension', 'Service', 'Domain', 'Zone', 'SootSource'] as const;
type Kind = typeof kinds[number];

function document(kind: Kind): Node {
  const found = jsonSchema(documentSchema.options.find(option => option.shape.kind.value === kind)!);
  // A field that only says "never" is refused by additionalProperties already.
  delete found.properties.spec.properties?.name;
  if (kind === 'Domain') {
    // Parsed with metadata.name as its name, after the file's own schema.
    const spec = jsonSchema(domainSchema);
    delete spec.properties.name;
    found.properties.spec = {...spec, required: spec.required.filter((key: string) => key !== 'name')};
  }
  return found;
}
// `kind: App` is an image App, or a template App: an extension file under that kind.
function variants(kind: Kind): Node[] {
  if (kind !== 'App' && kind !== 'Extension') return [{title: kind, ...document(kind)}];
  const extension = document('Extension');
  extension.properties.template = {type: 'string', enum: extensionRegistry.map(e => e.cliName ?? e.name)};
  extension.properties.spec.description = 'The fields of the template: 2srv schema --template NAME';
  if (kind === 'Extension') return [{title: 'Extension', ...extension}];
  return [{title: 'App from an image', ...document('App')},
    {title: 'App from a template', ...extension, properties: {...extension.properties, kind: {type: 'string', const: 'App'}},
      required: [...extension.required, 'template']}];
}

function build(args: string[]): Node {
  const header = {$schema: 'https://json-schema.org/draft/2020-12/schema'};
  if (args[0] === '--template' && args.length === 2) {
    const ext = extensionForCliName(args[1]!);
    if (!ext) throw unknownTemplate(args[1]!);
    return {...header, title: `spec of template ${args[1]}`, ...jsonSchema(ext.schema)};
  }
  if (args.length > 1 || args[0]?.startsWith('-')) throw usageError('Use schema [KIND], or schema --template NAME', 'Run 2srv schema --help');
  const kind = kinds.find(k => k.toLowerCase() === args[0]?.toLowerCase());
  if (args[0] && !kind) throw usageError(`No kind ${didYouMean(args[0], kinds)} Kinds: ${kinds.join(', ')}`);
  const found = (kind ? [kind] : kinds).flatMap(variants);
  const description = 'The shape of a source file. 2srv validate -f FILE also checks the rules between fields.';
  if (found.length === 1) return {...header, description, ...found[0]};
  return {...header, description, [kind ? 'anyOf' : 'oneOf']: found};
}

export function schemaCommand(args: string[]): CommandResult {
  const schema = build(args.slice(1));
  return {command: 'schema', data: {schema}, lines: [JSON.stringify(schema, null, 2)]};
}
