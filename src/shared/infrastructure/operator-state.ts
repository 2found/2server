import { homedir } from 'node:os';
import { join,relative,sep } from 'node:path';

let sessionState: string | undefined, held: Record<string, string> | undefined;
export function operatorState(name: string) {
  return sessionState ?? join(homedir(), '.local', 'state', '2server', name);
}
// `memory` are the state files of a session that changes nothing: certificates
// and passwords are answered from it and never written to this machine's disk.
export function setSessionState(path?: string, memory?: Record<string, string>) { sessionState = path; held = memory; }
export async function stateText(file: string): Promise<string | undefined> {
  if (held && sessionState && file.startsWith(sessionState + sep)) {
    const key = relative(sessionState, file).split(sep).join('/');
    return Object.hasOwn(held, key) ? held[key] : undefined;
  }
  const found = Bun.file(file);
  return await found.exists() ? found.text() : undefined;
}
export async function requiredStateText(file: string): Promise<string> {
  const text = await stateText(file);
  if (text === undefined) throw new Error(`The server state has no ${file.split(sep).slice(-3).join('/')}`);
  return text;
}
