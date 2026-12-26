import { CliError } from "../../../shared/domain/errors";
import { quote,remote } from "../../../shared/infrastructure/process";
import { redact } from "../../../shared/infrastructure/redact";
import { masterAddress } from '../../cluster/domain/placement';
import type { Config } from "../../config/application/config";
import { upload } from "../../domains/infrastructure/edge";
import { instanceName } from '../domain/instance';
import { renderConfigFile,type ConfigFile } from "../domain/config-files";
import type { Extension } from "../domain/types";
import { vmSecret } from "../../../shared/infrastructure/vm-secrets";
import { instanceSecret } from './instance';
import { openSatellites,removeSatellites } from './satellites';
import { extensionRetention } from "../../control/infrastructure/retention";
import { reattachNetworks } from "../../../shared/infrastructure/app-networks";

// Shared lifecycle engine for stateful extensions (persistent data, one
// container per app): versioned release bundles, ownership checks, compose
// up --wait, pointer switch with rollback. Extension-specific behavior lives
// in the declaration's `stateful` hooks (see src/modules/extensions/domain/types.ts and
// docs/extensions.md); this file must not grow per-service branches.

export type StatefulSpec = {
  image: string;
  memoryMb: number;
  cpus: number;
  // Optional for generic service extensions; declared stateful extensions
  // (postgres, redis, nats) require it in their schemas.
  dataPath?: string;
};

export function specOf(c: Config, ext: Extension): StatefulSpec {
  const e = (ext.spec?.(c) ??
    (c.extensions as unknown as Record<string, StatefulSpec | undefined>)[ext.name]) as StatefulSpec | undefined;
  if (!e) throw new Error(`Extension ${ext.name} is not configured`);
  return e;
}

export const exposedPort = (c: Config, name: string): number | undefined =>
  (c.extensionApps?.[name] ?? c.extensions?.services?.[name])?.expose?.cluster;
export const extensionRoot = (name: string, c?: Config) =>
  `/opt/2server/extensions/${c ? instanceName(c,name) : name}`;
export const extensionProject = (c: Config, name: string) =>
  `two-${c.name}-${instanceName(c,name)}`;
