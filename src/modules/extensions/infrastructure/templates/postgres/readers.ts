import type { z } from "zod";
import { coded } from "../../../../../shared/domain/codes";
import { quote,remote } from "../../../../../shared/infrastructure/process";
import { registerSecrets } from "../../../../../shared/infrastructure/redact";
import type { Config } from "../../../../config/application/config";
import { findNode } from "../../../../cluster/application/access";
import { masterAddress } from "../../../../cluster/domain/placement";
import { exposedPort,extensionProject,extensionRoot } from "../../../application/stateful";
import { instanceName } from "../../../domain/instance";
import type { ExtensionSpecs } from "../../../domain/specs.generated";
import type { Satellite } from "../../../domain/types";

// Read-only copies of the writer on workers: asynchronous streaming replication
// through one physical slot each. The writer never waits for a reader, and keeps
// at most `readerWalKeepMb` of WAL for one that is gone; past that the slot is
// lost and the reader needs a new copy (`reseed`).

export const readerOperations = { remote };
export type Reader = NonNullable<NonNullable<ExtensionSpecs["postgres"]>["readers"]>[number];
export const replicator = "two_replicator";
// Applied here, not as a schema default: that would be written into the saved
// spec of every Postgres, with readers or without.
const defaultWalKeepMb = 4096;
const slotPrefix = "two_reader_";
export const readersOf = (c: Config): Reader[] => c.extensions.postgres?.readers ?? [];
export const walKeepMb = (c: Config): number => c.extensions.postgres?.readerWalKeepMb ?? defaultWalKeepMb;
// Node names have no underscore, so two nodes never share a slot.
export const slotOf = (node: string) => slotPrefix + node.replaceAll("-", "_");
export const readerProject = (c: Config) => extensionProject(c, "reader");
export const readerData = (c: Config) => `/opt/2server/data/${instanceName(c, "reader")}`;
export const readerPort = (c: Config): number => exposedPort(c, instanceName(c, "postgres"))!;
export const passwordFile = (c: Config) => `${extensionRoot("postgres", c)}/replicator-password`;
const hbaMark = "# 2server readers";
export const writerCluster = (c: Config) => `${c.extensions.postgres!.dataPath}/18/docker`;
export const psql = (container: string, args = "") =>
  `docker exec -i --user postgres ${container} psql -X -q -U two_admin -d postgres -v ON_ERROR_STOP=1 ${args}`;
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

const GB = 1024 ** 3, MB = 1024 ** 2;
export const size = (bytes: number) => bytes >= GB ? `${(bytes / GB).toFixed(1)} GB` : bytes >= MB ? `${Math.round(bytes / MB)} MB`
  : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} B`;

export function validateReaders(c: Config, ctx: z.RefinementCtx): void {
  const p = c.extensions.postgres!, readers = readersOf(c);
  const issue = (message: string) => ctx.addIssue({ code: "custom", message });
  if (!readers.length) {
    if (p.readerWalKeepMb !== undefined) issue("spec.readerWalKeepMb applies only with spec.readers");
    return;
  }
  if (!c.instance) return issue("PostgreSQL readers need a named App file (template: postgres)");
  if (readerPort(c) === undefined) issue(`${c.instance.name}: readers connect over the cluster network; add expose: {cluster: 5432}`);
  if (p.username === replicator) issue("PostgreSQL application username is reserved");
  const nodes = readers.map(r => r.node);
  if (new Set(nodes).size !== nodes.length) issue(`${c.instance.name}: one reader per node`);
  for (const node of nodes) if (node === "master") issue(`${c.instance.name}: the writer runs on the master; put readers on workers`);
    else if (!c.cluster?.nodes.some(n => n.name === node)) issue(`${c.instance.name}: reader on unknown node ${node}; add it first with 2srv node add`);
}

// A reader that is still connected holds its slot, and reconnects until it is removed.
const dropSlots = (c: Config, which: string) => `for attempt in $(seq 1 40); do
  ${psql(extensionProject(c, "postgres"))} >/dev/null 2>&1 <<'SQL' || true
SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE active_pid IS NOT NULL AND ${which};
SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE ${which};
SQL
  left=$(${psql(extensionProject(c, "postgres"), "-At")} <<'SQL'
SELECT count(*) FROM pg_replication_slots WHERE ${which};
SQL
  )
  [ "$left" != 0 ] || break
  sleep 0.5
