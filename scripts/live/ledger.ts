// What live runs cost, kept on this machine, so their sum stays under the cap.
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Resource } from './gcp';

// One e2-medium with a 20 GB balanced disk and an external address, per hour.
// A region without a figure here is refused: the cap would mean nothing.
export const pricePerVmHour: Record<string, number> = { 'us-central1': 0.041 };

export interface Entry {
  id: string; pid: number; project: string; region: string; scenario: string; startedAt: string;
  runs: string[]; reservedUsd: number; actualUsd?: number; endedAt?: string;
  // Every name the run may create, written before the first create. Only these are deleted.
  resources: Resource[];
  // Set once nothing of the run is left. Until then the reservation counts.
  clean?: boolean;
}

export const usd = (n: number) => Math.round(n * 10000) / 10000;
export const spent = (entries: Entry[]) => usd(entries.reduce((sum, e) => sum + (e.clean ? e.actualUsd ?? e.reservedUsd : e.reservedUsd), 0));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// Still being made or deleted by a process of this machine.
export const live = (e: Entry) => !e.endedAt && alive(e.pid);
export const liveRuns = async (state: string) => (await entries(state)).filter(live).flatMap(e => e.runs);

const file = (state: string) => join(state, 'ledger.json');
export async function entries(state: string): Promise<Entry[]> {
  // An unreadable ledger must stop the run, not count as nothing spent.
  return existsSync(file(state)) ? JSON.parse(await readFile(file(state), 'utf8')) as Entry[] : [];
}

export async function change<T>(state: string, work: (all: Entry[]) => T): Promise<T> {
  await mkdir(state, { recursive: true, mode: 0o700 });
  const lock = join(state, 'ledger.lock');
  // Held for milliseconds, so wait for another writer before giving up.
  for (let attempt = 0; ; attempt++) {
    try { await mkdir(lock); break; }
    catch {
      if (attempt === 50) throw new Error(`Another run is writing the ledger; if none is, remove ${lock}`);
      await Bun.sleep(100);
    }
  }
  try {
    const all = await entries(state), result = work(all);
    await writeFile(`${file(state)}.tmp`, JSON.stringify(all, null, 2), { mode: 0o600 });
    await rename(`${file(state)}.tmp`, file(state));
    return result;
  } finally { await rmdir(lock); }
}

// Books the worst case before anything is created, or refuses.
export function reserve(state: string, entry: Entry, capUsd: number): Promise<number> {
  return change(state, all => {
    const before = spent(all);
    if (before + entry.reservedUsd > capUsd)
      throw new Error(`Over the cap: this run can cost $${entry.reservedUsd}, earlier runs $${before}, the cap is $${capUsd} (${file(state)})`);
    all.push(entry);
    return before;
  });
}
export function update(state: string, id: string, fields: Partial<Entry>): Promise<void> {
  return change(state, all => { Object.assign(all.find(e => e.id === id)!, fields); });
}