export function requiredSecret(key: string, c?:Config) {
  const value = c ? instanceSecret(c,key) : process.env[key];
  if (!value || value.length < 20 || /[\x00-\x1f\x7f]/.test(value))
    throw new Error(
      `Set ${key} with 2srv secret set ${c?.instance?`--app ${c.instance.name} `:""}--env-file PRIVATE_FILE --apply; use a single-line value of at least 20 characters (legacy bootstrap: 2server/.env)`,
    );
  return value;
}
export async function statefulFiles(
  c: Config,
  ext: Extension,
): Promise<Record<string, string>> {
  const e = specOf(c, ext);
  const files: Record<string, string> = { "extension.json": JSON.stringify(e), "identity.json": JSON.stringify({template:ext.context?.(c).instance?.template ?? ext.name}) };
  const service: Record<string, unknown> = {
    image: e.image,
    container_name: extensionProject(c, ext.name),
    restart: "unless-stopped",
    stop_grace_period: "60s",
    mem_limit: `${e.memoryMb}m`,
    cpus: e.cpus,
    pids_limit: 256,
    security_opt: ["no-new-privileges:true"],
    labels: { "io.2server.owner": c.name, "io.2server.extension": ext.name, "io.2server.app":ext.name },
    networks: [c.edge.network],
    logging: {
      driver: "json-file",
      options: { "max-size": "10m", "max-file": "3" },
    },
    // No published ports: clients connect from the same VM's Docker network,
    // unless expose.cluster publishes one on the encrypted cluster address.
  };
  const baseline = structuredClone(service);
  await ext.stateful!.files(c, files, service);
  mountConfigFiles(c, ext, files, service);
  const sidecars = ext.stateful!.sidecars?.(c, structuredClone(baseline)) ?? {};
  publishOnCluster(c, ext, service, sidecars);
  for (const [name, sidecar] of Object.entries(sidecars))
    if (name === extensionProject(c, ext.name) || sidecar.container_name !== name)
      throw new Error(`Sidecar ${name} of ${ext.name} must be keyed by its own container_name`);
  files["compose.json"] = JSON.stringify({
    // Compose advertises service keys as DNS aliases even with container_name.
    // Generic keys would collide with unrelated services on the shared network.
    services: { [extensionProject(c, ext.name)]: service, ...sidecars },
    networks: { [c.edge.network]: { external: true } },
  }).replaceAll("$", "$$$$");
  return files;
}
// Never on a public address: the cluster address exists only inside the tunnel.
function publishOnCluster(c: Config, ext: Extension, service: Record<string, unknown>, sidecars: Record<string, Record<string, unknown>>) {
  const port = exposedPort(c, ext.name);
  if (port === undefined) return;
  const outputs = Object.values(ext.outputs ?? {});
  const output = outputs.find(o => o.type === 'connection') ?? outputs.find(o => o.type === 'endpoint');
  if (!output || !c.cluster) throw new Error(`${ext.name} cannot be exposed`);
  const target = output.container ? sidecars[extensionProject(c, output.container)] ?? service : service;
  target.ports = [`${masterAddress(c.cluster.cidr)}:${port}:${output.port}`];
}
// An App's configFiles are rendered with its VM secrets into the private
// release and bind-mounted read-only. A file at a path the template already
// mounts replaces that mount, so an operator can supply the workload's whole
// native config in place of the one the template generates.
const configFileName = (i: number) => `config-file-${i}`;
const appConfigFiles = (c: Config, ext: Extension): ConfigFile[] => c.extensionApps[ext.name]?.configFiles ?? [];
const volumeTarget = (v: unknown) => typeof v === "string" ? v.split(":")[1] : (v as {target?: string} | null)?.target;
function mountConfigFiles(c: Config, ext: Extension, files: Record<string, string>, service: Record<string, unknown>) {
  const app = c.extensionApps[ext.name], mounted = appConfigFiles(c, ext);
  if (!app || !mounted.length) return;
  mounted.forEach((file, i) => {
    files[configFileName(i)] = renderConfigFile(file.content, key => {
      const ref = app.secrets[key], value = ref && vmSecret(ext.name, ref.key);
      if (value === undefined) throw new Error(`Set ${ref?.key ?? key} with 2srv secret set --app ${ext.name} --env-file PRIVATE_FILE --apply; config file ${file.mountPath} references it`);
      if (/[\x00-\x1f\x7f]/.test(value)) throw new Error(`Secret ${key} must be a single line to render into ${file.mountPath}`);
      return value;
    });
  });
  const targets = new Set(mounted.map(f => f.mountPath));
  service.volumes = [
    ...((service.volumes as unknown[] | undefined) ?? []).filter(v => !targets.has(volumeTarget(v) as string)),
    ...mounted.map((f, i) => `./${configFileName(i)}:${f.mountPath}:ro`),
  ];
}
// Readable only by the workload's user (root when the template sets none).
function configFilePermissions(c: Config, ext: Extension, files: Record<string, string>, release: string) {
  const count = appConfigFiles(c, ext).length;
  if (!count) return "";
  const user = (JSON.parse(files["compose.json"]).services[extensionProject(c, ext.name)].user as string | undefined) ?? "0:0";
  const paths = Array.from({length: count}, (_, i) => quote(`${release}/${configFileName(i)}`)).join(" ");
  return `chown ${quote(user)} ${paths} && chmod 0400 ${paths}`;
}
export function statefulPreflightScript(c: Config, ext: Extension) {
  const e = specOf(c, ext);
  return `set -Eeuo pipefail
exec 7>/var/lock/2server-extension-${ext.name}.lock
flock -w 120 7
test "$(cat /opt/2server/edge/owner)" = ${quote(c.name)}
if docker inspect ${extensionProject(c, ext.name)} >/dev/null 2>&1; then
  test "$(docker inspect -f '{{index .Config.Labels "io.2server.owner"}}' ${extensionProject(c, ext.name)})" = ${quote(c.name)}
fi
${ext.stateful!.preflight?.(c) ?? ""}
if [ -f ${extensionRoot(ext.name)}/current/extension.json ]; then
  # Compare saved vs desired dataPath even when either is absent: dropping a
  # dataPath silently detaches the volume from the new container.
  test "$(jq -r '.dataPath // ""' ${extensionRoot(ext.name)}/current/extension.json)" = ${quote(e.dataPath ?? "")}
fi
${
  e.dataPath
    ? `if [ -d ${quote(e.dataPath)} ] && [ -n "$(ls -A ${quote(e.dataPath)})" ]; then
  test "$(cat ${quote(e.dataPath + "/.2server-owner")})" = ${quote(c.name + ":" + ext.name)}
fi`
    : ""
}
`;
}
// A failed `compose up --wait` is the one rollout step whose reason only exists
// on the target: the container's state and its first log lines. The deploy
// transport deliberately hides stdout/stderr (a command may handle secrets), so
// the reason is curated here: fixed `docker inspect` fields, then compose's own
// error lines and the container's logs with credentials and secret-looking
// lines removed. It is written next to the release and read back only after a
// failure; a successful rollout removes it.
export function rolloutDiagnoseScript(container: string, composeLog: string, diagnostic: string): string {
  return `diagnose() {
  code=$?
  {
    echo "compose up failed (exit $code)"
    docker inspect ${quote(container)} --format 'container: {{.Name}} state: {{.State.Status}} exit: {{.State.ExitCode}} oom: {{.State.OOMKilled}}' 2>/dev/null || echo 'container: not created'
    docker inspect ${quote(container)} --format 'health: {{if .State.Health}}{{.State.Health.Status}} failing: {{.State.Health.FailingStreak}}{{else}}none{{end}}' 2>/dev/null || true
    echo 'compose:'
    sed -E 's#(postgres|redis|mysql|mongodb|amqp|https?)://[^[:space:]]*@#\\1://***@#g' ${quote(composeLog)} 2>/dev/null | grep -viE 'password|secret|token|api[_-]?key|authorization|bearer' | tail -n 20 || true
    echo 'logs:'
    docker logs --tail 20 ${quote(container)} 2>&1 | sed -E 's#(postgres|redis|mysql|mongodb|amqp|https?)://[^[:space:]]*@#\\1://***@#g' | grep -viE 'password|secret|token|api[_-]?key|authorization|bearer' | tail -n 20 || true
  } > ${quote(diagnostic)} 2>&1 || true
}`;
}