done
[ "$left" = 0 ] || { echo 'A replication slot is still in use and could not be dropped' >&2; exit 1; }`;
const slots = (readers: Reader[]) => `ARRAY[${readers.map(r => literal(slotOf(r.node))).join(",")}]::text[]`;

// Runs on the master while it holds the App's lock, on a running writer.
// Repeating it repairs whatever an interrupted run left.
export function writerSetup(c: Config): string {
  const readers = readersOf(c), file = quote(passwordFile(c)), hba = quote(`${writerCluster(c)}/pg_hba.conf`);
  const container = extensionProject(c, "postgres");
  const gone = `starts_with(slot_name, '${slotPrefix}') AND NOT slot_name = ANY (${slots(readers)})`;
  const setHba = (line: string) => `hba=$(mktemp)
{ grep -vF ${quote(hbaMark)} ${hba} || true${line ? `; printf '%s\\n' ${quote(line)}` : ""}; } > "$hba"
cmp -s "$hba" ${hba} || cat "$hba" > ${hba}
rm -f "$hba"`;
  if (!readers.length) return `if [ -e ${file} ]; then
${dropSlots(c, gone)}
${setHba("")}
${psql(container)} >/dev/null <<'SQL'
ALTER SYSTEM RESET max_slot_wal_keep_size;
DROP ROLE IF EXISTS ${replicator};
SELECT pg_reload_conf();
SQL
rm -f ${file}
fi`;
  return `if [ ! -s ${file} ]; then
  (umask 077; od -An -v -N32 -tx1 /dev/urandom | tr -d ' \\n' > ${file}.new)
  mv ${file}.new ${file}
fi
${setHba(`host replication ${replicator} ${c.cluster!.cidr} scram-sha-256 ${hbaMark}`)}
# The password goes through stdin and out of the server log.
{ cat <<'SQL'
SET log_statement = 'none';
SET log_min_error_statement = 'panic';
SELECT 'CREATE ROLE ${replicator}' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${replicator}') \\gexec
SQL
  printf "ALTER ROLE ${replicator} WITH LOGIN REPLICATION NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '%s';\\n" "$(cat ${file})"
  cat <<'SQL'
ALTER SYSTEM SET max_slot_wal_keep_size = '${walKeepMb(c)}MB';
SELECT pg_reload_conf();
SQL
} | ${psql(container)} >/dev/null
# A lost slot can never be used again. A new one keeps WAL from now on only, so
# its reader still shows as lost until it is copied again.
${dropSlots(c, `(${gone} OR (starts_with(slot_name, '${slotPrefix}') AND wal_status = 'lost'))`)}
# It reserves WAL from the last checkpoint on, which can be more than the limit.
${psql(container)} >/dev/null <<'SQL'
SELECT 'CHECKPOINT' WHERE EXISTS (SELECT FROM unnest(${slots(readers)}) AS name WHERE NOT EXISTS (SELECT FROM pg_replication_slots WHERE slot_name = name)) \\gexec
SELECT pg_create_physical_replication_slot(name, true) FROM unnest(${slots(readers)}) AS name
WHERE NOT EXISTS (SELECT FROM pg_replication_slots WHERE slot_name = name);
SQL`;
}
// Takes the App's lock on the master, for steps outside a deploy.
export const onWriter = (c: Config, body: string) => `set -Eeuo pipefail
{
exec 7>/var/lock/2server-extension-${instanceName(c, "postgres")}.lock
flock -w 120 7
test "$(cat /opt/2server/edge/owner)" = ${quote(c.name)}
${body}
} </dev/null
`;
// A new slot for a new copy; the old one may be lost.
export const resetSlot = (c: Config, node: string) => onWriter(c, `${dropSlots(c, `slot_name = ${literal(slotOf(node))}`)}
${writerSetup(c)}`);

// What the writer's disk allows, before anything changes.
export async function writerDisk(c: Config): Promise<{ freeMb: number; bytes: number }> {
  const data = quote(c.extensions.postgres!.dataPath), cluster = quote(writerCluster(c));
  const [free, wal, bytes] = (await readerOperations.remote(c, `set -euo pipefail
at=${data}; while [ ! -d "$at" ]; do at=$(dirname "$at"); done
free=$(df -Pm "$at" | awk 'NR == 2 {print $4}') wal=0 bytes=0
if [ -d ${cluster} ]; then
  wal=$({ du -sm ${cluster}/pg_wal 2>/dev/null || true; } | cut -f1)
  bytes=$({ du -sb --exclude=pg_wal ${cluster} 2>/dev/null || true; } | cut -f1)
