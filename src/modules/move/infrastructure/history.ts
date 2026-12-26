import { z } from 'zod';
import type { Config } from '../../config/application/config';
import type { HistoryEntryFile } from '../../control/domain/history';
import { controlGuard } from '../../control/infrastructure/lock';
import { answer,bash,program } from './script';

const entries = z.array(z.tuple([z.string().uuid(),
  z.object({action: z.string(), resource: z.string(), ok: z.boolean(), appliedAt: z.string(), by: z.object({user: z.string(), host: z.string()}).passthrough()}).passthrough()]));

// The history of one move, kept beside its journal: a fenced VM takes no records
// into its state, and whichever VM ends up serving copies them from here. No
// host lock: an interrupted move may have left a script holding it.
const source = String.raw`with mutex():
    path = CONTROL + '/move-history.json'
    try:
        saved = json.loads(read_file(path) or '{}')
    except ValueError:
        saved = {}
    rows = saved.get('entries', []) if saved.get('id') == ARG['id'] else []
    if ARG['entry']:
        rows = [r for r in rows if r[0] != ARG['entry'][0]] + [ARG['entry']]
        rows = rows[-20:]
        write_file(path, json.dumps({'id': ARG['id'], 'entries': rows}))
done(rows)`;

// Adds `entry`, when given, and returns every entry of move `id`.
export async function moveHistory(old: Config, id: string, entry?: HistoryEntryFile): Promise<HistoryEntryFile[]> {
  const output = await bash(old, `${controlGuard}\n${program(source, {id, entry: entry ?? null})}`);
  return entries.parse(answer(output)) as HistoryEntryFile[];
}
