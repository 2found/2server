import { quote } from "../../../../../shared/infrastructure/process";
import type { Config } from "../../../../config/application/config";
import { extensionProject,extensionRoot } from "../../../application/stateful";
import { instanceName } from '../../../domain/instance';
import type { StatefulMove } from "../../../domain/types";
import { writerCluster } from "./readers";
import { backupDestination } from "./backup-policy";
import { s3Service } from "./s3";

// Postgres reaches the new VM as a read-only standby (no write is accepted until
// the move opens) and is promoted onto a new timeline there, so the old cluster
// can still archive after a rollback. Starting it as a primary would not.
const psql = (c: Config, args: string) =>
  `docker exec --user postgres ${extensionProject(c, "postgres")} psql -X -U two_admin -d postgres -v ON_ERROR_STOP=1 ${args}`;
const usesPgbackrest = (c: Config) => c.extensions.postgres?.backup?.engine === "pgbackrest";

function derivedDestination(c: Config) {
  try { return backupDestination(c); } catch { return undefined; }
}

// The control file names the new timeline only after a checkpoint, which can take
// minutes; until then pgBackRest refuses to back up.
export const recordTimeline = (c: Config) => `${psql(c, "-qc CHECKPOINT")} >/dev/null`;

export const postgresMove = {
  start: "before-open",
  timers: c => ["metrics", "backup", "restore-check"].map(t => `${extensionProject(c, "postgres")}-${t}.timer`),
  // A checkpoint while it still serves leaves little to flush at shutdown.
  settle: c => psql(c, "-qc CHECKPOINT"),
  beforeStart: c => `cluster=${quote(writerCluster(c))}
test -f "$cluster/PG_VERSION"
touch "$cluster/standby.signal"
chown --reference="$cluster/PG_VERSION" "$cluster/standby.signal"
chmod 600 "$cluster/standby.signal"`,
  extraArgs: c => ["-c", "recovery_target_timeline=current",
    ...(usesPgbackrest(c) ? ["-c", 'restore_command=pgbackrest --stanza=main archive-get %f "%p"'] : [])],
  open: c => `test "$(${psql(c, "-Atc 'SELECT CASE WHEN pg_is_in_recovery() THEN pg_promote(true, 60) ELSE true END'")})" = t
${recordTimeline(c)}`,
  facts: c => psql(c, `-At -c "SELECT 'system_identifier ' || system_identifier FROM pg_control_system()" -c "SELECT 'database ' || datname FROM pg_database WHERE NOT datistemplate ORDER BY datname"`),
  // A derived bucket is named after the VM's project and region.
  blockers(from, to) {
    const backup = from.extensions.postgres?.backup;
    if (!backup || backup.destination) return [];
    const current = backupDestination(from), next = derivedDestination(to);
    if (current === next) return [];
    const subject = instanceName(from, "postgres");
    return [{code: "backup-destination", subject,
      reason: `backup destination would change: ${current} → ${next ?? "none on the new VM"}`,
      fix: `Set spec.backup.destination of ${subject} to ${current} and deploy it`}];
  },
  // The repository is read with the VM's own identity, which only the new VM can
  // prove: with the image and the configuration that were copied there. Building
  // one would need a package version that its repository may have dropped.
  probe(c) {
    if (!usesPgbackrest(c)) return undefined;
    const subject = instanceName(c, "postgres"), destination = backupDestination(c);
    const bundle = `${extensionRoot("postgres", c)}/current`;
    return {code: "backup-repository", subject,
      reason: `the new VM cannot read the backup repository ${destination}`,
      fix: s3Service(c) ? `Let the new VM reach ${s3Service(c)!.endpoint}` : `Give the new VM's identity access to ${destination}`,
      ready: `image=$(jq -er --arg service ${quote(extensionProject(c, "postgres"))} '.services[$service].image' ${quote(`${bundle}/compose.json`)})
docker image inspect "$image"`,
      script: `image=$(jq -er --arg service ${quote(extensionProject(c, "postgres"))} '.services[$service].image' ${quote(`${bundle}/compose.json`)})
docker run --rm --network host --user postgres --security-opt no-new-privileges:true -v ${quote(`${bundle}/pgbackrest.conf`)}:/etc/pgbackrest/pgbackrest.conf:ro --entrypoint pgbackrest "$image" --stanza=main repo-ls`};
  },
} satisfies StatefulMove;