fi
echo "$free \${wal:-0} \${bytes:-0}"
`)).trim().split(" ").map(Number);
  // WAL that is already kept counts as room for it.
  return { freeMb: free! + wal!, bytes: bytes! };
}
export async function assertWalFits(c: Config): Promise<{ bytes: number }> {
  const facts = await writerDisk(c), most = Math.floor(facts.freeMb / 2);
  if (walKeepMb(c) > most) throw coded("E_INVALID_FILE", `spec.readerWalKeepMb ${walKeepMb(c)} is above half of the free disk of the writer (${facts.freeMb} MB)`,
    { hint: most >= 64 ? `Set it to ${most} or less, or use a larger disk` : "Free disk space on the master first" });
  return facts;
}

export async function planReaders(c: Config, before?: unknown): Promise<string[]> {
  const readers = readersOf(c), name = instanceName(c, "postgres");
  const old = ((before as { readers?: Reader[] } | undefined)?.readers ?? []).map(r => r.node);
  const added = readers.filter(r => !old.includes(r.node));
  const lines = old.filter(node => !readers.some(r => r.node === node)).map(node => `${name}: remove the reader on ${node} and its copy of the data.`);
  // A deploy starts the container from a new release directory; a new writer has nothing to restart.
  const restart = (when = "") => lines.length && before ? [`This deploy restarts ${name} once${when}.`] : [];
  if (!readers.length) return [...lines, ...restart()];
  const { bytes } = await assertWalFits(c);
  lines.push(...added.map(r => `${name}: add reader on ${r.node} (${r.memoryMb} MB). Copies ${bytes ? size(bytes) : "the data"} from the writer, which keeps running.`));
  if (added.length) lines.push(`The writer keeps at most ${walKeepMb(c)} MB of WAL for ${readers.length === 1 ? "it" : "each reader"}.`);
  return [...lines, ...restart(added.length ? ", before the copy starts" : "")];
}

// A standby must have at least the writer's value of these, or it stops replaying.
const mirrored = ["max_connections", "max_worker_processes", "max_wal_senders", "max_prepared_transactions", "max_locks_per_transaction"];
const entrypoint = `#!/bin/bash
set -euo pipefail
# Without its data or standby.signal this would start as a second writer.
if [ ! -s "$PGDATA/PG_VERSION" ] || [ ! -f "$PGDATA/standby.signal" ]; then
  echo 'This is not a copy of the writer; refusing to start.' >&2
  exit 1
fi
install -d -o postgres -g postgres -m 700 /run/2server
install -o postgres -g postgres -m 600 /run/2server-input/replication.pgpass /run/2server/replication.pgpass
exec /usr/local/bin/docker-entrypoint.sh "$@"
`;

async function readerFiles(c: Config, r: Reader): Promise<Record<string, string>> {
  const [password = "", bytes = "0", id = "", ...settings] = (await readerOperations.remote(c, `set -euo pipefail
cat ${quote(passwordFile(c))}; echo
{ du -sb --exclude=pg_wal ${quote(writerCluster(c))} 2>/dev/null || true; } | cut -f1
${psql(extensionProject(c, "postgres"), "-At")} <<'SQL'
SELECT system_identifier FROM pg_control_system();
SELECT name || '=' || setting FROM pg_settings WHERE name IN (${mirrored.map(literal).join(",")}) ORDER BY name;
SQL
`)).trim().split("\n");
  if (!/^[a-f0-9]{64}$/.test(password)) throw new Error("The replication password is missing on the master; deploy the App again");
  if (!/^\d+$/.test(id)) throw new Error("The writer did not answer; deploy the App again");
  registerSecrets([password]);
  const p = c.extensions.postgres!, project = readerProject(c), app = instanceName(c, "postgres");
  const from = findNode(c, r.node).address, writer = masterAddress(c.cluster!.cidr);
  const service = {
    image: p.image, container_name: project, restart: "unless-stopped", stop_grace_period: "60s",
    mem_limit: `${r.memoryMb}m`, cpus: r.cpus, pids_limit: 256, security_opt: ["no-new-privileges:true"],
    labels: { "io.2server.owner": c.name, "io.2server.extension": app, "io.2server.app": app },
    networks: [c.edge.network], logging: { driver: "json-file", options: { "max-size": "10m", "max-file": "3" } },
    ports: [`${from}:${readerPort(c)}:5432`],
    entrypoint: ["bash", "/run/2server-input/entrypoint.sh"], tmpfs: ["/run/2server:mode=0700"],
    command: ["postgres", "-c", `primary_conninfo=host=${writer} port=${readerPort(c)} user=${replicator} passfile=/run/2server/replication.pgpass application_name=${r.node} connect_timeout=10 ${giveUp(20)}`,
      "-c", `primary_slot_name=${slotOf(r.node)}`, ...settings.flatMap(setting => ["-c", setting])],
    volumes: [`${readerData(c)}:/var/lib/postgresql`, "./:/run/2server-input:ro"],
    healthcheck: { test: ["CMD-SHELL", "psql -X -U two_admin -d postgres -Atc 'SELECT pg_is_in_recovery()' | grep -qx t"],
      interval: "30s", timeout: "3s", retries: 4, start_period: "120s", start_interval: "2s" },
  };
  return {
    "entrypoint.sh": entrypoint,
    "replication.pgpass": `*:*:*:${replicator}:${password}\n`,
    "writer-bytes": `${Number(bytes) || 0}\n`,
    "writer-id": `${id}\n`,
    "compose.json": JSON.stringify({ services: { [project]: service }, networks: { [c.edge.network]: { external: true } } }).replaceAll("$", "$$$$"),
  };
}

// A sender whose reader is gone hangs in its last write, and every checkpoint of
// the writer waits for it: WAL grows without a limit until TCP gives the
// connection up. PostgreSQL's own timeouts do not apply there.
const giveUp = (seconds: number) => `options='-c tcp_user_timeout=${seconds * 1000}'`;
// Copies a cluster over the replication protocol; the password comes on stdin.
export const baseBackup = (o: { name: string; server: string; image: string; network: string; data: string; host: string; port: number; slot?: string; passfile: string }) => `docker rm -f ${o.name} >/dev/null 2>&1 || true
docker run --rm --network none --user 0:0 --security-opt no-new-privileges:true --entrypoint sh -v ${quote(`${o.data}:/var/lib/postgresql`)} ${quote(o.image)} \\
  -ec 'mkdir -p /var/lib/postgresql/18/docker; chown postgres:postgres /var/lib/postgresql /var/lib/postgresql/18 /var/lib/postgresql/18/docker; chmod 700 /var/lib/postgresql /var/lib/postgresql/18/docker'