export function migrateServiceAlias(c: Config, ext: Extension) {
  const container = quote(extensionProject(c, ext.name));
  return `service_changed=false
service=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' ${container} 2>/dev/null || true)
if [ -n "$service" ] && [ "$service" != ${container} ]; then
  test "$(docker inspect -f '{{index .Config.Labels "io.2server.owner"}}' ${container})" = ${quote(c.name)}
  # A container owned by this server but not by this extension (e.g. an adopted
  # Compose app whose name collides) is a hard conflict, never an alias target.
  test "$(docker inspect -f '{{index .Config.Labels "io.2server.extension"}}' ${container})" = ${quote(ext.name)} || { echo 'Container name collides with a foreign workload' >&2; exit 1; }
  service_changed=true
  docker rm -f ${container} >/dev/null
fi`;
}
export async function deployStateful(c: Config, ext: Extension) {
  const files = await statefulFiles(c, ext); // Resolve all required secrets before SSH.
  const e = specOf(c, ext);
  const hooks = ext.stateful!;
  await remote(c, statefulPreflightScript(c, ext));
  const satellites = await openSatellites(c, ext); // Every worker answers before anything changes.
  await hooks.beforeUpload?.(c);
  // Versioned bundles avoid overwriting files under a running container.
  const release = `${extensionRoot(ext.name)}/releases/${crypto.randomUUID()}`;
  const container = extensionProject(c, ext.name);
  const composeLog = `${release}/rollout-compose.log`;
  const diagnostic = `${release}/rollout-diagnostic.txt`;
  await upload(c, files, release);
  try {
    await remote(
      c,
      `${statefulPreflightScript(c, ext)}
umask 077
${e.dataPath ? `mkdir -p ${quote(e.dataPath)}
printf '%s\\n' ${quote(c.name + ":" + ext.name)} > ${quote(e.dataPath + "/.2server-owner")}` : ""}
${hooks.prepareHost?.(c) ?? ""}
cd ${quote(extensionRoot(ext.name))}
${hooks.prepareRelease?.(c, release) ?? ""}
${configFilePermissions(c, ext, files, release)}
old=$(readlink current || true)
service_changed=false
${rolloutDiagnoseScript(container, composeLog, diagnostic)}
rollback() {
  if [ "$service_changed" = true ]; then docker rm -f ${quote(container)} >/dev/null 2>&1 || true; fi
  if [ -n "$old" ]; then docker compose -p ${quote(container)} -f "$old/compose.json" up -d --remove-orphans --wait --wait-timeout 150 >/dev/null 2>&1 || true; fi
  ${reattachNetworks}
}
trap 'diagnose; rollback' ERR
${migrateServiceAlias(c, ext)}
# --remove-orphans: a sidecar the new release no longer declares stops with it.
docker compose -p ${quote(container)} -f ${quote(release + "/compose.json")} up -d --remove-orphans --wait --wait-timeout 150 >/dev/null 2>${quote(composeLog)}
${reattachNetworks}
${hooks.verify?.(c) ?? ""}
rm -f current.next ${quote(composeLog)} ${quote(diagnostic)}
ln -s ${quote(release)} current.next
mv -Tf current.next current
rm -f retired
trap - ERR
${extensionRetention(extensionRoot(ext.name))}
${hooks.postInstall?.(c) ?? ""}
`,
    );
  } catch (failure) {
    // Read the curated diagnostic through a separate call: the deploy transport
    // never exposes the failed command's own output.
    const read = await remote(c, `cat ${quote(diagnostic)} 2>/dev/null | head -c 8000 || true`).catch(() => "");
    // A line cut in two may end in half a secret, which redact() cannot know.
    const detail = Buffer.byteLength(read) < 8000 ? read : read.slice(0, Math.max(0, read.lastIndexOf('\n')));
    const reason = failure instanceof Error ? failure.message : String(failure);
    if (detail.trim()) {
      const message = `${reason}\n${redact(detail.trim())}`;
      throw failure instanceof CliError ? new CliError(failure.code, message, failure.options) : new Error(message);
    }
    throw failure;
  }
  await hooks.afterDeploy?.(c);
  await satellites?.rollOut(); // Last: when one fails, everything on the master is done.
}
export async function removeStateful(c: Config, ext: Extension) {
  await remote(
    c,
    `set -euo pipefail
exec 7>/var/lock/2server-extension-${ext.name}.lock
flock -w 120 7
test "$(cat /opt/2server/edge/owner)" = ${quote(c.name)}
${ext.stateful!.teardown?.(c) ?? ""}
if [ -f ${extensionRoot(ext.name)}/current/compose.json ]; then
  docker compose -p ${extensionProject(c, ext.name)} -f ${extensionRoot(ext.name)}/current/compose.json down
fi
mkdir -p ${extensionRoot(ext.name)}
touch ${extensionRoot(ext.name)}/retired
# Retain data, secrets, backups and the latest release bundles for recovery.
${extensionRetention(extensionRoot(ext.name))}
`,
  );
  // Last: a removal that the master refuses must not have deleted their data.
  await removeSatellites(c, ext);
}
