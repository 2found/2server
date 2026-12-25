import type { Config } from "../../../../config/application/config";
import { installSatellite,runOnSatellite } from "../../../application/satellites";
import { instanceName } from "../../../domain/instance";
import { readerOperations,readerProject,readerSatellites,resetSlot } from "./readers";

// Copies the writer to a reader again. The reader stops first: it would take the
// new slot before the copy does. Until the copy starts its old data is intact, so
// a run that fails before that starts it again.
export async function reseed(c: Config, node: string): Promise<string> {
  const app = instanceName(c, "postgres"), satellite = readerSatellites(c, [node])[0]!, project = readerProject(c);
  await runOnSatellite(c, app, satellite, `docker stop -t 30 ${project} >/dev/null 2>&1 || true`);
  try {
    await readerOperations.remote(c, resetSlot(c, node));
    return await installSatellite(c, app, satellite, true);
  } catch (error) {
    await runOnSatellite(c, app, satellite, `docker start ${project} >/dev/null 2>&1 || true`).catch(() => {});
    throw error;
  }
}
