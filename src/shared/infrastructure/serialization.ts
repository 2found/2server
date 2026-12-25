import { coded } from '../domain/codes';
export function parseData(text:string):unknown { return Bun.YAML.parse(text); }

// One of the operator's files. A parser's message may quote the file, so it is
// replaced by one that only names it.
export async function readData(file: string, parse: (text: string) => unknown = parseData): Promise<any> {
  const text = await Bun.file(file).text();
  try { return parse(text); }
  catch { throw coded('E_INVALID_FILE', `${file} is not valid ${parse === JSON.parse ? 'JSON' : 'JSON or YAML'}`, {details: {file}}); }
}
