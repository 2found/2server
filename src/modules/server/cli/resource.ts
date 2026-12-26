import { count,resourceContext } from "../../../shared/cli/resource-context";
import { journalSince,printLog } from "../../../shared/infrastructure/logs";
import { type Request } from "../../../shared/cli/resource-request";
import { remote } from "../../../shared/infrastructure/process";
import { nodeRows } from "../../cluster/domain/placement";
import { type Config } from "../../config/application/config";
import { provisionBackupStorage } from "../application/backup-storage";
import { gcsBackupStorage } from "../domain/storage";
import { initializeDisk,inspectDisk,resizeDisk,vmAction } from "../infrastructure/vm";
import { usageError } from '../../../shared/domain/codes';
export async function serverResource(r: Request, c: Config, state: string, original: string): Promise<void> {
  const { verb, resource, name, options } = r;
  const { inspect, dry, emit, needName, spec } = resourceContext(r, c.name);
  if (resource === "backup-storage") {
    if (inspect) emit(gcsBackupStorage(c));
    else if (["create", "update"].includes(verb))
      await provisionBackupStorage(c, r.apply, state);
    else throw usageError("Backup storage supports get/create/update; bucket destruction is protected");
    return;
  }
  if (resource === "vm") {
    if (inspect) {
      const nodes = c.cluster && nodeRows(c.cluster);
      // A server reached by plain SSH has no provider to ask, only its nodes.
      if (c.ssh.kind === "ssh" && !c.vm) emit({ name: c.name, ...(nodes ? { nodes } : { address: c.originIp ?? c.ssh.host }) });
      else emit({ ...(await vmAction(c, "get")), ...(nodes ? { nodes } : {}) });
      return;
    }
    if (verb === "logs") {
      const tail = count(options.tail ?? "100", 1, 10000, "--tail");
      printLog(await remote(c, `journalctl -b --no-pager -n ${tail}${journalSince(options.since)}`), options);
      return;
    }
    if (verb === "reload") {
      if (dry()) return;
      await vmAction(c, "stop");
      emit(await vmAction(c, "start"));
      return;
    }
    if (!["start", "stop"].includes(verb))
      throw usageError(
        "Use get/start/stop/reload/logs vm; create/update/delete/scale use provider + tfvars",
      );
    if (!dry()) emit(await vmAction(c, verb as "start" | "stop"));
    return;
  }
  if (resource === "disk") {
    const d = c.disks.find((d) => d.name === name);
    if (inspect) {
      if (name && !d) throw usageError("Disk not found");
      emit(
        d
          ? { ...d, ...(await inspectDisk(c, d)), deviceCheck: undefined }
          : c.disks,
      );
      return;
    }
    if (!d)
      throw usageError(
        "Declare an attached disk in disks[] and provide its NAME",
      );
    if (!["create", "resize"].includes(verb))
      throw usageError(
        "Disk supports get/create/resize; data deletion is deliberately separate",
      );
    const size =
      verb === "resize"
        ? count(options["size-gb"], 1, 65536, "--size-gb")
        : undefined;
    if (dry()) return;
    if (size) await resizeDisk(c, d, size);
    else await initializeDisk(c, d);
    return;
  }
  throw usageError(`Unsupported operation: ${verb} ${resource}`);
}
