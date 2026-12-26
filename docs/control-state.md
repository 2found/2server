# VM-owned configuration and recovery

2server executes on the operator machine and treats the master VM as the source
of truth: it owns secrets, locks and applied state, and
[workers](cluster.md) hold what their Apps need and a copy of the registry logins. It does not require a
resident agent, public control API or persistent local manifest;
[what runs on your VM](reliability.md#what-runs-on-your-vm) lists the small services
that do stay. A connection file is an optional shortcut. SSH must use a trusted
host key and passwordless sudo. Install Bun and the tools required by the selected
operation; a GCP IAP connection additionally needs authenticated gcloud/IAP access.

## New VM

Use `server bootstrap -f server.local.json --env-file secrets.env --apply` with
an empty server manifest. It runs setup, publishes state and saves the local
connection in one operation. See the [quick start](quick-start.md).
Bootstrap is create-only; use the migration path below for an existing setup.

## First migration from machine A

Run from the consuming project (use `bun 2server/src/cli.ts` for a submodule), or
use the linked `2server` executable. Existing local-manifest mode is still available
for initial setup and migration. Publish the **complete** manifest, not a release
manifest containing only one app:

```bash
2srv server publish -f platform/server.local.json --env-file /private/bootstrap.env
2srv server publish -f platform/server.local.json --env-file /private/bootstrap.env --apply
# connection.json contains just the manifest's ssh object:
2srv connect --connection connection.json
```

Publishing saves only environment variables referenced by the manifest, plus
existing certificate pairs and generated monitoring credentials from the old
operator state directory. It never uploads the operator's SSH private key or
arbitrary shell/cloud-login environment. Missing secrets remain missing and the
operation that needs them fails explicitly. Publication is create-only: it refuses
to overwrite an existing control record. This operation does not change running
containers, adopt legacy apps, issue certificates or alter DNS.

## Machine B: only the connection

```bash
2srv connect --ssh ubuntu@vm.example --identity ~/.ssh/server_key
2srv get app
2srv deploy app api --image ghcr.io/example/api@sha256:<64-hex-digest> --apply
2srv domains --apply
2srv get monitor
```

`connect` checks the VM and saves only SSH fields to `.2server/connection.yaml`
in the current project, mode 0600. It creates `.2server/.gitignore` containing `*`.
Commands discover the nearest `.2server/connection.yaml` from their working
directory upwards (legacy `connection.json` is also accepted). Explicit `--ssh` / `--connection` take precedence; explicit
`-f` or a legacy manifest path selects local mode. With multiple projects/VMs,
pass a connection explicitly when the working directory is ambiguous.

Direct SSH also accepts `--port`; SSH config aliases/agents work normally. GCP:

```json
{"kind":"gcp","project":"example-project","zone":"asia-southeast1-a","instance":"server","iap":true}
```

Use `connect --connection file.json` once, or append `--connection file.json` to
any manifest/resource operation. The file is a structured SSH object, never a
shell command. A machine-specific SSH identity path is kept only in the local
connection file; it is removed from the VM snapshot. Stateless CI can supply
`--ssh` on every invocation and omit `connect` entirely.

Connected commands fetch the current VM snapshot every time. Resource CRUD and
`deploy app --image` persist the complete updated manifest after successful
operation. `scripts/release.sh app/2server/deploy.yaml registry/image:tag context` builds,
pushes, deploys the resolved digest and saves applied state on the VM; it does not
rewrite the source file. Image build/registry
push authentication still belongs to the builder. Existing app migrations and
frontend build arguments remain the application's responsibility.

Every operator machine and CI job that manages one server must run a CLI at least as
new as the last one that changed it. A newer CLI may store fields an older one
does not know; the older CLI then refuses the snapshot and names those fields,
instead of writing it back without them. Upgrade it and retry.

Environment-based app secrets need no credential file on machine B. Explicit
GCP/AWS Secret Manager references still require the operator's authorized provider
identity/CLI; they are not silently converted into frozen secret copies. Use env
references for a self-contained VM-owned secret set. VM/provider power, disks,
backup bucket provisioning and Terraform CRUD retain the original provider
workflow; they cannot depend on contacting a VM that is stopped or destroyed.

## Storage and secrets

The root-only directory `/opt/2server/control/` contains immutable `revisions/`
and an atomically switched `current` symlink. Each revision holds:

- `snapshot.json`: authoritative manifest, referenced secrets and portable state.
- `server.json`: the same manifest for inspection.
- `.env`: an inspection copy of the referenced environment secrets.

A zone with [authenticated origin pulls](operator-guide.md#authenticated-origin-pulls)
adds `certificates/aop-ID/pair.json` to the portable state: the client certificate,
its key and the CA the server trusts. The CA's own key is not kept.

The path is fixed and root-owned, independent of SSH username or home directory.
Operators A and B may log in as different OS users; both must be authorized for
passwordless sudo. Every access refuses symlinked, incorrectly owned or group/world
writable control directories. Reading a snapshot also rejects group/world-readable
control/revision directories or snapshots, and symlinked revision files. The directory is never shared through a network API.

Directories are mode 0700 and files 0600, transferred over SSH stdin. These files
are not mounted into application containers or served by Caddy. Unprivileged host users and ordinary app containers cannot read them. Do not
mount this directory, its ancestors, or the Docker socket into application
containers. Infrastructure with a Docker socket is a root-equivalent trusted
operator, even if the socket mount is read-only. Root/sudo operators
can read them, as they can read runtime container secrets. They rely on host/disk
access controls at rest; the portable backup described below is encrypted.
Do not source or hand-edit the generated `.env`/`server.json`: update through the
CLI so the atomic snapshot remains consistent. `.env` values use JSON quoting;
the CLI reads the exact values from `snapshot.json`, with no shell interpolation.

```bash
# Write the selected referenced keys into a private local secrets.env (0600).
2srv server env --env-file secrets.env --apply
# Or supply new keys along with the app/extension spec that references them:
2srv create app worker --spec worker.json --env-file secrets.env --apply
```

The supplied file is parsed as dotenv without shell expansion, not executed.
Unreferenced keys and process-control environment overrides are rejected.
VM values win over stale exported variables or a checkout `.env`; absent VM keys
never fall back to a developer's secrets. Secret changes are saved configuration;
reload the affected app/extension/domain explicitly to apply them to running
services. Exporting config with `server config --output .2server/server.json`
includes ordinary app env and secret references, but excludes secret values.

Only a private temporary workspace holds fetched secrets/state during a command;
it is removed on completion and on Ctrl-C, SIGTERM or SIGHUP. A command that
changes nothing writes no certificate, key or password file at all. If saving back
to the VM fails after an operation, the CLI returns an error and retains a
mode-0700 recovery directory whose path is reported. Preserve it until the target
state is reconciled; 2server never removes it. A hard-killed process may leave
its temp directory: a later command removes it once that process is gone (one
left by an older CLI after 24 hours). Never attach those files to an issue or
public artifact.

Resource reservations protect mutations that can conflict. Independent image-app
deployments overlap; app secrets reserve their app, while domain reconciliation
reserves shared domain state only during that phase. Setup, server secrets and
shared extension/dependency changes remain exclusive. Snapshot commits merge
independent changes, check reservation ownership and atomically compare/swap the
current revision. See [locking boundaries and rationale](locking.md).

Reads (`get`, `describe`, logs, status, validation, verification, secret listing,
config/backup exports) and plans take no operation reservation and persist no
revision/history. This includes source plans resolving image tags: Docker owns
its layer cache, and resolution uses the digest returned by that pull. Live
container observations may reflect an in-progress deployment.

Provider plans keep their separate local Terraform lock because they write
generated inputs and plan files. Backup-storage holds that lock before writing
its shared tfvars file, through the end of plan/apply, including dry runs.

The lock deliberately has no automatic expiry: a disconnected operator might
still have an in-flight deployment/provider request. Inspect it without taking
another lock or writing an operation log:

```bash
2srv server lock
```

For scoped operations the result includes a `locks` array, each with its resource
keys and `lockId`; legacy/global locks retain the top-level `lockId`. Both include
creation time and the creating operator, machine,
PID and command for new locks. The PID belongs to the operator machine, not the
VM. Older locks may have no owner metadata. After checking that the original
operator/CI process and target operations have stopped, break that exact lock:

```bash
2srv server unlock --lock-id <lockId>          # inspect only
2srv server unlock --lock-id <lockId> --apply  # archive and release
```

Both commands discover the saved connection and accept `--ssh`, `--connection`,
or an explicit `-f server.json`. They work even before initial publication and
can recover an empty lock directory left by an interrupted acquisition. A changed
or released lock rejects an applied unlock; inspect again rather than reusing an
old ID. No age threshold silently authorizes a break.

Breaking a scoped lock releases only that reservation, retaining other active
reservations. Use the updated CLI to inspect/break scoped locks. Breaking a lock moves it into root-only `control/broken-locks/` with an audit of
who broke it and when, and the [history](#history) gets a record. It does not cancel a running deployment, provider request,
or remove app/edge/local operator locks. Of the control snapshot only the history
changes. Updated CLI writers serialize acquire/release/break and snapshot commits
with a short kernel-managed mutex; a revoked writer cannot commit or release its
replacement's lock. The original operation must still be stopped before unlocking,
because external work already in flight cannot be revoked this way.

Do not bypass a held lock with local-manifest mode. Old revisions remain private
recovery points for a while, see [what is kept](#what-is-kept). Do not mix local
`-f` mutations with connected operations after migrating a server.

## Networks of isolated Apps

For an App with `isolated: true` the VM also holds `apps/NAME/blue.net.json` and
`green.net.json`, what each generation connects to, and
`security/networks.json`, the links that should exist now. None of them holds a
secret. `security/app-networks.py` writes the last one and makes Docker match it:
during a rollout, after the web server or a service is recreated, on container
start events and every minute. It also adds the firewall chain `TWO-ISOLATE`,
which keeps these networks away from ports that other containers publish and from
the cluster addresses.

## What is kept

A change that succeeds also removes old copies on the VM. No command is needed.

| Directory | Kept |
| --- | --- |
| `/opt/2server/control/revisions/` | the 20 newest, and always the current one |
| `/opt/2server/apps/NAME/releases/` | the releases of both generations and the 5 newest |
| `/opt/2server/edge/releases/` | the current one, the previous one and the 5 newest |
| `/opt/2server/extensions/NAME/releases/`, monitoring releases | the current one and the 5 newest |

Never removed: a directory younger than one hour, one that a container (running
or stopped) mounts or was started from by Compose, and anything whose name is not
the one 2server gives. While a [server move](move-master.md) is open nothing is
removed. When Docker does not answer, or a pointer such as `current` is missing
or broken, that directory is left as it is. One change removes at most 50 entries
per directory, the oldest first. A cleanup that fails never fails the command;
[`doctor`](doctor.md#retention) reports a directory that keeps growing. Soot
keeps its own releases, and database backups and volumes are not touched.

### Clean up at once

`2srv server cleanup` lists what the rules above allow to remove on the whole
server, with its size, also for deleted Apps. It changes nothing. With `--apply`
it removes all of it in one run, without the limit of 50:

```bash
2srv server cleanup
2srv server cleanup --apply
```

Removed files cannot be restored; take an
[encrypted backup](#encrypted-backup-outside-the-vm) first if you want an older
state. `--apply` holds the server lock, so other changes wait or are refused
until it ends. No App restarts. A directory that another command is using, or
that cannot be judged, is left as it is: the others are cleaned, and the command
ends with `E_PARTIAL` and names it. Running it again is safe.

**Old secrets stay readable by root until their copy is removed.** A revision
holds every secret of its time, an App release holds `app.env`, and an edge
release holds TLS private keys. After you change a secret, the old value remains
until 20 newer revisions exist (and at least one hour), and in the App's releases
until 5 newer ones exist. A server that changes rarely keeps them for months. A
secret that leaked must be revoked where it was issued; removing files here does
not do that. Disk snapshots and backups keep their own copies.

To keep an older state for longer, take an [encrypted backup](#encrypted-backup-outside-the-vm)
before the change.

## History

`2srv history [--app NAME] [--limit 1..50]` lists who changed what, newest first,
with the result and the App's image. It only reads. Each record is a file
`deployments/<uuid>.json` in the control state, so it moves and is backed up with
it.

Recorded: `deploy`, `apply`, `delete` and `rollback`, resource commands such as
`scale`, `secret set` and `delete`, `server env`, `publish`, `bootstrap` and
`restore`, `node add`, `replace` and `remove`, `server maintenance`, `server
harden --apply` on a connected server, `server cleanup --apply`, `server access`, `server move` with its
`rollback` and `finish`, and `server unlock --apply`.

A failure is recorded with its error code, never its message: for a change that
had the server lock (also when it had not changed anything yet), for a node
change past its first step, for `publish` and `restore` when the VM already has
control state, and for `harden`. A secret change names no key and no value. A
command ended by Ctrl-C, SIGTERM or SIGHUP is recorded as `E_INTERRUPTED` when it
had changed nothing and `E_PARTIAL` when its lock stays, before the lock is
released.

A killed command records nothing. When you break its lock, `server unlock`
records who did, with the command in the action, such as `server unlock (deploy)`.

A move keeps the records of its failed runs beside its journal on the old VM and
in the state of the VM that serves then: the old one before `freeze` and after a
rollback, the new one after `open`.

Writing a record of a failure, an interrupt, `harden`, `unlock` or a move never
changes what the command reports. It is given up after 15 seconds (20 after an
interrupt), with a warning; a second Ctrl-C stops at once. On a slow connection,
such as GCP IAP after an interrupt, the record can be lost that way.

Not recorded: previews and audits, a refused command (`E_LOCKED`,
`E_PLAN_CHANGED`, usage errors, an unreadable input file, a move that is
blocked), a failure after the SSH connection was lost (except of a move),
`E_STATE_SAVE`, `provision`, and commands run with a local manifest. So a missing
record does not prove that nothing happened.

**Who is self-declared, not proof.** The user and host are what that machine says
about itself. `agent` is `TWO_SERVER_ACTOR` (lowercase letters, digits, `.`, `_`
and `-`, at most 64), else `claude-code` or `github-actions` when their markers are
set. Anyone who can change the server can write any record.

A record holds no secret value. A file deploy also keeps its source file and the
applied config, as before; plain `env` values are in those, and `history` does not
print them. The newest 50 records are kept, and fewer when together they would
pass 2 MiB. CLI 0.3.1 and older read the new records and keep 20 when they save.

## Encrypted backup outside the VM

Install `age` and `age-keygen` on the operator machine. Generate a recovery identity
outside the repository and store it in your password manager/offline key store.
Keep its public recipient in a separate file; SSH recipients supported by age can
also be used. Losing the private identity makes the backup unrecoverable.

```bash
age-keygen -o /private/recovery.agekey
age-keygen -y /private/recovery.agekey > /private/recipients.txt
2srv server backup --output .2server/server.age --recipient-file /private/recipients.txt
```

This is an explicit snapshot, not a scheduled database backup. Repeat after
configuration/secret changes; your CI can run it after successful deploys and
copy the encrypted artifact to private object storage. A file kept only on the
VM is not disaster recovery. `.2server/` is ignored by Git, so clone alone does
not restore it: sync the encrypted backup separately. Do not store its decryption
identity beside it. Backups contain config, env secrets, certificate pairs and
monitoring credentials, **not database data, Docker volumes, source, container
images, Terraform state or cloud login sessions**.

## When the old VM is gone

This is recovery from a backup, for a VM that no longer exists or cannot be
reached. To change VM, operating system or provider while the old one still runs,
[move the server](move-master.md) instead: it copies the data too.

Keep the original Terraform state/tfvars in a separate durable backend/backup;
never bootstrap another Terraform root over live resources. Restore/create the VM
through that provider workflow, then review a replacement manifest (same server
name), updating SSH, public IP/provider identity and disk attachments for the new
VM. Ensure referenced images still exist in the registry.

```bash
2srv server restore -f replacement.json --backup .2server/server.age \
  --backup-identity /private/recovery.agekey
2srv server restore -f replacement.json --backup .2server/server.age \
  --backup-identity /private/recovery.agekey --apply
2srv connect --connection replacement-ssh.json
2srv setup --apply
2srv extensions --apply
# Restore database and volume backups here, before the apps that use them start.
2srv deploy --apply
2srv domains --apply
2srv verify
```

The secrets, certificates and monitoring credentials come from the backup, the
configuration from `replacement.json`. The preview names Apps, services and domains
that the backup has and the file lacks. To start from the configuration in the
backup, take it out and change what differs on the new VM:

```bash
age --decrypt --identity /private/recovery.agekey .2server/server.age | jq .config > replacement.json
```

A VM that already has control state refuses the restore with `E_CONFIRM` before
anything changes. To replace the state of a live server with the backup, name that
server: `--replace NAME --apply`. Secrets and configuration newer than the backup
stop applying; the state it had is kept under `/opt/2server/control/revisions/`
until 20 newer revisions exist, and the command prints where. A VM of another server, or one that a
[server move](move-master.md) locked, is always refused.

Restore does not restart applications or publish DNS by itself.
Changing SSH must not accidentally preserve the old origin IP/VM/disk IDs. Existing
Caddy adoption also needs its original Caddy/Compose configuration restored; the
control snapshot does not invent a legacy deployment stack. Database recovery and
DNS cutover need their normal readiness/data checks. This is a configuration
recovery path, not a claim of full-server HA or automatic lossless recovery.

## Native source phase recovery

[Soot](soot.md) keeps runtime C3 transactions/snapshots and config/data/credentials
on its fixed instance mounts, independently of the CLI control snapshot.
Initialization may publish the installed management spec with no source or traffic.
Source apply publishes applied spec only after acknowledged runtime readiness;
edge/control publication can still fail afterward. Inspect the same runtime
request and retained private recovery state before retrying. Prepared leases do
not expire automatically. Control backup excludes Soot state, bbolt databases,
runtime images and config transaction snapshots; it is not workload DR.
