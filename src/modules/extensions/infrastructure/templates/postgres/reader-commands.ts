import { progress,report } from "../../../../../shared/cli/output";
import { coded,usageError } from "../../../../../shared/domain/codes";
import type { Config } from "../../../../config/application/config";
import { instanceName } from "../../../domain/instance";
import { promoteReader } from "./promote";
import { readersOf,size,writerDisk } from "./readers";
import { readerFacts,readerRow,readerRows,readerTable,writerFacts } from "./reader-status";
import { reseed } from "./reseed";

export const readerCommands: Record<string, string[]> = { readers: [], reseed: ["--node"], "promote-reader": ["--node"] };

const message = (error: unknown) => error instanceof Error ? error.message : "the step failed";
export async function runReaderCommand(c: Config, command: string, node: string | undefined, apply: boolean): Promise<void> {
  const app = instanceName(c, "postgres"), readers = readersOf(c);
  if (command === "readers") {
    const rows = readers.length ? await readerRows(c) : [];
    report({ readers: rows });
    for (const line of rows.length ? readerTable(rows) : [`${app} has no readers. Add them under spec.readers of its file.`]) console.log(line);
    return;
  }
  if (!node) throw usageError(`${command} requires --node NAME`);
  if (!readers.some(r => r.node === node)) throw coded("E_UNKNOWN_NODE", `${app} has no reader on ${node}`,
    { hint: readers.length ? `Readers: ${readers.map(r => r.node).join(", ")}` : "Add one under spec.readers of its file" });
  if (command === "promote-reader") return promoteReader(c, node, apply);
  if (!(await writerFacts(c)).running) throw coded("E_FAILED", `the writer of ${app} does not run, so there is nothing to copy from`,
    { hint: `If its data is lost: 2srv app ${app} promote-reader --node ${node}` });
  if (!apply) {
    report({ node, applied: false });
    console.log(`Copy ${size((await writerDisk(c)).bytes)} from the writer to ${node} again. The reader there answers no queries until it is done; the writer keeps running.\nNothing changed. Pass --apply to run it.`);
    return;
  }
  progress(`${node}: copying from the writer`);
  let line: string;
  try { line = await reseed(c, node); }
  catch (error) { throw coded("E_PARTIAL", `${node}: ${message(error)}`, { hint: "The writer is not affected. Run the same command again. If the WAL was removed during the copy, first raise spec.readerWalKeepMb and deploy." }); }
  const row = readerRow(node, ...await Promise.all([writerFacts(c), readerFacts(c, node).catch(() => undefined)]));
  report({ node, applied: true, reader: row });
  console.log(`${node}: ${line}${row.lagSeconds === null ? "" : `, lag ${row.lagSeconds}s`}`);
}
