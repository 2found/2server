import { coded } from "../../../../../shared/domain/codes";
import { quote } from "../../../../../shared/infrastructure/process";
import type { Config } from "../../../../config/application/config";
import { askSatellite,satelliteNodes } from "../../../application/satellites";
import { extensionProject,extensionRoot } from "../../../application/stateful";
import { instanceName } from "../../../domain/instance";
import { passwordFile,readerData,readerOperations,readerSatellites,readersOf,writerCluster } from "./readers";

// PostgreSQL makes an empty database when its data directory is gone, and the
// readers may then hold the only copy. A deploy must not go on as if this were
// a first one. Returns what to tell the operator when it may.
export async function assertWriterData(c: Config): Promise<string[]> {
  const app = instanceName(c, "postgres"), nodes = await satelliteNodes(c, app, readersOf(c).map(r => r.node));
  if (!nodes.length) return [];
  const state = (await readerOperations.remote(c, `set -euo pipefail
if [ -e ${quote(writerCluster(c))}/PG_VERSION ]; then echo present
elif [ -f ${extensionRoot("postgres", c)}/current/compose.json ] && [ -s ${quote(passwordFile(c))} ]; then echo lost
else echo new; fi`)).trim();
  if (state === "present") return [];
  const data = quote(readerData(c)), owner = quote(`${c.name}:${instanceName(c, "reader")}`);
  const found = (await Promise.all(readerSatellites(c, nodes).map(async s => {
    const held = await askSatellite(c, s, `if [ -e ${data}/18/docker/global/pg_control ] && [ "$(cat ${data}/.2server-owner 2>/dev/null)" = ${owner} ]; then echo copy; docker inspect -f '{{.State.Running}}' ${s.project} 2>/dev/null || true; fi`).catch(() => "");
    return held.startsWith("copy") ? [{ node: s.node, running: held.includes("true") }] : [];
  }))).flat();
  // One that runs can be promoted at once.
  const holding = [...found.filter(f => f.running), ...found.filter(f => !f.running)].map(f => f.node);
  if (!holding.length) return [];
  const where = holding.join(", "), promote = `2srv app ${app} promote-reader --node ${holding[0]}`;
  if (state === "lost") throw coded("E_CONFIRM", `the data of ${app} is gone from the master, and the reader on ${where} still has a copy; nothing was changed`,
    { details: { readers: holding }, hint: `Get it back: ${promote}. To start with an empty database instead, first delete ${readerData(c)}/18 on ${where}` });
  // A master that was set up again: promotion needs a release, so this deploy has to run first.
  return [`${app} starts with an empty database, but the reader on ${where} still has data of it, which is kept. To get that data back after this deploy: docker stop ${extensionProject(c, "postgres")} on the master, then ${promote}`];
}
