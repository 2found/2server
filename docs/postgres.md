# PostgreSQL operations

For a named template app, replace `postgres` in CLI commands with its app name.

This extension manages one PostgreSQL 18 writer on the master and optional
[readers](#readers) on workers. It adds least-privilege roles, recovery checks and
WAL/PITR; it does not provide automatic failover or a guaranteed recovery SLA.

## Credentials and ownership

Store three different, at least 20-character single-line secrets on the VM with
`2srv secret set --app NAME --env-file FILE --apply`:

| Manifest reference | Default variable | Purpose |
| --- | --- | --- |
| `passwordEnv` | `POSTGRES_PASSWORD` | Configured app user: DML, no DDL/role/database creation |
| `migrationPasswordEnv` | `POSTGRES_MIGRATION_PASSWORD` | `two_migrator`: assumes `two_owner` in the configured DB |
| `adminPasswordEnv` | `POSTGRES_ADMIN_PASSWORD` | `two_admin`: cluster administration and backup |

`two_owner` cannot log in. It owns the database/public schema and objects made
by migrations. New tables/sequences owned by it grant app DML/sequence access.
Custom schemas and functions need explicit grants in their migrations. Do not
run ordinary app queries or migrations as `two_admin`; privileged extensions
require a separate reviewed admin operation. The app cannot assume the owner role.

Only private files contain passwords; Compose/build arguments do not. SCRAM
protects password authentication. Database ports are not published, unless
`expose.cluster` publishes one on the encrypted [cluster address](cluster.md);
apps on the master use the existing Docker network. This release does not enable PostgreSQL
TLS. Apps share that network unless they set
[`isolated: true`](source-config.md#network-isolation); an isolated App reaches this database
only through `bindings`, and every other container on the shared network still reaches it.

Initialization is for fresh data only. Changing secret files does not change
existing PostgreSQL passwords. Rotate the database role through authenticated
administration, update the secret, reload, then verify TCP authentication.

A fresh deployment initializes the roles automatically. An existing data directory
must belong to this manifest and contain the expected 2server role layout;
otherwise deployment stops before modifying it. Adoption of arbitrary existing
PostgreSQL clusters is outside this implementation.

## Backup configuration

Add `backup` under `spec` of the App file, with a repository prefix that nothing else
uses, then deploy the file:

```yaml
spec:
  backup:
    engine: pgbackrest
    destination: gs://your-bucket/pgbackrest/server-name
    schedule: "*-*-* 00/12:00:00 UTC"
    fullIntervalHours: 24
    retentionDays: 7
    restoreCheckSchedule: "Sun *-*-* 03:00:00 UTC"
    maxAgeHours: 26
    restoreCheckMaxAgeHours: 192
```

A server manifest (`-f server.json`) takes the same fields in
`extensions.postgres.backup`. With `backupStorage` configured, `backup: {}` is enough.

Omit `destination` to provision/use the managed GCS bucket. Omit `schedule` and
`retentionDays` to inherit `backupStorage` (12 hours and 7 days by default).
For daily backups set `schedule` to `*-*-* 00:00:00 UTC`. Set age thresholds to
allow the chosen schedule plus expected execution time. The full interval is
checked at each scheduled backup, not by a second timer; other runs are
differential. Missing `backup` means no automated backup.

The image builds PostgreSQL 18 Bookworm plus pgBackRest 2.59.2, installed from
the PostgreSQL apt archive, which keeps that exact version. The build was tested
on arm64, and on amd64 by the backup and recovery test of the release run. Backups use one
pgBackRest worker, zstd compression and the database container's resource limits.
WAL archiving runs continuously; `archive_timeout=300` requests segment switches
during activity. This is not a five-minute RPO guarantee: archive failures,
upload delays and missing WAL can extend data loss. Monitor archive lag/failure
and size recovery objectives against measured restore time.

Managed GCS uses the VM service account and
`gs://<project>-<region>-<server>-2server-backup/pgbackrest/<server>`.
The VM needs metadata credentials and storage access scopes. Repository IAM
allows list/read/create/overwrite/delete, with new mutation grants scoped to
that server prefix. External GCS/S3 buckets must supply equivalent permissions;
old create/read-only `backup_bucket` grants alone are insufficient for pgBackRest.
AWS S3 requires `backup.region` and an instance role reachable from the container
(including suitable IMDS hop limit); KMS-encrypted buckets need KMS permissions.
For GCS and AWS S3 no operator credentials or static cloud keys are copied to the
database.

## S3-compatible storage

Both engines can use an S3-compatible service with its own access keys. Create the
bucket first, then add these fields under `spec.backup` of the App file:

```yaml
spec:
  backup:
    destination: s3://my-backups/prod/postgres
    endpoint: https://storage.example.com:9000   # https only: host and optional port
    region: auto                                 # what the service expects
    uriStyle: path                               # path (default) or host
    accessKeyEnv: BACKUP_ACCESS_KEY_ID
    secretKeyEnv: BACKUP_SECRET_ACCESS_KEY
secrets:
  BACKUP_ACCESS_KEY_ID: {provider: vm, key: BACKUP_ACCESS_KEY_ID}
  BACKUP_SECRET_ACCESS_KEY: {provider: vm, key: BACKUP_SECRET_ACCESS_KEY}
```

Add the two `secrets` lines to the ones the file already has, and store the values
with `2srv secret set --app postgres --env-file PRIVATE_FILE --apply`. A key is one
line without spaces.

`endpoint`, `accessKeyEnv` and `secretKeyEnv` go together, need an `s3://`
destination and a `region`. `uriStyle: host` puts the bucket in the host name. The
service must present a publicly trusted certificate; there is no option to trust a
private CA or to skip verification. The key must be able to list, read, write and
delete under the destination prefix (pgBackRest expires old backups itself).

Before uploading a release, deploy writes, reads back and deletes one object from
the VM with the new keys. A refused key, a missing bucket or an unreachable
endpoint stops it with `E_BACKUP`, leaving the running database as it was.
When `backup`, `restore` or `check-backup` fails, the storage is asked with the
deployed keys and the same error names the reason; `backups` asks before it
reads. Only `backup` writes its test object again, the others just list, so a
restore is never held back by a refused write. A changed or rotated key reaches
the VM only when the App is deployed again; until then the scheduled backup keeps
using the old one and, once it is revoked, fails and raises the backup alert.

On the VM the keys live in the release's `storage.env` (root, 0600) and, for
pgBackRest, in `pgbackrest.conf` (the image's postgres user, 0400). Older release
directories keep the keys they were deployed with, so revoke a leaked key at the
service. The container gets no access to the VM metadata service in this mode.

The automated tests run both engines against `versity/versitygw`. No hosted
provider has been verified yet: run `check-backup` or a logical restore against
yours before relying on it.

pgBackRest owns physical-backup expiry. Its time-based retention keeps the full
backup needed to span the recovery window and dependent backups/WAL, so storage
can include objects older than seven days. Independent bucket age deletion must
exclude the repository. The managed Terraform rule expires only `postgres/`
logical dumps; apply `update backup-storage --apply` to older buckets before
PITR use. Deploying PostgreSQL with managed storage does this automatically.
For retention changes, update storage policy and reload the extension to refresh
pgBackRest config. See [pgBackRest retention options](https://pgbackrest.org/configuration.html#section-repository/option-repo-retention-full-type).

Deployment performs the first backup, installs the timer, then performs a
restore drill. If backup/drill fails, deployment reports failure; a healthy DB
may remain running for diagnosis. Check service results, fix the repository or
capacity issue, and rerun the affected operation. Do not claim recovery is ready
from container health alone. Backups need cloud egress; image builds need the
package registry. Schedule reloads with client reconnection in mind.

## Inspect, restore and verify

```bash
2srv app postgres backups
2srv app postgres backup --apply
2srv app postgres check-backup --apply
2srv app postgres restore --recovery investigate --target-time 2026-10-02T00:00:00Z --apply
2srv app postgres recoveries
2srv app postgres remove-recovery --recovery investigate --apply
```

`postgres` is the name of your App here. With a legacy server manifest, add `-f server.json`.
`backups` returns the pgBackRest inventory and status. `--id` optionally
selects a pgBackRest label. `--target-time` accepts an ISO UTC timestamp with `Z`.
Without a target time, restore stops at consistency at the end of the selected
backup; it does not mean replay every subsequently archived transaction.

Physical restore creates a distinct named Docker volume/container, refuses
existing targets, and never attaches the production data volume. It uses VM
networking to fetch archives, but PostgreSQL has **no TCP listener**, no app
network and defaults to read-only. Inspect through `docker exec` using the
configured database. Only trusted archives are supported; restored cluster
roles and secrets come from that backup, so treat the recovery volume as private.
Cutover is a separate operator action after checking rows, constraints,
sequences and representative app queries. Deletion checks ownership labels.

A drill restores the latest backup, waits until recovery completes, queries the
system catalog, then deletes its temporary container/volume and records success.
This proves cluster recovery, not business invariants or every historical PITR
target. Weekly drills and manual recovery need room for another cluster: at least
1.2 times current PGDATA free disk is checked, but WAL growth and older backups
can require more. The recovery container has the configured DB RAM/CPU limits
in addition to the live database, so leave host headroom. Drills serialize with
backup/deployment operations and can add IO load on this single VM.

`backup.engine: "dump"` opts into the optional custom-format logical dumps with
SHA-256 completion files. Their managed prefix is `postgres/`. Recover with:

```bash
2srv app postgres backups   # finished dumps, newest first: id and size
2srv app postgres restore --id DUMP_BACKUP_ID \
  --database restored_app --apply
```

For an external bucket, select the original dump prefix in the manifest used for
that operation. A new database is required; archives restore as `two_owner` in
one transaction without old ACLs/owners. Verify and apply necessary grants before
cutover. Logical dump mode has no WAL/PITR or automatic physical restore drills.

## Readers

One writer on the master, optional asynchronous readers on workers, no automatic failover.

A reader helps when reads use up the CPU of the writer and your App can send some of them to a second
URL. Before that, a larger VM is often simpler. A reader is not a backup: a wrong `DELETE` reaches it
within a second.

Readers need a named App file (`template: postgres`), at least one
[worker](cluster.md) and the writer's port on the cluster network:

```yaml
expose: {cluster: 5432}
spec:
  readers:
    - {node: worker-1, memoryMb: 512, cpus: 1}
  readerWalKeepMb: 4096   # optional; default 4096
```

```bash
2srv plan -f postgres.yaml
2srv deploy -f postgres.yaml --apply
2srv app postgres readers
```

```text
NODE      STATE      LAG        WAL KEPT
worker-1  streaming  0.2s, 0 B  16 MB
```

The deploy restarts the writer once, like every deploy of it. Then it copies the data to the worker over
the encrypted cluster network while the writer keeps running. The worker needs free disk for a full copy
and one fifth more. At most five readers, one per node. A reader's port is open on that worker's cluster
address only. A worker holds the copy of the data and the replication password, which is random and
root-only; it gets none of the App's own secrets.

If a worker in the file does not answer, the deploy stops before it changes anything.

### Read from an App

Bind a second variable to the output `readUrl`:

```yaml
spec:
  bindings:
    DATABASE_URL: {app: postgres, output: appUrl}
    READ_URL: {app: postgres, output: readUrl}
```

An App replica on a worker connects to the reader on the same worker. A replica on the master connects to
the first reader in the file; reads are not balanced over the readers. A worker without its own reader
cannot use `readUrl`, because workers reach only the master. A plan or deploy that would leave an App
there is refused before any change and names the App and the node: add a reader there or bind to `appUrl`.
The same holds for taking a reader out of the file while an App still needs it.

An App on the master keeps the address it was deployed with. To drop the first reader, put another one
first and deploy, deploy the Apps the command names again, then take the old reader out. Dropping it
at once is refused.

What to read there is your decision. A reader is behind the writer, usually by less than a second, so a
row your App just wrote may be missing. Writes fail with `cannot execute ... in a read-only transaction`.
A query on a reader that conflicts with changes from the writer is cancelled after 30 seconds;
`readers` shows how many were. If the reader goes down, `readUrl` fails: the App does not switch to the
writer by itself.

### When a reader falls behind

Writes never wait for a reader. For a reader that is gone, the writer keeps at most `readerWalKeepMb` of
WAL, plus what PostgreSQL keeps between two checkpoints (`max_wal_size`, 1 GB by default). When a reader
freezes or loses its network while the writer is busy, the WAL of up to another minute can come on top,
until the writer gives its connection up. A value above
half of the writer's free disk is refused. A reader that needs more than that is `lost`: it still answers
with old data, but it needs a new copy. A limit that is too low for a busy writer also loses healthy
readers, and can make a copy fail because WAL is removed while it starts.

```bash
2srv app postgres reseed --node worker-1 --apply
```

| State | Meaning | What to do |
| --- | --- | --- |
| `streaming` | follows the writer | nothing |
| `catching-up` | reads WAL it missed | wait |
| `copying` | a deploy or `reseed` is copying the data to it | wait |
| `connecting`, `stopped` | runs without a connection, or does not run | look at the log of the container on that worker, then deploy the file again. If the reader cannot start with the copy it has, the deploy says so: `reseed` |
| `unreachable` | the worker does not answer (for about a minute it can still show as `streaming`, with a note) | repair the worker, or take the reader out of the file |
| `lost` | the WAL it needs is gone | `reseed` |
| `diverged` | has data the writer does not have, for example after a server move was rolled back, or because the writer lost its data | make sure you do not need that data, then `reseed`; otherwise [rebuild the writer](#rebuild-the-writer-from-a-reader) |
| `no-writer` | the writer does not run | repair the writer, or [rebuild it](#rebuild-the-writer-from-a-reader) |

With monitoring installed, two alerts cover this: `PostgreSQLReaderLagging` (more than 60 seconds behind
or disconnected for 5 minutes) and `PostgreSQLReaderLost`. Reload the monitoring App once to get them.

### Remove a reader

Take it out of the file and deploy. The writer drops its replication slot, and the worker deletes the
container and its copy. This also works when the worker is dead; the command then says what may stay on that VM.

`node remove` and `node replace` refuse a worker that has a reader (`E_NODE_IN_USE`). Remove the reader
first. After `node replace`, add it again and it is copied to the new VM. `server move` needs no
preparation: readers stop with the other Apps on the workers and then follow the new master.

### Rebuild the writer from a reader

For a master whose PostgreSQL data is damaged or lost while the VM itself still works. It never happens on
its own. If you have pgBackRest, compare with a [restore](#inspect-restore-and-verify) first.

```console
$ 2srv app postgres promote-reader --node worker-1
Rebuild the writer on master from worker-1.
Last change on worker-1: 2027-02-02T10:14:55Z. Later writes, if any, are lost.
The data is then copied to worker-2 again, over what is there.
The failed data directory is kept as /opt/2server/data/postgres.failed-20270202.
Nothing changed. Pass --apply to run it.
```

It is refused while the writer's container runs. If the container only keeps restarting, stop it on the
master first with `docker stop`. With `--apply`, the command:

1. copies the reader's data to the master and starts it as the writer, on a new timeline. With pgBackRest
   it also replays changes that were archived but never reached the reader;
2. takes a full backup, if the App has `backup`;
3. copies the data to every reader it could compare again.

Apps use the same `appUrl` as before. If the copy fails, the old directory goes back to its place. If the
backup or a reader fails afterwards, the writer stays up and the command names what to run next. Delete
the `.failed-` directory yourself once you no longer need it; it takes as much disk as before.

The other readers are compared first. If one of them has newer data, the preview names it and `--apply`
refuses the older one. A reader that does not answer cannot be compared; it is left as it is until you run
`reseed` for it. If it has changes that the new writer lacks, it cannot follow: `readers` shows `diverged`
when it runs. `plan` says so, and a deploy leaves it running as it is, also when the file changes its
memory or CPU. So `promote-reader` can still use its data. One that is `stopped` cannot be compared: a deploy
tries to start it with what it has, never overwrites it, and ends with `E_PARTIAL` if it does not start.

If the data directory is gone, plan and deploy refuse to start an empty writer while a reader still has a
copy (`E_CONFIRM`), and name the `promote-reader` command. On a master that was set up again, deploy the App
file first: promotion needs its release. That writer starts empty, and a reader with the old data is not
overwritten, by a deploy (`E_PARTIAL`) or by `reseed` (`E_CONFIRM`). Then stop the empty writer on the master
with `docker stop` and run `promote-reader`. If you do not need the old copy, delete the directory named in
the message on the worker instead.

## Statement statistics

Add `statementStats: {}` to record per-statement cost in `pg_stat_statements`:

```yaml
statementStats:
  databases: [reporting]   # optional: also create the view here
  max: 5000                # optional: distinct statements kept (default 5000)
```

The server starts with `shared_preload_libraries=pg_stat_statements`,
`pg_stat_statements.track=top` and `track_utility=off`. Utility statements are
stored without normalization, so tracking them could keep a password literal
from `ALTER ROLE` in shared memory. Statistics are cluster-wide. The view is
created as `two_admin` in the configured database and in each listed database,
so a tool connected to that database can read it.

The library loads only at server start. Enabling the option or changing `max`
recreates the container, which restarts PostgreSQL for every client.
Schedule it like any other reload. Before rollout, deployment checks that each
listed database exists. After rollout it checks that the library is loaded and
that the view answers; a failure rolls back to the previous release. Removing the
option stops collection after the restart and leaves the extension objects in place.
Non-superusers see statement text only for their own role unless granted
`pg_read_all_stats`; only superusers can reset the statistics.

## Monitoring

PostgreSQL deployment installs a one-minute local SQL collector and textfile
metrics; it does not expose a DB credential to Prometheus. Reload the monitoring
extension to install its node-exporter metrics mount and DB alert rules:

```bash
2srv deploy -f platform/monitoring.yaml --apply   # the file of your monitoring App
```

Rules cover DB down, stale collector, failed/overdue backups and drills, WAL
archive failures/backlog, high connections, lock waits, long transactions and
[readers](#readers) that lag or are lost.
Configure `extensions.alertWebhookEnv` with an HTTPS webhook secret
reference for outbound alert delivery. Without it, inspect alerts in Prometheus;
notifications are not sent. Monitoring on the same VM cannot reliably alert on
loss of that whole VM without an external observer.

Use `get monitor`, `get-log extension postgres`, and the host's
`two-<server>-postgres-{backup,restore-check,metrics}.service` journals/results.
Never print password files or publish private bundles. Deleting the extension
stops its timers and removes live DB metrics while retaining database data and
remote backups.
