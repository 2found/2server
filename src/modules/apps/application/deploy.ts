import { CliError } from "../../../shared/domain/errors";
import { remote } from "../../../shared/infrastructure/process";
import { type Config } from "../../config/application/config";
import { upload } from "../../domains/infrastructure/edge";
import { assertBindingsReady } from "../../extensions/application/bindings";
import { asSource,onMaster } from "../domain/placement";
import { appSchema,type App } from "../domain/schema";
import { deployCompose,rollbackCompose } from "../infrastructure/compose";
import { deployScript,previousScript,rollbackScript } from "../infrastructure/runtime";
import { resolveEnv } from "./environment";
import { assertNetworkProgram,linkRecord } from "./isolation";
import { noPrevious,rollbackPlaced,rolloutPlaced,usesNodes } from "./placed";
export async function deployApp(c: Config, a: App) {
  if (a.isolated) await assertNetworkProgram(c);
  if (!a.compose && await usesNodes(c, a)) return rolloutPlaced(c, a);
  // Placed on the master alone: the single-VM script, with the master's count.
  a = onMaster(a);
  if (a.replicas) await assertBindingsReady(c, a.bindings);
  const hookSecrets = a.replicas && a.preDeploy ? await resolveEnv({name:a.name,env:{},secrets:a.preDeploy.secrets??{}},c) : '\n';
  if (a.compose) return deployCompose(c,a,await resolveEnv(a, c),hookSecrets);
  const oldKind = await remote(
    c,
    `if [ -f /opt/2server/apps/${a.name}/current ]; then color=$(cat /opt/2server/apps/${a.name}/current); jq -r '.kind // "service"' /opt/2server/apps/${a.name}/$color.json; fi`,
  );
  if (oldKind.trim() && oldKind.trim() !== a.kind)
    throw new Error(
      "Changing a workload between service and worker requires a new app name",
    );
  const release = crypto.randomUUID();
  await upload(
    c,
    {
      "app.env": a.replicas ? await resolveEnv(a, c) : "\n",
      "pre-deploy.env": hookSecrets,
      "app.json": JSON.stringify(a),
    },
    `/opt/2server/apps/${a.name}/releases/${release}`,
  );
  await remote(c, deployScript(c, a, release, linkRecord(c, a))).catch(error => { throw withProbe(a, error); });
}
// The script on the VM reports that the health check failed, not what it asked.
export function withProbe(a: Pick<App, "kind" | "port" | "healthPath">, error: unknown): unknown {
  if (!(error instanceof CliError) || error.code !== "E_ROLLOUT_UNHEALTHY" || a.kind !== "service") return error;
  return new CliError(error.code, error.message, { ...error.options, hint: `The check needs a 2xx answer at port ${a.port}, path ${a.healthPath}. ${error.options.hint ?? ""}`.trim() });
}
// The colour serving now, which a `--json` deploy reports as `generation`.
export async function currentGeneration(c: Config, name: string): Promise<string | null> {
  return (await remote(c, `cat /opt/2server/apps/${name}/current 2>/dev/null || true`)).trim() || null;
}
export async function rollbackApp(c: Config, a: App) {
  if (a.compose) return rollbackCompose(c,a);
  if (await usesNodes(c, a)) return rollbackPlaced(c, a);
  a = onMaster(a);
  const previous = await remote(c, previousScript(c, a));
  if (!previous.trim()) throw noPrevious(a.name);
  const prior = appSchema.parse(JSON.parse(previous));
  await remote(c, rollbackScript(c, a, prior, previous, linkRecord(c, prior)));
  return asSource(prior);
}
