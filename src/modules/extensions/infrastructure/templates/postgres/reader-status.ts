import type { Config } from "../../../../config/application/config";
import { askSatellite } from "../../../application/satellites";
import { extensionProject } from "../../../application/stateful";
import { instanceName } from "../../../domain/instance";
import type { Satellite } from "../../../domain/types";
import { psql,readerOperations,readersOf,readerSatellites,size,slotOf } from "./readers";

export interface SlotFacts { slot: string; walStatus: string; restart: number | null; inactiveSeconds: number | null;
  state: string | null; lagSeconds: number | null; replayed: number | null }
export interface WriterFacts { running: boolean; system?: string; timeline?: number; lsn?: number; slots?: SlotFacts[];
  // Where it left each earlier timeline.
  forks?: { timeline: number; lsn: number }[] }
export interface ReaderFacts { running: boolean; system?: string; recovery?: boolean; lsn?: number | null; received?: number | null;
  lastChange?: string | null; checkpoint?: string | null; timeline?: number; conflicts?: number }
export type ReaderState = "streaming" | "catching-up" | "connecting" | "stopped" | "copying" | "lost" | "diverged" | "unreachable" | "no-writer";
export interface ReaderRow { node: string; state: ReaderState; lagSeconds: number | null; lagBytes: number | null; slot: string; walKeptBytes: number; conflicts: number | null; note?: string }

const segment = 16 * 1024 ** 2;
const slotSql = `SELECT s.slot_name, s.active, s.wal_status, s.restart_lsn, s.inactive_since, r.state, r.replay_lag, r.replay_lsn
  FROM pg_replication_slots s LEFT JOIN pg_stat_replication r ON r.pid = s.active_pid WHERE starts_with(s.slot_name, 'two_reader_')`;
// Not from the control file, which learns of a promotion only at the next checkpoint.
const timeline = "('x' || left(pg_walfile_name(pg_current_wal_lsn()), 8))::bit(32)::int";
const bytes = (lsn: string) => `pg_wal_lsn_diff(${lsn}, '0/0')::float8`;

export async function writerFacts(c: Config): Promise<WriterFacts> {
  const container = extensionProject(c, "postgres");
  return JSON.parse(await readerOperations.remote(c, `set -euo pipefail
if [ "$(docker inspect -f '{{.State.Running}}' ${container} 2>/dev/null || true)" != true ]; then echo '{"running":false}'; exit 0; fi
# A container that keeps restarting answers nothing either; Docker says so on stdout.
if facts=$(${psql(container, "-At")} <<'SQL'
SELECT json_build_object('running', true, 'system', (SELECT system_identifier::text FROM pg_control_system()), 'timeline', ${timeline}, 'lsn', ${bytes("pg_current_wal_lsn()")},
  'forks', coalesce((SELECT json_agg(json_build_object('timeline', split_part(line, E'\\t', 1)::int, 'lsn', ${bytes("split_part(line, E'\\t', 2)::pg_lsn")}))
    FROM regexp_split_to_table(pg_read_file('pg_wal/' || left(pg_walfile_name(pg_current_wal_lsn()), 8) || '.history', true), '\\n') AS line WHERE line ~ '^[0-9]+\\t'), '[]'::json),
  'slots', coalesce((SELECT json_agg(json_build_object('slot', slot_name, 'walStatus', wal_status, 'restart', ${bytes("restart_lsn")},
    'inactiveSeconds', extract(epoch FROM now() - inactive_since)::float8, 'state', state,
    'lagSeconds', extract(epoch FROM replay_lag)::float8, 'replayed', ${bytes("replay_lsn")})) FROM (${slotSql}) AS slots), '[]'::json));
SQL
); then printf '%s\\n' "$facts"; else echo '{"running":false}'; fi
`)) as WriterFacts;
}
export async function readerFacts(c: Config, node: string): Promise<ReaderFacts> {
  const [satellite] = readerSatellites(c, [node]);
  return JSON.parse(await askSatellite(c, satellite!, satellite!.status)) as ReaderFacts;
}

