import { count,resourceContext } from "../../../shared/cli/resource-context";
import { type Request } from "../../../shared/cli/resource-request";
import { quote,remote } from "../../../shared/infrastructure/process";
import { dockerSince,printLog } from "../../../shared/infrastructure/logs";
import { configSchema,type Config } from "../../config/application/config";
import { saveManifest } from "../../config/infrastructure/save";
import { assertExtensionUnused } from "../application/bindings";
import { deployExtension } from "../application/deploy";
import { purgeExtension,purgePlan } from "../application/purge";
import { extensionFor,withExtensionDomains } from "../application/registry";
import { extensionProject,removeStateful } from "../application/stateful";
import { legacyExtensionResource } from "./legacy";
import { serviceSchema } from "../domain/service";
import { coded,usageError } from '../../../shared/domain/codes';
export async function extensionResource(r: Request, c: Config, state: string, original: string): Promise<void> {
  const { verb, resource, name, options } = r;
  const { inspect, dry, emit, needName, spec } = resourceContext(r, c.name);
  if (await legacyExtensionResource(r,c,state,original)) return;
  if (resource === "extension") {
    if (inspect) {
      const e = name ? extensionFor(c, name) : undefined;
      if (name && !e) throw usageError("Extension not configured");
      emit(
        name
          ? { name, config: e!.spec?.(c) ?? c.extensions[name as keyof Config["extensions"]] }
          : c.extensions,
      );
      return;
    }
    needName();
    const ext = extensionFor(c, name!);
    if (ext?.source) throw usageError('External apps use their source file for provider operations; VM lifecycle commands do not apply');
    // An unregistered name denotes a generic service extension instance;
    // existing services resolve through ext.spec as well.
    const isService = !ext || !!ext.spec;
    if (!ext && !["create", "update"].includes(verb))
      throw usageError("Unknown extension");
    if (isService && ["create", "update"].includes(verb)) {
      const parsed = serviceSchema.parse(await spec());
      const existing = c.extensions.services[name!];
      if ((verb === "create") === !!existing)
        throw usageError(
          "Use create for absent extensions and update for configured extensions",
        );
      if (existing && existing.dataPath !== parsed.dataPath)
        throw coded('E_INVALID_FILE',
          "Changing dataPath requires explicit stateful data migration; refusing implicit replacement",
        );
      const updated = configSchema.parse({
        ...c,
        extensions: {
          ...c.extensions,
          services: { ...c.extensions.services, [name!]: parsed },
        },
      });
      if (dry()) return;
      await deployExtension(updated, name!, state);
      await saveManifest(r.file, original, updated);
      return;
    }
    if (!ext) throw usageError("Unknown extension");
    if (!["create", "update", "delete", "reload", "logs"].includes(verb))
      throw usageError(`Unsupported extension operation: ${verb}`);
    if (["create", "update"].includes(verb)) {
      const configured = c.extensions[ext.name as keyof Config["extensions"]];
      if ((verb === "create") === !!configured)
        throw usageError(
          "Use create for absent extensions and update for configured extensions",
        );
      const updated = configSchema.parse({
        ...c,
        extensions: { ...c.extensions, [ext.name]: await spec() },
      });
      if (dry()) return;
      await deployExtension(updated, ext.name, state);
      await saveManifest(r.file, original, updated);
      return;
    }
    if (!ext.spec?.(c) && !c.extensions[ext.name as keyof Config["extensions"]])
      throw usageError("Extension not configured");
    if (verb === "logs") {
      const tail = count(options.tail ?? "100", 1, 10000, "--tail");
      const ctr = ext.logTarget?.(c) ?? extensionProject(c, ext.name);
      printLog(await remote(c, `docker logs --tail ${tail}${dockerSince(options.since)} ${quote(ctr)} 2>&1`), options);
      return;
    }
    if (verb === "delete") assertExtensionUnused(c, ext.name);
    const plan = options.purge ? purgePlan(c, ext) : undefined;
    if (plan && !r.apply) emit({ purge: plan });
    if (dry()) return;
    if (verb === "reload") {
      await deployExtension(c, ext.name, state);
      return;
    }
    const purged = plan ? await purgeExtension(c, ext) : undefined;
    if (!plan) {
      if (ext.stateful) await removeStateful(c, ext);
      else await ext.remove!(withExtensionDomains(c));
    }
    const remaining = { ...c.extensions };
    if (ext.spec)
      delete (remaining.services = { ...remaining.services })[ext.name];
    else delete remaining[ext.name as keyof Config["extensions"]];
    await saveManifest(
      r.file,
      original,
      configSchema.parse({ ...c, extensions: remaining }),
    );
    if (purged) emit(purged);
    return;
  }
  throw usageError(`Unsupported operation: ${verb} ${resource}`);
}
