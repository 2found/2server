// The CLI's temporary directories may hold keys. Each names its owner, so a
// later run can remove what a killed one left.
import { lstatSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { hostname,tmpdir } from 'node:os';
import { join } from 'node:path';
import { halted,recoveryFile,stopped,trackTemp,untrackTemp } from './interrupt';

export const ownerFile = '2server-owner.json';
// Exactly what mkdtemp makes of the CLI's prefixes; any other name is not ours.
const ours = /^2server-(?:session-|document-|move-)?[A-Za-z0-9]{6}$/;
const unmarkedAge = 24 * 60 * 60 * 1000;

export async function tempDir(prefix: '2server-' | '2server-session-' | '2server-document-' | '2server-move-'): Promise<string> {
  if (stopped()) await halted();
  // Synchronous: a signal never finds a directory it does not know about.
  const dir = mkdtempSync(join(tmpdir(), prefix));
  trackTemp(dir);
  writeFileSync(join(dir, ownerFile), JSON.stringify({pid: process.pid, host: hostname()}), {mode: 0o600});
  return dir;
}
export async function removeTemp(dir: string): Promise<void> {
  await rm(dir, {recursive: true, force: true});
  untrackTemp(dir);
}

function owner(dir: string): {pid: number; host: string} | undefined {
  try {
    const file = join(dir, ownerFile);
    if (!lstatSync(file).isFile()) return undefined;
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return Number.isInteger(value.pid) && value.pid > 0 && typeof value.host === 'string' ? value : undefined;
  } catch { return undefined; }
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}
// Removes what a killed run left: this user's private directories whose owner
// is gone. One without an owner (an older CLI) must be a day old.
export function sweepTemps(base = tmpdir(), now = Date.now()): void {
  const uid = process.getuid?.();
  let names: string[];
  try { names = readdirSync(base); } catch { return; }
  for (const name of names) {
    if (!ours.test(name)) continue;
    const dir = join(base, name);
    try {
      const found = lstatSync(dir);
      if (!found.isDirectory() || (uid !== undefined && (found.uid !== uid || (found.mode & 0o077) !== 0))) continue;
      if (readdirSync(dir).includes(recoveryFile)) continue;
      const by = owner(dir);
      if (by ? by.host !== hostname() || alive(by.pid) : now - found.mtimeMs < unmarkedAge) continue;
      rmSync(dir, {recursive: true, force: true});
    } catch { /* removed meanwhile, or not readable */ }
  }
}
