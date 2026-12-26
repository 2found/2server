import { count,resourceContext } from "../../../shared/cli/resource-context";
import { type Request } from "../../../shared/cli/resource-request";
import { CliError } from "../../../shared/domain/errors";
import { quote,remote } from "../../../shared/infrastructure/process";
import { dockerSince,printLog } from '../../../shared/infrastructure/logs';
import { configSchema,type Config } from "../../config/application/config";
import { saveManifest } from "../../config/infrastructure/save";
import { preflightEdge } from "../../domains/infrastructure/edge";
import { assertExtensionUnused } from "../../extensions/application/bindings";
import { deployExtension } from "../../extensions/application/deploy";
import { enabledExtensions,withExtensionDomains } from "../../extensions/application/registry";
import { purgeExtension,purgePlan } from "../../extensions/application/purge";
import { extensionProject,removeStateful } from "../../extensions/application/stateful";
import { currentGeneration,deployApp,rollbackApp } from "../application/deploy";
import { placedLogs,placedPods } from "../application/placed";
import { retireApp } from "../application/retire";
import { replicaTotal } from "../domain/placement";
import { replicaNames } from "../domain/replicas";
import { appSchema } from "../domain/schema";
import { adoptCompose,composePods } from "../infrastructure/compose";
import { didYouMean,usageError } from '../../../shared/domain/codes';
import { isJson,progress,report } from '../../../shared/cli/output';
const publicApp = (a: Config["apps"][number]) => ({
  name: a.name,
  kind: a.kind,
  image: a.image,
  replicas: replicaTotal(a),
  ...(a.placement ? {placement: a.placement} : {}),
  port: a.port,
  memoryMb: a.memoryMb,
  cpus: a.cpus,
  cloudMetadata: a.labels['cloud-metadata']==='allow',
  ...(a.isolated ? {isolated: true} : {}),
  envKeys: Object.keys(a.env),
  secretKeys: Object.keys(a.secrets),
  runtime: a.compose ? "compose" : "docker",
});
const placedScale = (name: string) => new CliError('E_USAGE', `${name} has a placement; edit \`placement\` in its App file and deploy`, {exit: 2});
export function podQueryScript(c: Config, name?: string) {
  return `docker ps -a --filter label=io.2server.owner=${c.name}${name ? ` --filter name=^/${name}$` : ""} --format '{"id":{{json .ID}},"name":{{json .Names}},"image":{{json .Image}},"status":{{json .Status}}}'`;
}
export async function appResource(r: Request, c: Config, state: string, original: string): Promise<void> {
  const { verb, resource, name, options } = r;
  const { inspect, dry, emit, needName, spec } = resourceContext(r, c.name);
  if (resource === "app") {
    const a = c.apps.find((a) => a.name === name);
    const templateApps=enabledExtensions(c);
    const notFound = () => usageError(`No App ${didYouMean(name!, [...c.apps, ...templateApps].map(app => app.name))}`, 'Run 2srv app for the list');
    const ext=templateApps.find(e=>e.name===name);
    const publicTemplate=(e:typeof templateApps[number])=>({name:e.name,template:c.extensionApps[e.name]?.template??e.cliName??e.name,runtime:'template',commands:Object.keys(e.commands??{})});
    if (inspect) {
      if (name && !a && !ext) throw notFound();
      emit(a ? publicApp(a) : ext?publicTemplate(ext):[...c.apps.map(publicApp),...templateApps.map(publicTemplate)]);
      return;
    }
    if(ext) {
      if(options.node)throw new CliError('E_USAGE','--node applies to Apps with an image',{exit:2});
      if(ext.source)throw usageError('External apps use their source file for provider operations; VM lifecycle commands do not apply');
      if(verb==='logs') {
        const tail=count(options.tail??'100',1,10000,'--tail');
        printLog(await remote(c,`docker logs --tail ${tail}${dockerSince(options.since)} ${quote(ext.logTarget?.(c)??extensionProject(c,ext.name))} 2>&1`),options);return;
      }
      if(!['deploy','reload','delete'].includes(verb))throw usageError('Template apps use deploy/restart/delete; use app NAME help for template-specific operations');
      if(options.image)throw usageError('Edit the template App file to change its image');
      if(verb==='delete')assertExtensionUnused(c,ext.name);
      const plan=options.purge?purgePlan(c,ext):undefined;
      if(plan&&!r.apply)emit({purge:plan});
      const copies=verb==='delete'?(ext.stateful?.satellites?.(c)??[]).map(s=>s.node):[];
      if(copies.length)progress(`The copies of ${ext.name} on ${copies.join(', ')} are deleted with their data.${plan?'':' The data on the master stays.'}`);
      if(dry())return;
      if(verb!=='delete'){await deployExtension(c,ext.name,state);console.log(`${verb==='deploy'?'Deployed':'Restarted'} App/${ext.name}.`);return;}
      const purged=plan?await purgeExtension(c,ext):undefined;
      if(!plan){if(ext.stateful)await removeStateful(c,ext);else await ext.remove!(withExtensionDomains(c));}
      const updated=structuredClone(c);
      if(updated.extensionApps[ext.name])delete updated.extensionApps[ext.name];
      else if(updated.extensions.services[ext.name])delete updated.extensions.services[ext.name];
      else delete (updated.extensions as Record<string,unknown>)[ext.name];
      await saveManifest(r.file,original,configSchema.parse(updated));
      if(purged)emit(purged);
      return;
    }
    needName();
    if (options.purge) throw usageError("--purge applies to template apps and services");
    if (verb === "adopt") {
      if (a) throw usageError("App already registered; use deploy/update instead of re-adopting");
      const next = appSchema.parse(await spec());
      if (next.name !== name || !next.compose) throw usageError("Adoption requires matching name and compose spec");
      if (dry()) return;
      const adopted = await adoptCompose(c,next);
      await saveManifest(r.file,original,configSchema.parse({...c,apps:[...c.apps,adopted]}));
      console.log(`Adopted ${name}; running containers and routes preserved`);
      return;
    }
    if (["create", "update"].includes(verb)) {
      if ((verb === "create") === !!a)
        throw usageError(
          a ? "App already exists; use update" : "App not found; use create",
        );
      const next = appSchema.parse(await spec());
      if (next.name !== name) throw usageError("Spec name must match NAME");
      if (!a && next.compose) throw usageError("Use adopt app for an existing Compose pair");
      if (a?.compose && JSON.stringify(a.compose) !== JSON.stringify(next.compose)) throw usageError("Compose bindings cannot be changed through app update");
      const updated = configSchema.parse({
        ...c,
        apps: [...c.apps.filter((x) => x.name !== name), next],
      });
      if (dry()) return;
      await preflightEdge(withExtensionDomains(c), false);
      await deployApp(updated, next);
      await saveManifest(r.file, original, updated);
      return;
    }
    if (!a) throw notFound();
    if (verb === "deploy") {
      const next = appSchema.parse({...a, image: options.image ?? a.image});
      if (dry()) return;
      await preflightEdge(withExtensionDomains(c), false);
      await deployApp(c, next);
      await saveManifest(r.file, original, {...c, apps: c.apps.map(x => x.name === name ? next : x)});
      if (isJson()) report({resource: `App/${next.name}`, generation: await currentGeneration(c, next.name).catch(() => null), image: next.image, previous: a.image});
      console.log(`Deployed App/${a.name}: ${next.image}`);
      return;
    }
    if (verb === "logs") {
      const tail = count(options.tail ?? "100", 1, 10000, "--tail");
      if (a.compose) {
        if (options.node && options.node !== 'master') throw new CliError('E_USAGE', `${a.name} is an adopted Compose App; it runs on master only`, {exit: 2});
        const p=a.compose;
        printLog(await remote(c, `set -euo pipefail
color=$(cat /opt/2server/apps/${a.name}/current)
case "$color" in blue) n=${quote(p.containers.blue)};; green) n=${quote(p.containers.green)};; *) exit 1;; esac
test "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$n")" = ${quote(p.project)}
docker logs --tail ${tail}${dockerSince(options.since)} "$n" 2>&1`), options);
        return;
      }
      if (a.placement || options.node) {
        printLog(await placedLogs(c, a, tail, options.node, dockerSince(options.since)), {...options, headers: true});
        return;
      }

      printLog(
        await remote(
          c,
          `set -euo pipefail\ncolor=$(cat /opt/2server/apps/${a.name}/current)\ncase "$color" in blue|green) ;; *) exit 1;; esac\nfor n in $(docker ps -aq --filter label=io.2server.owner=${c.name} --filter label=io.2server.app=${a.name} --filter label=io.2server.generation="$color"); do docker logs --tail ${tail}${dockerSince(options.since)} "$n" 2>&1; done`,
        ),
        options,
      );
      return;
    }
    if (verb === "scale") {
      if (a.compose) throw usageError("Compose pairs have one replica; native apps support scale 0..32");
      if (a.placement) throw placedScale(a.name);
      const next = {
        ...a,
        replicas: count(options.replicas, 0, 32, "--replicas"),
      };
      if (dry()) return;
      await preflightEdge(withExtensionDomains(c), false);
      await deployApp(c, next);
      await saveManifest(r.file, original, {
        ...c,
        apps: c.apps.map((x) => (x.name === name ? next : x)),
      });
      return;
    }
    if (!["delete", "reload", "rollback"].includes(verb))
      throw usageError(`Unsupported app operation: ${verb}`);
    if (dry()) return;
    await preflightEdge(withExtensionDomains(c), false);
    if (verb === "delete") {
      await retireApp(withExtensionDomains(c), a);
      await saveManifest(r.file, original, {
        ...c,
        apps: c.apps.filter((x) => x.name !== name),
      });
    } else if (verb === "rollback") {
      const prior = await rollbackApp(c, a);
      await saveManifest(r.file, original, {
        ...c,
        apps: c.apps.map((x) => (x.name === name ? prior : x)),
      });
      if (isJson()) report({resource: `App/${a.name}`, generation: await currentGeneration(c, a.name).catch(() => null), image: prior.image, previous: a.image});
      console.log(`Rolled back App/${a.name} to ${prior.image}`);
    } else {
      await deployApp(c, a);
      console.log(`Restarted App/${a.name}.`);
    }
    return;
  }
  if (resource === "pod") {
    if (inspect) {
      const composeNames=new Set(c.apps.flatMap(a=>a.compose?Object.values(a.compose.containers):[]));
      const rows=(await remote(c,podQueryScript(c,name))).trim().split("\n").filter(Boolean);
      rows.push(...await placedPods(c,podQueryScript(c,name)));
      const listed=rows.filter(row=>!composeNames.has(JSON.parse(row).name));
      console.log(listed.join("\n"));
      for (const app of c.apps.filter(a=>a.compose && (!name || Object.values(a.compose.containers).includes(name)))) {
        const own=await remote(c,composePods(c,app,name));
        listed.push(...own.trim().split("\n").filter(Boolean));
        console.log(own);
      }
      if (isJson()) report(listed.map(row=>JSON.parse(row)));
      return;
    }
    needName();
    if (!["logs", "create", "update", "reload", "delete"].includes(verb))
      throw usageError(`Unsupported pod operation: ${verb}`);
    if (verb === "create") {
      // A pod is owned by an app. Adding one updates desired replica count atomically.
      const app = c.apps.find((a) => a.name === name);
      if (!app) throw usageError("pod create takes an existing app NAME");
      return appResource(
        {
          ...r,
          verb: "scale",
          resource: "app",
          options: { ...options, replicas: String(app.replicas + 1) },
        },
        c,
        state,
        original,
      );
    }
    if (verb === "logs") {
      const tail = count(options.tail ?? "100", 1, 10000, "--tail");
      const adopted=c.apps.find(a=>a.compose && Object.values(a.compose.containers).includes(name!));
      if (adopted?.compose) {
        printLog(await remote(c, `set -euo pipefail
test "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' ${quote(name!)})" = ${quote(adopted.compose.project)}
docker logs --tail ${tail}${dockerSince(options.since)} ${quote(name!)} 2>&1`), options);
        return;
      }

      printLog(
        await remote(
          c,
          `set -euo pipefail\ntest "$(docker inspect -f '{{index .Config.Labels "io.2server.owner"}}' ${quote(name!)})" = ${quote(c.name)}\ndocker logs --tail ${tail}${dockerSince(options.since)} ${quote(name!)} 2>&1`,
        ),
        options,
      );
      return;
    }
    // A placed App names its containers alike on every node; take the largest count.
    const podNames = (a: Config["apps"][number], color: string) =>
      replicaNames(c, a.placement ? { ...a, replicas: Math.max(...Object.values(a.placement)) } : a, color);
    const a = c.apps.find((a) =>
      ["blue", "green"].some((color) => podNames(a, color).includes(name!)),
    );
    if (!a) throw usageError("Pod is not in a declared app generation");
    if (verb === "delete" && a.placement) throw placedScale(a.name);
    if (dry()) return;
    const generation = (
      await remote(c, `cat /opt/2server/apps/${a.name}/current`)
    ).trim();
    if (!podNames(a, generation).includes(name!))
      throw usageError("Only active-generation pods can be reconciled");
    // No resident scheduler: replace the generation to avoid dangling Caddy upstreams.
    if (verb === "delete")
      return appResource(
        {
          ...r,
          verb: "scale",
          resource: "app",
          name: a.name,
          options: {
            ...options,
            replicas: String(Math.max(0, a.replicas - 1)),
          },
        },
        c,
        state,
        original,
      );
    await preflightEdge(withExtensionDomains(c), false);
    await deployApp(c, a);
    return;
  }
  throw usageError(`Unsupported operation: ${verb} ${resource}`);
}