docker run --rm -i --name ${o.name} --label ${quote(`io.2server.owner=${o.server}`)} --network ${quote(o.network)} --user postgres --memory 256m --security-opt no-new-privileges:true \\
  -v ${quote(`${o.data}:/var/lib/postgresql`)} --entrypoint bash ${quote(o.image)} -ec 'umask 077; cat > /tmp/pgpass; export PGPASSFILE=/tmp/pgpass
pg_basebackup -d "host=${o.host} port=${o.port} user=${replicator} connect_timeout=10 options=-ctcp_user_timeout=60000" -D /var/lib/postgresql/18/docker -X stream -c fast${o.slot ? ` -S ${o.slot}` : ""}
touch /var/lib/postgresql/18/docker/standby.signal' < ${o.passfile}`;

export function readerSatellites(c: Config, nodes?: string[]): Satellite[] {
  const configured = readersOf(c), project = readerProject(c), data = readerData(c), q = quote(data);
  const owner = quote(`${c.name}:${instanceName(c, "reader")}`);
  const wanted = nodes?.map(node => configured.find(r => r.node === node) ?? { node, memoryMb: 256, cpus: 1 }) ?? configured;
  const owned = `if docker inspect ${project} >/dev/null 2>&1; then
  test "$(docker inspect -f '{{index .Config.Labels "io.2server.owner"}}' ${project})" = ${quote(c.name)} || { echo 'The container ${project} belongs to something else' >&2; exit 1; }
fi
if [ -e ${q} ] || [ -L ${q} ]; then
  { [ -d ${q} ] && [ ! -L ${q} ]; } || { echo ${quote(`${data} is not a plain directory`)} >&2; exit 1; }
  [ -z "$(ls -A ${q})" ] || [ "$(cat ${q}/.2server-owner 2>/dev/null)" = ${owner} ] || { echo ${quote(`${data} belongs to something else`)} >&2; exit 1; }
fi`;
  return wanted.map(r => ({
    node: r.node, project, root: extensionRoot("reader", c),
    files: () => readerFiles(c, r),
    // A new slot for a new copy: one made earlier may have lost its WAL by now.
    prepare: () => resetSlot(c, r.node),
    install: `${owned}
image=${quote(c.extensions.postgres!.image)}
docker image inspect "$image" >/dev/null 2>&1 || docker pull "$image" >/dev/null
copied=''
# Only a copy of this writer may be replaced, or can follow it. When the writer
# lost its data and started empty, what is here can be the last copy there is.
if [ -e ${q}/18/docker/global/pg_control ]; then
  held=$(docker run --rm --network none -v ${quote(`${data}:/var/lib/postgresql:ro`)} --user 0:0 --entrypoint pg_controldata "$image" -D /var/lib/postgresql/18/docker 2>/dev/null | sed -n 's/^Database system identifier: *//p' || true)
  [ "$held" = "$(cat writer-id)" ] || { echo ${quote(`${r.node} holds a copy of another database than the writer has now; it was not deleted. If the writer lost its data, this may be the last copy: see "Rebuild the writer from a reader" in docs/postgres.md. If you do not need it, delete ${data}/18 on ${r.node} and run this again`)} >&2; exit 1; }
fi
if [ -n "$fresh" ] || [ ! -f ${q}/.2server-copied ]; then
  need=$(cat writer-bytes)
  mkdir -p ${q}
  printf '%s\\n' ${owner} > ${q}/.2server-owner
  free=$(df -PB1 ${q} | awk 'NR == 2 {print $4}')
  have=$({ du -sb ${q} || true; } | cut -f1)
  [ $((free + have)) -gt $((need + need / 5)) ] || { echo "not enough free disk for a copy of $((need / 1048576)) MB" >&2; exit 1; }
  docker rm -f ${project} >/dev/null 2>&1 || true
  rm -f ${q}/.2server-copied
  rm -rf --one-file-system ${q}/18
  ${baseBackup({ name: `${project}-copy`, server: c.name, image: c.extensions.postgres!.image, network: c.edge.network, data, host: masterAddress(c.cluster!.cidr), port: readerPort(c), slot: slotOf(r.node), passfile: "replication.pgpass" })}
  touch ${q}/.2server-copied
  copied="copied $(du -sb --exclude=pg_wal ${q} | awk '{if ($1 >= 1073741824) printf "%.1f GB", $1 / 1073741824; else printf "%d MB", $1 / 1048576}'), "
fi
failed() {
  docker logs --tail 15 ${project} >&2 || true
  [ -n "$copied" ] || echo ${quote(`The reader on ${r.node} did not start with the copy it has. To copy the writer again, over what is there: 2srv app ${instanceName(c, "postgres")} reseed --node ${r.node}`)} >&2
}
trap failed ERR
docker compose -p ${project} -f compose.json up -d --remove-orphans --wait --wait-timeout 600 >/dev/null 2>compose.log || { tail -n 5 compose.log >&2; false; }
trap - ERR
for attempt in $(seq 1 60); do
  state=$(${psql(project, "-At")} <<<'SELECT status FROM pg_stat_wal_receiver' 2>/dev/null || true)
  [ "$state" != streaming ] || break
  sleep 1
done
if [ "$state" = streaming ]; then echo "\${copied}streaming"
elif [ -n "$copied" ]; then docker logs --tail 15 ${project} >&2; exit 1
else echo ${quote(`warning: ${instanceName(c, "reader")} runs, but does not follow the writer; see 2srv app ${instanceName(c, "postgres")} readers`)}; fi`,
    remove: `${owned}
docker rm -f ${project} ${project}-copy >/dev/null 2>&1 || true
if docker inspect ${project} >/dev/null 2>&1; then echo 'The container could not be removed' >&2; exit 1; fi
rm -rf --one-file-system -- ${q}`,
    // The control file learns of a new timeline only at the next restartpoint; the
    // names of the WAL files it received say it at once.
    status: `if [ "$(docker inspect -f '{{.State.Running}}' ${project} 2>/dev/null || true)" != true ]; then echo '{"running":false}'
elif facts=$(${psql(project, "-At")} <<'SQL'
SELECT json_build_object('running', true, 'system', (SELECT system_identifier::text FROM pg_control_system()), 'recovery', pg_is_in_recovery(), 'lsn', pg_wal_lsn_diff(pg_last_wal_replay_lsn(), '0/0')::float8,
  'received', pg_wal_lsn_diff(pg_last_wal_receive_lsn(), '0/0')::float8,
  'lastChange', to_char(pg_last_xact_replay_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
  'checkpoint', to_char((SELECT checkpoint_time FROM pg_control_checkpoint()) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
  'timeline', greatest((SELECT timeline_id FROM pg_control_checkpoint()), (SELECT min_recovery_end_timeline FROM pg_control_recovery()),
    (SELECT max(('x' || left(name, 8))::bit(32)::int) FROM pg_ls_waldir() WHERE name ~ '^[0-9A-F]{24}$')),
  'conflicts', (SELECT coalesce(sum(confl_tablespace + confl_lock + confl_snapshot + confl_bufferpin + confl_deadlock + confl_active_logicalslot), 0) FROM pg_stat_database_conflicts));
SQL
); then printf '%s\\n' "$facts"; else echo '{"running":false}'; fi`,
  }));
}
