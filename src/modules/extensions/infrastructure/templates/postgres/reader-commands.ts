import { progress,report } from "../../../../../shared/cli/output";
import { coded,usageError } from "../../../../../shared/domain/codes";
import { reasonOf } from "../../../../../shared/domain/errors";
import type { Config } from "../../../../config/application/config";
import { extensionProject } from "../../../application/stateful";
import { instanceName } from "../../../domain/instance";
import { promoteReader } from "./promote";
import { readerData,readersOf,size,writerDisk } from "./readers";
import { anotherDatabase,hasMore,readerFacts,readerRow,readerRows,readerTable,writerFacts } from "./reader-status";
import { reseed } from "./reseed";

export const readerCommands: Record<string, string[]> = { readers: [], reseed: ["--node"], "promote-reader": ["--node"] };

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
  const now = await readerFacts(c, node).catch(() => undefined), writer = await writerFacts(c);
  if (!writer.running) throw coded("E_FAILED", `the writer of ${app} does not run, so there is nothing to copy from`,
    { hint: `If its data is lost: 2srv app ${app} promote-reader --node ${node}` });
  if (now?.running && anotherDatabase(writer, now)) throw coded("E_CONFIRM", `the reader on ${node} holds another database than the writer has now; nothing was changed`,
    { hint: `If the writer lost its data and started empty, stop it on the master (docker stop ${extensionProject(c, "postgres")}) and run 2srv app ${app} promote-reader --node ${node}. If you do not need what the reader holds, delete ${readerData(c)}/18 on ${node} first` });
  const loss = now?.running && hasMore(writer, now) ? `The reader on ${node} has changes that the writer does not have. They are deleted.`
    : now?.running ? "" : `The reader on ${node} does not answer, so it could not be compared. If it has changes that the writer does not have, they are deleted.`;
  if (!apply) {
    report({ node, applied: false });
    console.log(`Copy ${size((await writerDisk(c)).bytes)} from the writer to ${node} again. The reader there answers no queries until it is done; the writer keeps running.\n${loss ? `${loss}\n` : ""}Nothing changed. Pass --apply to run it.`);
    return;
  }
  if (loss) progress(loss);
  progress(`${node}: copying from the writer`);
  let line: string;
  try { line = await reseed(c, node); }
  catch (error) { throw coded("E_PARTIAL", `${node}: ${reasonOf(error)}`, { hint: "The writer is not affected. Run the same command again. If the WAL was removed during the copy, first raise spec.readerWalKeepMb and deploy." }); }
  const reader = await readerFacts(c, node).catch(() => undefined), row = readerRow(node, await writerFacts(c), reader);
  report({ node, applied: true, reader: row });
  console.log(`${node}: ${line}${row.lagSeconds === null ? "" : `, lag ${row.lagSeconds}s`}`);
}
