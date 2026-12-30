# Changelog

## 0.5.4

- Apps that run through Compose now get the new log limit too (5 files of 50 MB). 0.5.3
  changed it only for the other Apps.

## 0.5.3

- App containers keep more logs: 5 files of 50 MB each, up from 3 of 10 MB, so a busy App
  still has hours of history. A running App gets the new limit at its next deploy.
  Allow up to 250 MB of disk per container.

## 0.5.2

- **New App files are no longer isolated.** `2srv init app NAME` does not write
  `isolated: true` any more, so a new App reaches the other containers of its
  server, as before 0.5.0. An isolated App that calls a container it does not name
  in `bindings` fails only on the pages that need it, and nothing warned about it.
- Files that already have the line keep working and stay isolated. To go back to the
  shared network, remove the line and deploy. If an App made with 0.5.0 or 0.5.1
  calls another container, check those pages.
  [Network isolation](docs/source-config.md#network-isolation)

## 0.5.1

- **`2srv server cleanup`** lists every old revision and release that nothing on the
  server uses, with its size. `--apply` removes them all in one run; before, each
  change removed at most 50. What runs, what a rollback needs and the newest copies
  stay. [Clean up at once](docs/control-state.md#clean-up-at-once)
- **A new hostname gets two minutes to answer** after its DNS record is created,
  not 15 seconds. The first deploy of a hostname could fail for that reason alone,
  and with `originPull` it was then rolled back.
- `originPull` was tried against the real Cloudflare and works.
- Deploying an isolated App no longer asks for a new monitoring deploy because of
  files that an earlier, renamed monitoring App left behind.
- `server move` names a command that works when the server uses your own Caddy and
  something is missing: `2srv setup --apply`. It named `server bootstrap`, which
  refuses a server in use.

## 0.5.0

New Apps start isolated, read-only keys reach servers behind GCP IAP and follow a
server move, and the history also shows what failed.

### Before you upgrade

- **Run `2srv server harden --apply` once** on each server. It closes the cloud
  credential addresses listed below.
- **Deploy your monitoring App once**, so the weekly message uses the new checks.
- **If you gave out read-only keys, run `2srv server access refresh --apply`.**
  Until then `doctor` reports `access-outdated`.
- **An App with `cloud-metadata: allow` keeps access to all of these addresses**,
  not only to 169.254.169.254.

### Changes

- **New App files are isolated.** `2srv init app NAME` writes `isolated: true`, so
  another App cannot reach the new one. Name the services it uses in `bindings`,
  or remove the line. Existing files and Apps do not change.
  [Network isolation](docs/source-config.md#network-isolation)
- **Apps are kept away from more cloud credential addresses:** Azure WireServer,
  Alibaba Cloud, the AWS container endpoints and the IPv6 metadata addresses of
  AWS and GCP. [Which addresses](docs/operator-guide.md#applications)
- **Read-only keys work through GCP IAP.** On a server you reach with IAP,
  `server access add` prints a connection file for it. The holder needs `gcloud`
  and the role `roles/iap.tunnelResourceAccessor`, and port 22 can stay closed.
  [Read-only access](docs/read-only-access.md)
- **`server access show NAME`** prints the connection file and `known_hosts` line
  of an existing key again.
- **`server move` takes read-only keys to the new VM.** Holders keep their private
  key and need the new connection file, which the move names. A key that you revoke
  on the new VM stays revoked if you roll back. `move finish` no longer asks you to
  name `/opt/2server/access`.
- **`2srv history` shows what it missed:** a failed `secret set`, `secret delete`,
  `server env`, `publish` or `restore`, a failed move run, and a command ended by
  Ctrl-C or a signal. `server harden --apply`, `server unlock --apply`,
  `server move rollback` and `finish` are there too. A record holds an error code,
  never a message or a secret value. [What is recorded](docs/control-state.md#history)
- **The weekly message reports an App that is cut off from a network**
  (`network-link`), and names old releases, stuck locks and an expiring origin pull
  certificate in plain words.
- `doctor` and the weekly message preview write no temporary file on the server,
  however large the checks grow.
- `server bootstrap` on a server with its own Caddy waits for the restarted Caddy
  before it reloads it. On a slow server it could fail with `connection refused`.

## 0.4.0

2server is safer to hand to an AI agent: a read-only key, a plan that is released
only as reviewed, a history of who changed what, and an interrupt that says what it
left behind. The CLI also updates itself.

### Before you upgrade

- **The first change after the upgrade deletes old revisions and releases on the
  server.** Kept: the 20 newest configuration revisions, and for each App, the
  edge and each service what is in use and the 5 newest releases. To keep more
  history, take a `server backup` first. Each change removes at most 50 per
  directory.
- **After the upgrade, deploy your monitoring App once**, so the weekly message
  also reports the two new `doctor` findings.
- **A renewed server certificate is now served.** Caddy kept the old files
  until it restarted, so deploy once if a certificate was renewed recently.
- **From the second replica on, replicas start three at a time**, not one after
  another. An App with three or more replicas that needs much CPU or memory while
  it boots may need a larger `progressDeadlineSeconds`.

### Changes

- **The CLI updates itself.** A CLI installed with `npm install -g` installs a new
  release in the background between commands, and the next command says so with a
  link to the changes. It never changes files under a running command, and a
  release that does not start is replaced by the version you had. CI, source
  checkouts and project dependencies are left alone. Turn it off with
  `2srv upgrade --auto off`.
  [Updating the CLI](docs/operator-guide.md#updating-the-cli)
- **`2srv upgrade`** installs the latest release now; `--check` only looks.
- **Network isolation, opt-in per App.** An App with `isolated: true` reaches
  only the web server and the services it binds to, and only the web server and
  those services reach it. On a server you already have, run `2srv server harden --apply` once
  before the first use. [Network isolation](docs/source-config.md#network-isolation)
- **Authenticated origin pulls, opt-in per Domain.** With `originPull: true`
  the server refuses a connection that does not present the client certificate
  your Cloudflare zone holds. It needs SSL and Certificates: Edit, and it is not
  yet tested against the real Cloudflare. While any Domain uses it, a request
  whose SNI and `Host` differ gets `421` on every site of that server.
  [Authenticated origin pulls](docs/operator-guide.md#authenticated-origin-pulls)
- **A read-only key for agents and CI.** `2srv server access add NAME
  --public-key FILE --apply` gives a key that can run `doctor`, `get`,
  `describe`, `logs` and `history`, and nothing else: the server refuses a shell,
  files and forwarding, and hides secrets before anything leaves it.
  [Read-only access](docs/read-only-access.md)
- **Release only the plan you reviewed.** A preview prints a plan id;
  `deploy`, `apply` or `delete -f FILE --if-plan ID --apply` goes on only when it
  would still do the same, else it exits 3 with `E_PLAN_CHANGED` and changes
  nothing. Secret values are not part of the id.
  [Reviewed plan](docs/cli-contract.md#reviewed-plan)
- **`2srv history`** lists who changed what, also deletes, rollbacks, scaling,
  secrets and failed releases. The server keeps the newest 50 records, up to
  2 MiB, instead of 20 file deploys. Set `TWO_SERVER_ACTOR` to name a script or
  agent. [History](docs/control-state.md#history)
- **The server no longer keeps every old release.** Old control revisions, App
  releases (`app.env`), edge releases (TLS keys) and service releases are removed
  after a successful change. Nothing that a container uses, nothing younger than
  an hour and nothing during a server move is removed, and a cleanup that fails
  does not fail the command. [What is kept](docs/control-state.md#what-is-kept)
- **`doctor` reports `retention`** for a directory far above what is kept, and
  **`lock-held`** for a lock older than one hour.
- **Logs hide secrets and are marked untrusted.** Every command that prints
  container or VM logs strips terminal control characters and hides the secrets
  it knows. With `--json`, `data.untrusted` is `true`. New: `--since 10m` and
  `--grep TEXT`. [Log text](docs/cli-contract.md#log-text)
- **`2srv schema`** prints the JSON Schema of the source files, and
  `2srv schema --template NAME` that of a template's `spec`, without a server.
- **`help --json` lists commands** with `mutates` and `usage`.
- **A misspelled field is named** with the closest valid one:
  `spec.prot: unknown field; did you mean port?`
- **Ctrl-C, SIGTERM and SIGHUP clean up.** Before any change the server lock is
  released and the command exits 1 with `E_INTERRUPTED`. After changes began the
  lock stays, and the command exits 5 and says what to run. A save that has begun
  is finished first. [Signals](docs/cli-contract.md#signals)
- **`E_LOCKED` says who holds the lock and whether they still run.** When your own
  earlier command ended without releasing it, the error is not retryable and gives
  the `server unlock` command. Locks now name the command, such as
  `deploy App/api`.
- **Commands that change nothing write no certificates or secrets to your disk**,
  and read the server state once. Temporary directories left by killed runs are
  removed by a later command.
- **Faster deploys.** The first replica starts alone, the others in groups of
  three: four that each take 5 s to answer are ready after about 10 s, not 20 s.
  The first replica to miss its deadline ends the rollout, as before. The origin check uses
  one SSH session for all hosts, public checks of several hosts run together, and
  a Cloudflare zone is looked up once. A failed public check names every host that
  failed.
- **Ports of worker replicas are given back** once an App no longer runs on
  workers. They stayed reserved, even after the App was deleted.
- **Template and `Service` files pull their images before the server lock.** A slow
  pull no longer keeps other operations waiting, and a failed one changes nothing.
  The deploy itself is not faster.

## 0.3.1

`2srv doctor` says what is wrong on a server and how to fix it, and monitoring can
send that once a week to Discord.

### Before you upgrade

- **After the upgrade, deploy your monitoring App once.** The server keeps its own
  copy of the checks for the weekly message.
- **Upgrade every operator machine and CI job before you add `digest`** to a
  monitoring App. CLI 0.3.0 and older refuse a server whose monitoring spec has
  it, also with `enabled: false`.
- **`validate` now prints advisories** (`Advisory: …`), as `plan` and `deploy`
  already did. They block nothing.

### New

- **`2srv doctor`** lists what is wrong, by severity, with a fix for each:
  security settings, waiting OS and Docker updates, a needed restart, end of OS
  support, PostgreSQL backups, disk space, certificates, Apps that are down, silent
  workers and firing alerts. It changes nothing. `-f FILE` adds what a file should
  change before its next deploy, and `--json` gives stable finding ids.
  An update of a package on hold is listed too, and says so. It does not check a
  worker VM's own settings, updates or disk. [Doctor](docs/doctor.md)
- **Weekly message:** `digest: {enabled: true, day, hour}` (UTC) in a monitoring
  App with a Discord webhook. Off unless you set it. `app NAME digest` shows the
  message and `--apply` sends it. [Weekly message](docs/doctor.md#weekly-message)
- How to [update Docker on a running server](docs/doctor.md#updates-container-runtime).

### Fixed

- **`server harden --apply` no longer fails because fail2ban is still starting.**
  It waits up to 20 seconds for the `sshd` jail; a jail that stays down is still
  reported. `server bootstrap` waits the same way.

### Tested

- `doctor` and the weekly message were tested on simulated servers, in containers
  and, for the timer, on a systemd test host (Ubuntu 22.04). `doctor` also ran on one
  real server (Debian 12). No message has been sent to real Discord yet.
- The PostgreSQL backup image on **amd64** is tested: its backup and recovery test
  passed in the release run of 0.3.0 on GitHub. The 0.3.0 notes below say it was
  not.

## 0.3.0

Move a server to a new VM, add workers, give agents JSON and stable error codes,
and use 2server under Apache-2.0.

### Before you upgrade

- **Exit codes changed.** A failure now exits 1 to 5 by kind: 1 failed, 2 wrong
  usage or file, 3 refused and nothing changed, 4 cannot connect or not allowed,
  5 partly applied. Before, almost every failure exited 1. Check scripts that
  compare the code with 1. See [the CLI contract](docs/cli-contract.md).
- **Error text changed.** Errors read `CODE: message`, with a hint. Scripts that
  match the old wording should use `--json` and `error.code`.
- **Upgrade every operator machine and CI job before the first `node add`.** A
  CLI older than 0.3.0 refuses a server that has workers.
- **`url-shortener`: the bare hostname now answers 404.** It redirected to a fixed
  site. Set `homeUrl` (an `https` URL) in the App file to choose where `/` goes, before you
  deploy it again. `plan` says so while it is missing.
- After the upgrade, apply your monitoring App once to collect worker and reader
  metrics.

### New

- **Move a running server to a new VM or OS** with `server move`: preview,
  `--copy-only`, resume after an interruption, `status`, `rollback` and
  `finish`. Data is copied while Apps run; visitors see a maintenance page for
  the last copy and the DNS switch. Only DNS records that 2server owns change.
  The DNS switch was tested against a simulated Cloudflare API, not yet on a real
  zone.
  It also moves an existing Caddy and adopted Compose Apps. `finish` deletes
  nothing until you name every item the move did not copy.
  [Move a server](docs/move-master.md)
- **`server maintenance on|off|status`** shows a 503 page with `Retry-After`
  that stays up through domain deploys. It needs the Caddy that 2server set up.
  [Maintenance](docs/maintenance.md)
- **Worker VMs.** `node add|list|status|remove|replace` over WireGuard, App
  replicas placed with `spec.placement`, one traffic switch and rollback across
  nodes, `logs --node`, and `expose.cluster` for services that workers use.
  [Worker nodes](docs/cluster.md)
- **PostgreSQL read-only copies on workers** (`spec.readers`, output
  `readUrl`): `app NAME readers`, `reseed` and `promote-reader`. An App on a worker
  reads from the copy on that worker, Apps on the master from the first copy. The writer
  keeps a bounded amount of WAL for a reader that is gone.
  [Readers](docs/postgres.md#readers)
- **PostgreSQL backups on S3-compatible storage** with its own keys
  (`backup.endpoint`, `accessKeyEnv`, `secretKeyEnv`), for both engines. Tested
  with versitygw. New pgBackRest images build again from the PostgreSQL apt archive
  (tested on arm64, not yet on amd64).
  [Storage](docs/postgres.md#s3-compatible-storage)
- **For scripts and agents:** `--json` on every command, stable error codes,
  `--help` on every command, `--version`, "did you mean" for typos, and the
  cause of SSH, sudo, Terraform and failed-release errors with secrets
  redacted. [CLI contract](docs/cli-contract.md)
- A [GitHub Actions example](examples/ci/release.yml) that releases `main`,
  `stg` and `dev`, each to its own server. Not yet run on GitHub.
- The GCP Terraform root takes an `image` variable, and both roots take
  `worker = true` to keep ports 80 and 443 closed.

### Changed

- **Licence: Apache-2.0.** Earlier versions were published as `UNLICENSED`. The
  licence does not grant the 2server or 2found names and logos.
- The agent plugin has the same version as the CLI.
- **`server restore` says why it refuses a server that has state of its own**
  (`E_CONFIRM`), before it uploads anything. `--replace NAME` replaces that state
  with the backup and keeps the old one on the VM.
- A deploy leaves a PostgreSQL reader alone when it has data the writer lacks, and
  `plan` says so. `promote-reader` can still use that data.
- `deploy --apply` and `rollback --apply` end with a line that names the image.
  `rollback` without a previous release says so instead of `No such container`.

### Fixed

- **`--env-file` with a wrong path** printed an error of Node and exited 9. It is now
  `E_INVALID_FILE`, exit 2, also with `--json`.
- A failed release names the path that was checked, and a mistyped App name
  gets a suggestion.
- **One missed probe no longer undoes a rollout.** In the 20 seconds after a
  Compose app is switched to the new generation, 2srv restores the previous
  route only after two failed health probes in a row. A single miss (a busy
  host, a slow `docker run`) is probed again two seconds later, and a rollout
  never commits on a miss.
- **The cliproxy quota alert disables Antigravity accounts Google wants
  verified.** An enabled account that answers `403 VALIDATION_REQUIRED` is
  disabled through the management API and announced once in Discord, with how
  to bring it back. Before, CLIProxy cooled it for 30 minutes and then routed
  the next request to it again; that request failed without falling through to
  the next channel.

## 0.2.39 — 2026-11-11

- **A Soot runtime image may ship Node.js.** A receipt from Soot 0.15.2 or
  later lists `/bin/node` among its executables, so pack tools that run
  `node` work on a 2srv App. 2srv accepts it only when the receipt names one
  `node` dependency whose file list measures `/bin/node` with the same hash.
  - A receipt that lists node without those measured files is refused, as
    before, with `Unsupported executable closure`.
  - `/bin/sh` and `/bin/timeout` are still required.

## 0.2.38 — 2026-11-10

- **A rejected Soot deploy says why.** When the Soot runtime refuses a
  prepare or commit, 2srv now prints the runtime's own message beside the
  reason code. For example, it names the pack that two sources install,
  where it used to print only `validation_failed: request_rejected`.
  - The message is treated as untrusted text: control characters are
    dropped and it is capped at 400 characters.
  - Codes and reasons are still limited to `[a-z_]`.

## 0.2.37 — 2026-11-09

- **PostgreSQL can record per-statement statistics.** `statementStats: {}`
  preloads `pg_stat_statements` and creates its view in the app database
  and any database listed in `databases`.
  - Utility statements are not tracked, so a password literal in
    `ALTER ROLE` is never stored.
  - Enabling it restarts PostgreSQL. Deployment refuses a listed database
    that does not exist, then checks the loaded library and the view after
    rollout and rolls back on failure.

- **Email routing can manage the zone catch-all.** An optional `catchAll`
  block with `destination` and `enabled` forwards every apex address with
  no matching route, through Cloudflare's singleton catch-all rule.
  - Deploying renames an unnamed default drop rule to
    `2server:<instance>:catch-all`; a catch-all carrying a foreign name
    stops deployment.
  - Omitting `catchAll` never deletes an existing rule; an owned one is
    reported in `retainedRules`.
  - The destination must be an external inbox, not an address on the zone
    itself, to avoid forwarding loops.

## 0.2.36 — 2026-11-08

- **WAF rules can exempt verified-bot categories.** A zone rule may set
  `exceptVerifiedBotCategories` to Cloudflare verified-bot category names
  (for example `Search Engine Crawler`); matching gains
  `not cf.verified_bot_category in {…}`.
  - This lets a generic user-agent token (`bot/`) block AI crawlers, SEO
    tools and scrapers on a path while real Googlebot and Bingbot keep
    indexing it.
  - An unverified user agent claiming to be a search engine has no verified
    category and is still matched.
  - Category names are validated (`A–Z`, spaces, `&`, `-`, max 20 entries).

## 0.2.35 — 2026-11-08

- **Monitoring defaults move to current upstream images.**
  - Prometheus v3.16.0 (was v3.2.1), Alertmanager v0.34.2 (was v0.28.1) and
    node-exporter v1.12.1 (was v1.9.0). An App that pins `spec.images` keeps
    its pin.
  - The generated Alertmanager config and alert rules are checked against the
    new images by `amtool check-config` and `promtool test rules`.
- **The cliproxy quota-alert sidecar defaults to Bun 1.4.4** (distroless,
  digest-pinned). The 1.3 line receives no further patches.

## 0.2.34 — 2026-11-07

- **`server harden` honors the exceptions a monitoring App declares.**
  - Deploying monitoring writes `security.allowedPublicPorts` and
    `allowedContainers` to `/opt/2server/security/allowed.d/<app>`.
  - The audit reads every file there, so the CLI report and the security
    alerts no longer disagree about an expected listener or container.
  - Only digits and Docker-name characters are read from a file; it is never
    evaluated. Removing the App removes its file.
- **The host baseline no longer assumes Google Cloud.**
  - fail2ban exempts the GCP IAP range (35.235.240.0/20) only on a server
    reached through IAP (`ssh.kind: gcp`, `iap` on). Every other host, on any
    provider, exempts loopback only. An IAP server's jail is unchanged.
  - `metadata:isolation` now also requires the firewall's `DOCKER-USER` jump to
    169.254.169.254, not just the refresh service running.
  - The remaining GCP/AWS-only paths (S3-compatible backups, managed backup
    storage, VM identity, other metadata addresses) are listed in the
    [roadmap](docs/roadmap.md#provider-neutral-hosts).

## 0.2.33 — 2026-11-07

- **Host security baseline and audit.**
  - `server harden` audits a 2server VM read-only.
    - It reads the effective SSH settings, sysctl, the fail2ban jail,
      unattended upgrades, pending security and container-runtime updates,
      reboot need, metadata isolation, public listeners (published Docker
      ports included), and risky containers (privileged, host network,
      `SYS_ADMIN`, Docker socket).
    - It refuses a VM without 2server ownership; with `-f`, it also refuses a
      VM owned by another server name.
    - Each public listener is named by its process or container. The GCE
      guest agent's plugins (random ports) are skipped.
  - `server harden --apply` sets the SSH, fail2ban, sysctl,
    unattended-upgrades and name-resolution (LLMNR/mDNS off) baseline.
    - Each part is validated before reload.
    - A rejected SSH drop-in is rolled back.
    - It never restarts Docker, reboots or upgrades a package.
  - Bootstrap now uses the same baseline. Over the previous SSH drop-in it adds:
    - no agent or stream-local forwarding;
    - TCP forwarding `local`;
    - `LoginGraceTime 30`;
    - an explicit `sshd` jail on the systemd journal, with `python3-systemd`
      installed.
  - A Docker installed by bootstrap gets `live-restore` and bounded logs.
  - See [the operator guide](docs/operator-guide.md#host-security-baseline).
- **Monitoring runs the same audit every 15 minutes.**
  - It exports `two_security_*` textfile metrics, with no container mounts.
  - Nine new alerts: `SecurityBaselineDrift`, `UnexpectedPublicListener`,
    `InsecureContainer`, `SecurityUpdatesPending`,
    `ContainerRuntimeUpdatePending`, `UnattendedUpgradesStale`,
    `HostRebootRequired`, and `SecurityAuditMissing`/`Stale`. Each carries
    `severity` and a `summary`.
  - `spec.security.allowedPublicPorts` and `spec.security.allowedContainers`
    declare expected exceptions.
  - See [reliability](docs/reliability.md#host-security-audit).
- **Edge security headers.**
  - Every site sends `Strict-Transport-Security: max-age=31536000` for its
    exact host. It is set only when the upstream sent none, so an app's own
    policy wins.
  - Each domain re-renders once on its next apply.
  - The managed Caddy container drops all capabilities except
    `NET_BIND_SERVICE`. This applies at setup.

- `cliproxy` has an opt-in `spec.quotaAlert` (`webhookEnv`, `models`,
  `thresholdPercent`, `intervalMinutes`, `repageMinutes`, `image`). It runs as
  a sidecar container in the gateway's compose project. The image is
  distroless Bun, pinned by digest. The container runs as its own uid with a
  read-only root, no capabilities, no host mounts except its state directory,
  and no Docker socket. Nothing runs on the VM host.
  - It reads the gateway's live quota with the same probes as `app NAME quota`
    and posts to a Discord webhook:
    - when the best remaining percent across a model's accounts reaches the
      threshold;
    - again every `repageMinutes` while the model stays low;
    - once on recovery.
  - Failing accounts are reported separately, and so is a gateway that is
    unreachable for three runs.
  - Gateway data is treated as hostile: values are shown in code spans,
    mentions are disabled, and responses are size- and time-bounded.
  - The webhook URL and management key reach only the sidecar's uid, as one
    read-only `0400` file.
  - Every deploy removes the host timer that the unreleased first version
    installed.
  - See [the runbook](docs/cliproxy.md#quota-alert).
- Stateful extensions can declare `sidecars` (more containers in the same
  compose project, each built on the engine's safety baseline). Rollout and
  rollback now run `compose up --remove-orphans`, so a sidecar that a release
  drops is stopped.

## 0.2.32 — 2026-10-30

- The readiness gate's bounded probe reads its HTTP status from a temporary
  file instead of a command substitution. When `timeout` killed a stalled
  `docker run`, the probe's surviving children still held the substitution's
  pipe, so the rollout (and the deploy transport) waited for the whole stall
  even though the gate had already given up: a 60s stalled probe made a
  one-second gate take a minute. On GitHub's runner this turned a 4s rollout
  into 8s and then a timeout; the file has no reader to block. The regression
  test now stalls for 60s and still expects the rollout back within 10s.

## 0.2.31 — 2026-10-30

- Zone WAF rules accept `paths` (`{exact}` or `{prefix, contains?}`) and can
  match verified bots (`matchVerifiedBots`) or a missing User-Agent
  (`matchEmptyUserAgent`). Free-plan custom rules cannot use regex, so
  `{prefix: /truyen/, contains: /chuong-}` is the way to cover every chapter
  page; `matchVerifiedBots` requires `excludeVerifiedBots: false` and should
  stay path-scoped so real crawlers can still read robots.txt.

- Soot app secrets accept `@` and `%`. The value lands unquoted in an
  `app.env`, and those characters are shell-inert, so a PostgreSQL URL
  (`postgres://user:p%40ss@host/db`) no longer fails deployment; the guest
  host's `app.env` validator accepts the same alphabet.

- A failed extension rollout now says why. `compose up --wait` errors were the
  one failure whose reason existed only on the VM, and the deploy transport
  deliberately hides command output, so an operator saw only "inspect the
  operation on the target" (and had to reproduce the failure by hand). The
  rollout now writes compose's stderr beside the release, reads back a curated
  diagnostic after rollback — container state/exit/OOM, health and failing
  streak, the last compose error lines, the container's last log lines — with
  credential URLs reduced to `scheme://***@host` and secret-looking lines
  dropped. The transport still never exposes raw stdout/stderr.

## 0.2.30 — 2026-10-20

- Zone cache rules accept `authorization: allow` (default `bypass`). Cloudflare
  will not store a response to a request carrying `Authorization` unless a rule
  says so, and the guard was unconditional: a viewer-free listing — one that
  describes its rows (`access: premium`) instead of filtering them per reader —
  could therefore never be served from the edge to the mobile clients, which
  always send a Bearer token. Measured on a production site 2026-10-20: 92% of
  one listing path's edge traffic is iOS/Android, all of it
  `DYNAMIC` under the default. The opt-in is narrow by design; a cached
  authenticated body reaches a different account, so it belongs only on a path
  whose payload reads no caller.

## 0.2.29 — 2026-10-19

- `cliproxy`: `antigravityCredits` renders under
  `oauth.providers.antigravity.antigravity-credits`, where CLIProxyAPI v8 reads
  it. The previous top-level `providers` section was unrecognized and commented
  out during v8 migration, so the switch never took effect. The AI gateway guide
  now also states that the Management Center cannot save configuration back to
  the read-only release mount; config changes go through the App source.

- Zone cache rules accept `bypassHeaders`: a request carrying any listed header
  is excluded from the rule's eligibility. Cloudflare ignores `Vary`, so a
  Next.js reader cannot cache a guest-identical HTML document without also
  excluding the `Rsc` / `Next-Router-Prefetch` fetches that share its URL —
  otherwise a stored document is answered to a client-side navigation that
  expected the RSC payload.

- Zone cache rules compare their provider state canonically: Cloudflare returns
  `action_parameters` in its own key order, and the previous byte comparison
  made every owned rule report `update` on every plan and re-PATCH on every
  apply — noise that hides real drift.

- A single serving upstream is evicted far less eagerly: the edge's active
  health check now needs five misses 10s apart (~50s) instead of three 4s
  misses. On a CPU-contended host a live app answers its probe in 5-9 s
  (measured on a production app 2026-10-19), and with one peer behind the edge every
  such ejection turned a slow minute into a 502 for every request. Replica
  sets keep the fast shed (5s interval, 2s timeout, 2 fails, `fail_duration`).

- New optional `edgeHealthPath` on an App: the path the **edge** probes, when
  it should differ from `healthPath` readiness. Point it at a liveness route
  when `healthPath` checks a dependency, so a database hiccup cannot eject the
  only upstream while the rollout gate still proves readiness. Defaults to
  `healthPath`; the probe advisory now also names `edgeHealthPath: /`.
  See [the App schema](docs/source-config.md#one-manifest-generated-runtime).

## 0.2.28

- Template Apps can mount `configFiles`: files in the workload's own format,
  read beside the App file and stored in its desired state, with `${NAME}`
  replaced at deploy time by the App's declared VM secrets (`$${` is a literal).
  A file at a path the template already mounts replaces that mount. This is the
  generic way to set upstream options a template does not expose; see
  [config files](docs/source-config.md#config-files). `cliproxy` documents its
  native config file and stops growing per-option fields; its existing fields
  keep working for sources without a config file.

## 0.2.27

- `cliproxy`: `openaiProviders` adds OpenAI-compatible upstreams reached by API
  key (OpenCode Zen/Go, OpenRouter...) with static request headers; the key is a
  VM secret written only into the private release config. `payloadOverrides`
  renders CLIProxyAPI `payload.override` rules that set request fields for
  matching models, such as `thinking.type: disabled` for a reasoning model whose
  clients cannot send it. `antigravityCredits: true` lets Antigravity accounts
  spend Google AI credits after their quota. All three are optional; existing
  sources render the same config. See [the AI gateway guide](docs/cliproxy.md#api-key-upstreams-request-overrides-and-credits).

## 0.2.26

- `cliproxy`: `app NAME quota [ACCOUNT]` queries live upstream remaining quota
  percentages, reset windows, and account verification links through the
  container's `/v0/management/api-call` (`$TOKEN$`) without exposing OAuth
  tokens; `app NAME reset-quota ACCOUNT|--all --apply` clears active cooldown
  latches immediately; `app NAME accounts` includes request throughput and
  active cooldowns; and deploying enables the official CLIProxyAPI Management
  Center Web UI at `/management.html` (`MANAGEMENT_STATIC_PATH=/data/static`),
  authenticated with `CLIPROXY_MANAGEMENT_KEY`.
  `accounts` keeps files whose listing sets `cooldowns: null`; `quota` isolates
  a failed probe; Codex usage sends `Chatgpt-Account-Id` from
  `id_token.chatgpt_account_id`; `reset-quota --all` only clears active latches
  and does not report success without `auth_index`.

- A CLI that reads a VM control snapshot written by a newer CLI now says so,
  names the unknown fields (never values) and asks for an upgrade, instead of
  the bare "Invalid server control snapshot". The snapshot stays strictly
  validated, so an older CLI still never writes it back without newer settings.

- `cliproxy`: `app NAME priority ACCOUNT PRIORITY --apply` sets the order
  accounts are tried in. Requests go to the highest priority with a ready
  account on any channel, so a lower-priority model in the same alias serves
  only while the preferred ones are cooling down — an ordered fallback.
  `accounts` shows a non-default priority. Cooldowns are now saved beside the
  accounts, so a deploy no longer retries accounts whose quota is spent; a
  stream that fails before its first byte is retried once on another account
  (`streamBootstrapRetries`); request bodies over `maxRequestBodyMb` (default
  32) answer 413.

- New `cliproxy` template: an OpenAI-, Claude- and Gemini-compatible AI gateway
  ([CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) v8.0.29) over
  OAuth provider accounts. It runs unprivileged with a read-only root and a
  256 MiB limit (about 20 MiB idle), takes one client key per consuming app,
  declares model aliases in the App source and publishes an internal
  `endpoint`. Only a bcrypt hash of the management key reaches the container;
  the control panel, request logs and usage statistics are off. `app NAME
  accounts|models|login|import|disable|enable|remove` manage accounts through
  the container-local management API, never printing tokens. See
  `docs/cliproxy.md`.

- `validate`, `plan` and `deploy` of an App or Service file print an
  `Advisory:` line on stderr for a probe that will cost CPU for the life of the
  workload: `healthPath: /` (the edge probes it every 5s per instance, and `/` is
  usually a rendered page), a `healthCheck` more often than every 10s, or one
  that starts an interpreter (`node -e`, `python -c`, …) more often than every
  30s. Advisories never block a deploy.

- The VM usage snapshot ends with an automatic findings section: healthchecks
  under 10s, interpreter probes under 30s, timers polling more often than every
  30s, running containers that 2server does not manage (often a duplicate of a
  managed service), and active cloud vendor agents (Google ops-agent and
  OS Config, AWS SSM/CloudWatch, Azure Monitor, DigitalOcean, Datadog, New
  Relic) that may duplicate your own monitoring.

- Deploys of different apps no longer wait for each other's domain phase. An App
  file with domains used to take the server-wide `domains` reservation on every
  deploy and republish the edge, reload Caddy and rewrite its Cloudflare cache
  rules even when nothing had changed. When the committed specs, the stored
  certificate, the live edge files (digests compared on the VM), DNS, SSL mode
  and cache rules already match, the deploy now only verifies the origin and
  public routes, without the reservation. Any difference, failed read or failed
  check runs the full phase as before and prints why.

- Domains that share a Cloudflare zone keep their cache rule positions. Without
  a zone path policy, a Domain's rule had to be the last in the zone, so each
  deploy moved its rule to the end, behind its neighbour's, and no Domain in a
  shared zone ever counted as unchanged. Domain rules select disjoint hosts;
  the rule now only has to sit before the first zone policy, or, without one,
  have no unmanaged rule after it.

- The route switch no longer runs `caddy validate` before `caddy reload` under
  the edge lock. A reload validates the whole configuration and keeps the
  running one when it is rejected, so the extra pass only lengthened the lock
  that every app's switch shares. Failed reloads restore the previous route as
  before.

- Deploys hold their locks for a fraction of the time. Each remote step reuses
  one OpenSSH connection per transport instead of opening its own; through a
  GCP IAP tunnel a step went from 4-7s to about 0.15s, and later steps skip
  `gcloud` altogether by running the `ssh` command it reports. A connected
  `plan` of a monitoring file took 32s and 4.2s of local CPU; it takes about 7s
  and 1s. The master lives under a private `/tmp/2srv-ssh-<uid>/` and closes
  120s after last use; `TWO_SERVER_SSH_MUX=0` turns reuse off.

- The previous generation drains and stops after the rollout returns. It used
  to keep the app's control reservation (and any server-scoped operation queued
  behind it) for `drainSeconds` plus the stop, 70s+ by default. A detached VM
  process keeps the app's VM lock until it has stopped, so the next rollout of
  the same app still waits for it (now up to 120s + drain + stop); other apps
  and server operations do not. A generation that fails to stop is logged to
  the journal under tag `2server`.

- Readiness and origin probes run `curl` on the host against the container's
  address, about 25ms, instead of starting a `curlimages/curl` container per
  attempt (~1.5s and ~2s of host CPU each on a busy 2 vCPU host). An `internal`
  network, a host without `curl` or a container without an IPv4 address there
  keep the containerized probe. A digest the VM already holds is no longer
  pulled again under the app lock, and extension image tags resolve in
  parallel.

- Cloudflare reads overlap: a domain's zone, SSL mode, records and cache
  ruleset are fetched together, a zone shared by several domains is looked up
  once, and DNS publish re-reads every host of a domain together before the
  first write. Writes stay sequential.

- `TWO_SERVER_LOCK_WAIT=SECONDS` (0-3600) lets an app or other scoped mutation
  wait for a conflicting reservation, such as a brief server operation, instead
  of failing at once. Server-scoped operations still fail at once. Waiting
  acquires back off from 250ms to 2s between polls.

- The monitoring runtime collector forks about a quarter as many `jq`: every
  app generation, retired contract, extension bundle and template identity is
  read by one `jq` per kind instead of one to three per item, and the observer
  configuration by one instead of five. On a host with ~40 containers a run
  went from ~2.4s to ~1.0s of CPU, every minute. The metrics are unchanged.
  Takes effect when the monitoring extension is next applied.

- The skill has a VM usage audit: `scripts/usage-snapshot.sh` attributes CPU,
  pressure, memory, timers, restarts and Docker exec activity on a host without
  changing it, and `references/usage-audit.md` guides an agent from that
  measurement to a ranked, verifiable optimization proposal.

- `2server-metadata-events.service` (0.2.19) no longer exits at once on
  Docker 29. Its `docker events --format '{{.ID}}'` named a field Docker 29
  removed, so the stream failed on start and systemd restarted the unit every
  5s, running the policy each time. The format now reads `.Action`. Takes
  effect at the next `server bootstrap`; a host bootstrapped with 0.2.19 needs
  it re-run.

- The monitoring runtime collector costs about a quarter of the CPU it did. It
  forked a `docker inspect` and four to six `jq` per probed container every
  minute, plus a `jq` per app field and three per upstream; with ~40 containers
  that was 11-12s of CPU per run on a 2 vCPU host. It now snapshots every
  container with one `docker ps`, one `docker inspect` and one `jq`, reads each
  app and the upstream list with a single `jq`, and still inspects by name
  anything the snapshot lacks. The metrics are unchanged. Takes effect when the
  monitoring extension is next applied.

- The cloud-metadata policy refreshes when a container starts instead of every
  5s. `2server-metadata-events.service` follows `docker events` and runs the
  policy for each start, so a granted workload restarted outside a deploy gets
  its access back at once instead of up to 5s later; the timer remains as a 60s
  safety net. Deny stays the chain default. Takes effect at the next
  `server bootstrap`.

- A single-upstream route no longer drops its only server for one slow probe.
  App and Compose blue/green Caddy snippets now give `/healthz` 4s (was 2s) and
  need three misses (was two), about 15s, before they remove the sole peer. On a
  CPU-starved host the old values ejected a working server and answered every
  request with `503 no upstreams available` until two probes passed again. A
  server that stays unready is still removed. Multi-replica pools keep the
  faster 2s/two-miss ejection, since a sibling serves while one is unready. The new snippet takes effect at
  the app's next deploy.

- Template container healthchecks run every 30s instead of every 5s (NATS,
  PostgreSQL, Redis, Meilisearch, imgproxy) or 10s (Prometheus, Alertmanager,
  node-exporter). Docker starts a process for every probe, which cost a 2 vCPU
  host about a fifth of a core. `start_interval: 2s` keeps the start period
  fast, so `up --wait` still sees readiness within about 2s. The time before a
  failing container turns `unhealthy` is unchanged (about 120s; 60s for
  monitoring). Needs Docker Engine 25 or newer. The new check applies when the
  extension is next applied, which recreates its container.

- Soot installs as a bare runtime and upgrades its own package: handoff,
  readiness check, and the previous release restored on failure. A repository
  ships its slice with `kind: SootSource` (`init soot-source` writes one)
  without restarting the runtime. `deploy -f FILE --apply` plans, prints the
  decision and applies it; replacing Nest edits needs the source id or
  `--replace-edits`. `app NAME rotate-token` applies a rotated operator token.

- Soot and Meilisearch no longer run as root. Both run as `65532:65532`, with a
  read-only root, all capabilities dropped and `no-new-privileges`. Soot's
  host adapter gives that user its four writable mounts before every start,
  walking by directory descriptor so it never follows a planted link, and
  hands them back to root when an older release without a `user` is restored.
  The mounted release stays root's; that user's group reads only its receipt.
  Staging re-owns the inbox and archive cache for the user already running.
  Meilisearch converts its data path in place (the `.2server-owner` marker
  stays root's), spills indexing temp files to `/meili_data/tmp`, and only
  that user can read its key-bearing config and readiness files.

- App Domains gain three opt-ins: `healthPath` points the origin and public
  probes at a readiness path for API origins that do not answer `GET /`;
  `allowFraming` drops the edge's `X-Frame-Options: DENY` for an embeddable
  widget host; `clientIp: cloudflare` forwards the visitor address
  (`CF-Connecting-IP`) as `X-Forwarded-For` on direct proxy targets, trustworthy
  only while the origin admits Cloudflare ranges alone.

- Soot `spec.secretEnv` delivers further declared VM secrets to the runtime
  through a private `credentials/app.env`, validated before the old owner
  stops; the public-web challenge secret must be listed. List-valued `*Env`
  fields now count as secret references. Restore verifies only operator-port
  domains, retries public verification with a DoH fallback and names an
  unresolved public phase; retirement accepts domain-retirement edge releases.

- Opt-in Service hardening: numeric `user` (data path handed to that UID:GID
  without following links), `readOnly` (read-only root plus a small `/tmp`
  tmpfs), `capDropAll` and `pidsLimit`. Existing Services render unchanged.

- `app NAME delete --purge` (and `delete extension NAME --purge`) removes a
  template app or Service completely: container, extension root, owned data
  path, unused images, instance lock, app-scoped VM secrets and deployment
  records. It refuses routed domains, unproven data ownership, unsafe paths and
  templates with host or external artifacts (PostgreSQL). Soot purges through
  its host adapter after retire semantics. Plain delete still retains data.

- Source image App applies/deploys download images before reserving the app,
  then reload and revalidate VM state/secrets under lock. Runtime digest pulls,
  migrations, readiness and drain retain their existing protection. Connected
  control locks emit stderr wait/hold timings and blocking reservation IDs;
  contention is reported separately from SSH/ownership failures.

- Independent `meilisearch` App template for platform search: persistent named
  instances, app-scoped private master-key files, indexing resource bounds and
  authenticated readiness. Soot connectors and data pools are configured separately.

- Release CI now uses the exact package version and an immutable Git tag, then distributes the npm CLI with versioned docs, download metadata and checksums after verification. Ordinary main pushes no longer invent npm versions.

Release candidate; these entries describe the working tree, not the npm `latest`
package. CI publishes the version in `package.json` under its matching Git tag.

- Named native `soot` template separates pinned Linux runtime code from reviewed
  offline C1 source. Private plan artifacts bind VM/control/source/receipt and C3
  revisions; initialization and replacement need exact explicit review. Runtime
  guards retain edits, store/vault identity and acknowledged history. Specialized
  stop/join, host readiness and guarded restore preserve single-owner bbolt
  lifecycle; no live database copy or automatic source reseeding. Operator docs,
  examples, skill and isolated Linux/TLS checks distinguish local verification
  from registry/public-DNS/VM acceptance.
  Pre-commit package readiness failures recover the retained supervisor before
  aborting the source lease; a blocked close or recovery preserves its fence.

- Monitoring reads explicit container/upstream observers from the current VM
  control revision per collection, scoped to its named App or legacy spec.
  Retained app contracts and extension retirement markers exclude retired
  targets from stale observers; missing active targets still alert. Invalid
  discovery configuration preserves the last complete metrics file.

- Cloudflare token setup distinguishes Account and Zone permissions and resource
  scope for public domains, WAF, email, Workers and D1. Mail MX replacement needs
  DNS Edit. Worker plans check zone/account identity before provider mutations;
  upload/custom-domain failures report actionable rights without response bodies.
  Permission errors link to the maintained token guide rather than a removed
  README section. Optional account mail diagnostics name their own account right.

- Repository marketplaces for Claude Code and Codex distribute the same operating
  skill from `skills/`, independently versioned from the npm CLI. Installed/copy-only
  skills resolve the operator's CLI package rather than importing a sibling source
  checkout; source operations run from the consuming project. Focused references
  distinguish named app secrets from legacy whole-server setup.

- 2found product branding in `BRANDING.md`, linked from contributor and operating
  guidance. README/docs prefer `2srv`; the installed command shares the existing
  launcher with the retained `2server` alias. Package and state identities stay stable.
- Canonical CLI architecture guide in `docs/ARCHITECT-CLI.md`, covering command
  routing, module ownership, config/credentials and plan/apply lifecycle. Contributor,
  development and skill references use it; the old architecture URL remains a pointer.
- Independent repository contributor guidance in `AGENTS.md`, with enforced
  template boundaries and documented compatibility exceptions. Native summary,
  diagnostic, alert, backup permission and portable-state contributions replace
  monitoring/PostgreSQL behavior in core while retaining legacy identities.
- External extension runtimes now own their schemas and source hooks beside
  their templates. Email Routing and Workers share generic source dispatch and
  VM lifecycle guards; new runtimes require only an explicit adapter registration.
- `email-routing` App template for Cloudflare Free inbound forwarding: scoped
  API credentials (local or read from VM control state), destination verification,
  conflict checks for mail DNS and foreign rules, idempotent owned-rule updates
  and live readiness verification. Explicit opt-ins allow exact obsolete MX
  replacement and permission additions to existing exact-zone token policies.
  A separate account-pinned opt-in creates a minimum-rights policy for one new zone.
  No outbound SMTP or mailbox is provisioned.

- README organized around connect/bootstrap, validate/plan/deploy, command
  discovery and agent onboarding, with a task-based docs index. Operating docs
  remove duplicated contracts and dated evidence; speculative designs are
  summarized in the roadmap. Consuming-project implementation logs live outside
  the product repository.
- Task-only `preDeploy.secrets` overrides, allowing a migration login separate
  from the running app's database login.
- Correct PostgreSQL pgBackRest configuration mount in generated releases.
- Explicit workload metadata access, host firewall reconciliation and scoped GCP
  workload IAM declarations. Existing workloads using cloud identity must review
  `cloud-metadata: allow` before applying setup.
- Package installation smoke checks, documentation link checks, Docker and mocked
  Terraform verification before publishing; release artifacts retained in CI.
- `runtime.engine: worker` App definitions and the `url-shortener` template: a
  Cloudflare Worker with a D1 database and a custom hostname, deployed from the
  same `plan`/`deploy -f FILE --apply` workflow without a VM session. The VM
  extension engine skips worker apps, and retirement stays explicit in Cloudflare.
- Research plan for portable object storage and optional Soot operations. These
  integrations are not shipped capabilities.

Existing manifests remain compatibility inputs. New workflows use named App
files. Review [release checks](docs/release.md) and
[identity requirements](docs/operator-guide.md#applications) before upgrading.
