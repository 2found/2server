import { progress,report } from "../../../../../shared/cli/output";
import { coded } from "../../../../../shared/domain/codes";
import { quote } from "../../../../../shared/infrastructure/process";
import type { Config } from "../../../../config/application/config";
import { findNode } from "../../../../cluster/application/access";
import { composeUp,extraArgsFile } from "../../../application/move";
import { askSatellite,runOnSatellite } from "../../../application/satellites";
import { extensionProject,extensionRoot } from "../../../application/stateful";
import { instanceName } from "../../../domain/instance";
import { runBackup } from "./backups";
import { postgresHooks } from "./hooks";
import { postgresMove,recordTimeline } from "./move";
import { pgbackrestBackupScript } from "./pgbackrest";
import { baseBackup,onWriter,passwordFile,psql,readerData,readerOperations,readerPort,readerProject,readerSatellites,readersOf,writerCluster,writerSetup } from "./readers";
import { readerFacts,type ReaderFacts } from "./reader-status";
import { reseed } from "./reseed";

// Rebuilds a writer whose data is gone from one of its readers. The reader's own
// copy is only read, and the failed directory is renamed, never deleted, so a
// run that stops half way can be repeated.

const marker = ".2server-promoting";
const message = (error: unknown) => error instanceof Error ? error.message : "the step failed";

async function assertWriterGone(c: Config): Promise<void> {
  // Also while it keeps restarting: it could come up and take a write.
  const state = await readerOperations.remote(c, `docker inspect -f '{{.State.Running}}' ${extensionProject(c, "postgres")} 2>/dev/null || true`);
  if (state.trim() !== "true") return;
  throw coded("E_CONFIRM", "the writer is running; promotion is for a writer that is gone",
    { hint: `If it cannot be repaired, stop it on the master first: docker stop ${extensionProject(c, "postgres")}. If an earlier promotion was cut off and it accepts writes, deploy its file again and reseed the readers instead` });
}
interface Host { failed: string | null; freeBytes: number }
// `failed` is where the present data directory goes; null when there is none, or
// when it is the unfinished copy of an earlier run.
async function inspect(c: Config): Promise<Host> {
  const p = c.extensions.postgres!, data = quote(p.dataPath), disk = c.disks.find(d => d.name === p.disk);
  return JSON.parse(await readerOperations.remote(c, `set -euo pipefail
test "$(cat /opt/2server/edge/owner)" = ${quote(c.name)}
${disk ? `mountpoint -q ${quote(disk.mountPath)} || { echo ${quote(`Disk ${disk.name} is not mounted at ${disk.mountPath}`)} >&2; exit 1; }` : ""}
[ -f ${extensionRoot("postgres", c)}/current/compose.json ] && [ -s ${quote(passwordFile(c))} ] || { echo 'The release of this App is gone from the master; restore the server first' >&2; exit 1; }
failed=
if [ -e ${data} ] && [ ! -f ${data}/${marker} ]; then
  ! mountpoint -q ${data} || { echo 'The data directory is a mount point and cannot be renamed' >&2; exit 1; }
  base=${data}.failed-$(date -u +%Y%m%d) failed=$base n=2
  while [ -e "$failed" ]; do failed=$base-$n; n=$((n + 1)); done
fi
# An unfinished copy makes room: the next one replaces it.
reuse=0
[ -n "$failed" ] || [ ! -d ${data}/18 ] || reuse=$(du -sb ${data}/18 | cut -f1)
at=${data}; while [ ! -d "$at" ]; do at=$(dirname "$at"); done
jq -cn --arg failed "$failed" --argjson free "$(df -PB1 "$at" | awk 'NR == 2 {print $4}')" --argjson reuse "$reuse" '{failed: (if $failed == "" then null else $failed end), freeBytes: ($free + $reuse)}'
`)) as Host;
}

// On the master: a base backup of the reader, started as a standby like a server
// move does, then promoted. With pgBackRest it first replays what the archive
// has beyond the reader, and picks a timeline the archive does not know.
function rebuildScript(c: Config, node: string, host: Host): string {
  const p = c.extensions.postgres!, data = quote(p.dataPath), container = extensionProject(c, "postgres"), root = extensionRoot("postgres", c);
  const failed = host.failed ? quote(host.failed) : "";
  return onWriter(c, `exec 6>/var/lock/2server-${instanceName(c, "postgres")}-backup.lock
flock -w 120 6
[ "$(docker inspect -f '{{.State.Running}}' ${container} 2>/dev/null || true)" != true ] || { echo 'the writer is running' >&2; exit 1; }
# Docker must not start it on a directory that is still being filled.
docker update --restart=no ${container} >/dev/null 2>&1 || true
${failed ? `[ ! -e ${failed} ]
mv -T -- ${data} ${failed}
trap 'rm -rf --one-file-system -- ${data}; mv -T -- ${failed} ${data}' ERR` : ""}
mkdir -p ${data}
touch ${data}/${marker}
printf '%s\\n' ${quote(`${c.name}:${instanceName(c, "postgres")}`)} > ${data}/.2server-owner
rm -rf --one-file-system -- ${data}/18
docker image inspect ${quote(p.image)} >/dev/null 2>&1 || docker pull ${quote(p.image)} >/dev/null
${baseBackup({ name: `${container}-copy`, server: c.name, image: p.image, network: c.edge.network, data: p.dataPath, host: findNode(c, node).address, port: readerPort(c), passfile: "<(printf '*:*:*:two_replicator:%s\\n' \"$(cat " + quote(passwordFile(c)) + ")\")" })}
${failed ? "trap - ERR" : ""}
${postgresMove.beforeStart(c)}
release=$(readlink -f ${root}/current)
${extraArgsFile(container, postgresMove.extraArgs(c))}
${composeUp(container, '-f "$release/compose.json" -f "$release/move.json"')}
# From here on it can hold writes: a repeated run keeps this directory too.
rm -f ${data}/${marker}
# With an archive it first replays all the reader missed, which can take long.
${psql(container)} >/dev/null <<'SQL'
SELECT pg_promote(false);
SQL
while :; do
  standby=$(${psql(container, "-At")} <<'SQL' || true
SELECT pg_is_in_recovery();
SQL
  )
  [ "$standby" != f ] || break
  [ "$(docker inspect -f '{{.State.Running}}' ${container})" = true ] || { docker logs --tail 15 ${container} >&2; exit 1; }
  sleep 1
done
${recordTimeline(c)}
docker update --restart=unless-stopped ${container} >/dev/null
${writerSetup(c)}
${postgresHooks.stateful.verify(c)}
${psql(container, "-At")} <<'SQL'
SELECT coalesce(to_char(pg_last_xact_replay_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), '-');
SQL`);
}