export const anotherDatabase = (writer: WriterFacts, reader: ReaderFacts) => !!reader.system && !!writer.system && reader.system !== writer.system;
// It has something that the writer never had or lost.
export function hasMore(writer: WriterFacts, reader: ReaderFacts): boolean {
  const own = reader.timeline ?? 0, lsn = Math.max(reader.lsn ?? 0, reader.received ?? 0);
  if (anotherDatabase(writer, reader) || own > writer.timeline! || (reader.lsn ?? 0) > writer.lsn!) return true;
  return own > 0 && own < writer.timeline! && !!writer.forks?.length && lsn > (writer.forks.find(f => f.timeline === own)?.lsn ?? 0);
}
// `reader` is undefined when its node did not answer.
export function readerRow(node: string, writer: WriterFacts, reader: ReaderFacts | undefined): ReaderRow {
  const slot = writer.slots?.find(s => s.slot === slotOf(node)), conflicts = reader?.conflicts ?? null;
  const row = (state: ReaderState, more: Partial<ReaderRow> = {}): ReaderRow =>
    ({ node, state, lagSeconds: null, lagBytes: null, slot: slot?.walStatus ?? "missing", walKeptBytes: 0, conflicts, ...more });
  if (!writer.running) return row(reader ? reader.running ? "no-writer" : "stopped" : "unreachable", { slot: "unknown", note: `the writer does not run${reader?.lastChange ? `; last change here ${reader.lastChange}` : ""}` });
  const lsn = writer.lsn!, position = slot?.replayed ?? reader?.lsn ?? null;
  const behind = { lagBytes: position === null ? null : Math.max(0, lsn - position),
    walKeptBytes: slot?.restart == null ? 0 : Math.max(0, (Math.floor(lsn / segment) - Math.floor(slot.restart / segment) + 1) * segment) };
  // Then the copy itself is what holds the slot.
  if (slot?.state && reader && !reader.running) return row("copying", { walKeptBytes: behind.walKeptBytes });
  if (slot?.state) return row(slot.state === "streaming" ? "streaming" : "catching-up", { ...behind, lagSeconds: Math.round((slot.lagSeconds ?? 0) * 10) / 10,
    // The writer takes a minute to notice that a connection is dead.
    ...(reader ? {} : { note: `${node} does not answer; the writer may not have noticed yet` }) });
  // Without its slot, or with a newer one, the WAL it still needs is gone.
  const lost = !slot || slot.walStatus === "lost" || (reader?.lsn != null && slot.restart !== null && reader.lsn < slot.restart - segment);
  if (reader?.running && hasMore(writer, reader))
    return row("diverged", { note: "it has data the writer does not have; make sure you do not need it before you reseed" });
  if (lost) return row("lost", { note: "needs a new copy; the writer is not affected" });
  const since = { ...behind, lagSeconds: slot.inactiveSeconds === null ? null : Math.round(slot.inactiveSeconds) };
  if (!reader) return row("unreachable", { ...since, note: `${node} does not answer; the writer is not affected` });
  return row(reader.running ? "connecting" : "stopped", since);
}
export async function readerRows(c: Config): Promise<ReaderRow[]> {
  // The writer last: a reader asked after it could look ahead of it.
  const readers = await Promise.all(readersOf(c).map(r => readerFacts(c, r.node).catch(() => undefined)));
  const writer = await writerFacts(c);
  return readersOf(c).map((r, i) => readerRow(r.node, writer, readers[i]));
}

// One with data the writer lacks may not start again on what it has, and
// `promote-reader` copies only from one that runs. A deploy leaves it alone. A
// copy of another database is refused where it is installed.
const divergedNote = (c: Config, node: string) => {
  const app = instanceName(c, "postgres");
  return `the reader has data the writer does not have; a deploy leaves it running as it is. To use its data: docker stop ${extensionProject(c, "postgres")} on the master, then 2srv app ${app} promote-reader --node ${node}. To give it up: 2srv app ${app} reseed --node ${node}`;
};
const diverged = (writer: WriterFacts, node: string, reader: ReaderFacts | undefined) =>
  !!reader && writer.running && !anotherDatabase(writer, reader) && readerRow(node, writer, reader).state === "diverged";
export const readersToDeploy = (c: Config, nodes?: string[]): Satellite[] => readerSatellites(c, nodes).map(s => ({ ...s, keep: async () => {
  const reader = await readerFacts(c, s.node).catch(() => undefined);
  return reader?.running && diverged(await writerFacts(c), s.node, reader) ? divergedNote(c, s.node) : undefined;
} }));
// For `plan`: the readers that are deployed now and that a deploy will leave alone.
export async function planDiverged(c: Config, before?: unknown): Promise<string[]> {
  const old = ((before as { readers?: { node: string }[] } | undefined)?.readers ?? []).map(r => r.node);
  const nodes = readersOf(c).map(r => r.node).filter(node => old.includes(node));
  if (!nodes.length) return [];
  const facts = await Promise.all(nodes.map(node => readerFacts(c, node).catch(() => undefined))), writer = await writerFacts(c);
  return nodes.flatMap((node, i) => diverged(writer, node, facts[i]) ? [`${node}: ${divergedNote(c, node)}`] : []);
}

export function readerTable(rows: ReaderRow[]): string[] {
  const cells = [["NODE", "STATE", "LAG", "WAL KEPT", ""], ...rows.map(r => [r.node, r.state,
    [r.lagSeconds === null ? "" : `${r.lagSeconds}s`, r.lagBytes === null ? "" : size(r.lagBytes)].filter(Boolean).join(", ") || "-", size(r.walKeptBytes),
    [r.note, r.conflicts ? `${r.conflicts} ${r.conflicts === 1 ? "query" : "queries"} cancelled by replay` : ""].filter(Boolean).join("; ")])];
  const widths = [0, 1, 2, 3].map(i => Math.max(...cells.map(row => row[i]!.length)));
  return cells.map(row => row.map((cell, i) => i < 4 ? cell.padEnd(widths[i]! + 2) : cell).join("").trimEnd());
}

// Added to the writer's metrics only when there are readers.
export function readerMetrics(c: Config): string {
  const readers = readersOf(c);
  if (!readers.length) return "";
  const nodes = readers.map(r => `('${r.node}', '${slotOf(r.node)}')`).join(", ");
  // Labelled lines use a tab, which the shared label step (`name value`) leaves alone.
  return `  docker exec -i --user postgres -e PGOPTIONS=-cstatement_timeout=3000 ${extensionProject(c, "postgres")} psql -X -q -U two_admin -d postgres -v ON_ERROR_STOP=1 -At 2>/dev/null <<'SQL' || true
SELECT format(E'two_postgres_reader_%s{app="${instanceName(c, "postgres")}",node="%s"}\\t%s', metric, node, value)
FROM (VALUES ${nodes}) AS wanted(node, slot) LEFT JOIN (${slotSql}) AS slots ON slots.slot_name = wanted.slot,
LATERAL (VALUES ('streaming', (coalesce(state, '') = 'streaming')::int::numeric), ('lost', (slot_name IS NULL OR wal_status = 'lost')::int),
  ('lag_seconds', coalesce(extract(epoch FROM CASE WHEN state IS NULL THEN now() - inactive_since ELSE replay_lag END), 0)),
  ('wal_kept_bytes', coalesce(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn), 0))) AS metrics(metric, value);
SQL
`;
}