// Everything the reader received has to be applied before it is copied.
async function settle(c: Config, node: string): Promise<void> {
  const satellite = readerSatellites(c, [node])[0]!;
  await runOnSatellite(c, instanceName(c, "postgres"), satellite, `${psql(readerProject(c))} >/dev/null <<'SQL'
SELECT pg_wal_replay_resume();
SQL
for attempt in $(seq 1 120); do
  done=$(${psql(readerProject(c), "-At")} <<'SQL'
SELECT coalesce(pg_last_wal_replay_lsn() >= pg_last_wal_receive_lsn(), true);
SQL
  )
  [ "$done" != t ] || exit 0
  sleep 1
done
echo 'the reader is still applying changes it received; run this again' >&2
exit 1`);
}

export async function promoteReader(c: Config, node: string, apply: boolean): Promise<void> {
  const app = instanceName(c, "postgres"), p = c.extensions.postgres!;
  await assertWriterGone(c);
  let reader: ReaderFacts;
  try { reader = await readerFacts(c, node); }
  catch (error) { throw coded("E_NODE_UNREACHABLE", `${node} does not answer; nothing was changed (${message(error)})`, { retryable: true }); }
  if (!reader.running || !reader.recovery) throw coded("E_FAILED", `the reader on ${node} does not run, so it cannot be copied; nothing was changed`,
    { hint: "Choose another reader, or restore a backup: docs/postgres.md" });
  const host = await inspect(c);
  const last = reader.lastChange ? `Last change on ${node}: ${reader.lastChange}. Later writes, if any, are lost.`
    : `The reader on ${node} restarted since its last change, which is from ${reader.checkpoint} or later. Writes it did not receive are lost.`;
  const kept = host.failed ? [`The failed data directory is kept as ${host.failed}.`] : [];
  const satellite = readerSatellites(c, [node])[0]!;
  const bytes = Number((await askSatellite(c, satellite, `du -sb ${quote(readerData(c))} | cut -f1`)).trim());
  if (host.freeBytes < bytes * 1.2) throw coded("E_FAILED", `the master needs ${Math.ceil(bytes * 1.2 / 1024 ** 2)} MB of free disk for the copy and has ${Math.floor(host.freeBytes / 1024 ** 2)} MB; nothing was changed`,
    { hint: "Free some space, or move the failed data directory to another disk" });
  if (!apply) {
    report({ node, lastChange: reader.lastChange ?? null, checkpoint: reader.checkpoint ?? null, failedDataPath: host.failed, applied: false });
    console.log([`Rebuild the writer on master from ${node}.`, last, ...kept, "Nothing changed. Pass --apply to run it."].join("\n"));
    return;
  }
  progress(last);
  await settle(c, node);
  progress(`master: copying from ${node}`);
  const replayed = (await readerOperations.remote(c, rebuildScript(c, node, host))).trim().split("\n").at(-1);
  const lastChange = replayed && replayed !== "-" ? replayed : reader.lastChange ?? null;
  progress(`master: ${app} is the writer again, on a new timeline`);
  // The writer serves from here on: what fails now is reported, not undone.
  const problems: string[] = [], next: string[] = [];
  if (!p.backup) console.warn(`${app} has no backup configured`);
  else {
    try {
      if (p.backup.engine === "pgbackrest") await readerOperations.remote(c, pgbackrestBackupScript(c, "full"));
      else await runBackup(c);
      progress("backup: full backup taken");
    } catch (error) { problems.push(`the full backup failed: ${message(error)}`); next.push(`2srv app ${app} backup --apply`); }
  }
  // The one it was copied from goes last: until then it is a second good copy.
  const readers: Record<string, string> = {};
  for (const target of [...readersOf(c).map(r => r.node).filter(name => name !== node), node]) {
    try { readers[target] = await reseed(c, target); progress(`${target}: ${readers[target]}`); }
    catch (error) { problems.push(`the reader on ${target} was not copied: ${message(error)}`); next.push(`2srv app ${app} reseed --node ${target} --apply`); }
  }
  const data = { node, lastChange, failedDataPath: host.failed, readers, applied: true };
  if (problems.length) throw coded("E_PARTIAL", `${app} is the writer again, but ${problems.join("; ")}`, { details: data, hint: `Then run: ${next.join(" ; ")}` });
  report(data);
  console.log([`${app} was rebuilt from ${node} and accepts writes.`, `Last change it has: ${lastChange ?? `from ${reader.checkpoint} or later`}. Later writes, if any, are lost.`, ...kept].join("\n"));
}
