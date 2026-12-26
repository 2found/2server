# 2server

English · [Tiếng Việt](README.vi.md)

**Deploy and operate apps on infrastructure you own.** A 2found product.
Open source, [Apache-2.0](LICENSE).

```sh
2srv deploy -f api/2server/deploy.yaml --apply
```

One App file in your repository, one command to release it. 2server runs on your
machine or in CI and works over SSH; your VM runs Docker and Caddy.

[Quick start](#quick-start) · [Features](#what-you-get) ·
[Compare](#compared-with-other-tools) · [Limits](#limits) ·
[Docs](https://2found.dev/docs/2server/) ·
[Website](https://2found.dev/tools/2server/) ·
[GitHub](https://github.com/2found/2server)

## Why

You have a VM, or a few. You want releases that keep serving, databases with
backups, DNS and TLS handled, and a way to move to a new machine. You do not want
to run a cluster manager for that.

**For you** if one to a few VMs are enough and you work from a terminal, CI or an
AI agent.

**Not for you** if you need a scheduler or autoscaling, automatic failover, a web
dashboard, or separate permissions for many teams.

## What you get

| What you can do | How |
| --- | --- |
| Release an app from one file, with HTTPS through Cloudflare | [Quick start](docs/quick-start.md) |
| Switch traffic only when the new version is ready, and go back in one command | [Roll back](docs/quick-start.md#4-roll-back) |
| Move to a new server or operating system, with a preview and a way back | [Move a server](docs/move-master.md) |
| Show a maintenance page while you work, on a server whose Caddy 2server set up | [Maintenance](docs/maintenance.md) |
| See what is wrong on the server and how to fix it, without changing anything; a weekly summary on Discord if you want one | [Doctor](docs/doctor.md) |
| Add worker VMs for your Apps when one is not enough | [Worker nodes](docs/cluster.md) |
| Let workers reach your database over an encrypted link, with no public database port | [Reach a database](docs/cluster.md#reach-a-database-from-a-worker) |
| Script it or hand it to an agent: preview first, stable error codes, `--json` | [CLI contract](docs/cli-contract.md) |
| Back up Postgres to GCS, AWS S3 or S3-compatible storage, with restore drills | [Backups](docs/postgres.md#backup-configuration) |
| Add read-only Postgres copies on workers | [Readers](docs/postgres.md#readers) |
| Keep the VM light: no control plane or agent, only a small security service, fail2ban and timers | [What runs on your VM](docs/reliability.md#what-runs-on-your-vm) |

A release waits for the new version to answer before traffic moves. Secrets and
release history stay on your VM. Every remote change needs `--apply`.

## Quick start

From an empty VM to HTTPS. You need:

- A Debian 12/13 or Ubuntu 22.04/24.04 VM with Python 3, key-based SSH and
  passwordless sudo.
- A container image pushed to a registry the VM can pull from.
- A domain whose zone uses Cloudflare nameservers, and ports 80 and 443 of the
  VM open to Cloudflare.

The [full walkthrough](docs/quick-start.md) adds a second release, rollback and
backup, and covers apps without a domain.

### 1. Install

Needs **Bun >= 1.3** and **Node >= 20** on your machine, not on the VM.

```sh
npm install -g @2server/cli
2srv --version
```

`2server` is a compatibility alias of `2srv`. The CLI
[updates itself](docs/operator-guide.md#updating-the-cli) between commands; to
stop that, run `2srv upgrade --auto off`.

### 2. Set up the VM

Without a domain, skip the Cloudflare token and `--env-file` here, and the `curl`
in step 5.

Connect once with `ssh user@host` and check the host key; 2server never accepts
an unknown one. Then, in your app's repository:

```sh
2srv init server my-server -o server.local.json
# Edit server.local.json: ssh.host and ssh.user.
umask 077   # the token file is readable by you only
printf 'CLOUDFLARE_API_TOKEN=%s\n' "$TOKEN" > /private/server.env
2srv server bootstrap -f server.local.json --env-file /private/server.env --apply
```

Bootstrap installs Docker and Caddy, stores the server's state on the VM and
saves the SSH connection in `.2server/`, which Git ignores. Keep
`server.local.json` out of Git. [Create the Cloudflare token](docs/cloudflare-tokens.md).

For a VM that 2server already manages, run
`2srv connect --ssh user@host` instead. To create a VM with Terraform, see
[provisioning](docs/operator-guide.md#provisioning).

### 3. Describe the app

```sh
2srv init app api -o api/2server/deploy.yaml
```

Edit `spec.image`, `port`, `healthPath`, `memoryMb`, `cpus` and the `domains`
block (your zone and hostname). Without a domain, delete the `domains` block.
Commit the file. Secrets are references to
values stored on the VM; see [App configuration](docs/source-config.md#app-document).

### 4. Preview and release

```sh
2srv validate -f api/2server/deploy.yaml   # offline
2srv plan -f api/2server/deploy.yaml       # reads the VM, registry and DNS
2srv deploy -f api/2server/deploy.yaml --apply
```

`deploy` pins the image to its digest, starts it beside the running version,
waits for `healthPath`, switches traffic, then publishes DNS and checks public
HTTPS. A release that never becomes ready changes no traffic.

### 5. Check it

```sh
2srv app api get
2srv app api logs
curl -I https://api.example.com/
```

### 6. Go back if you need to

```sh
2srv app api rollback --apply
```

Rollback switches traffic to the previous release. It does not undo database
migrations. A failed release removes the version kept for rollback, so there is
nothing to go back to until the next one succeeds.

## Add services

A template is an app with a file of its own, released the same way:

```sh
2srv init app orders-db --template postgres -o platform/orders-db.yaml
2srv secret set --app orders-db --env-file /private/orders-db.env --apply
2srv deploy -f platform/orders-db.yaml --apply
2srv app orders-db help
```

| Template | What it is | Runs on |
| --- | --- | --- |
| `postgres` | PostgreSQL 18, backups, readers | your VM |
| `redis` | Redis with append-only persistence | your VM |
| `nats` | NATS and JetStream | your VM |
| `meilisearch` | [Search engine](docs/meilisearch.md) | your VM |
| `monitoring` | Prometheus, alerts, host security audit | your VM |
| `image-proxy` | Signed image resizing (imgproxy) | your VM |
| `cliproxy` | [AI gateway](docs/cliproxy.md) over provider accounts | your VM |
| `soot` | [Soot agent runtime](docs/soot.md), pinned release (preview) | your VM |
| `url-shortener` | Short links; `homeUrl` sets where `/` goes | Cloudflare Worker + D1 |
| `email-routing` | [Forward incoming email](docs/email-routing.md) | Cloudflare |

Each instance has its own secrets and data. Stateful services restart in place
when updated; they do not switch blue/green.

## Commands you will use

| Task | Command |
| --- | --- |
| List apps | `2srv app` |
| Read logs | `2srv app api logs` |
| Change a secret, then deploy the file again | `2srv secret set --app api --env-file /private/api.env --apply` |
| Back up configuration, secrets and certificates | `2srv server backup --output server.age --recipient-file recipients.txt` |
| Audit the host | `2srv server harden` |
| Remove old releases and revisions | `2srv server cleanup` |
| Preview a move to a new VM | `2srv server move --to new.server.json` |
| Add a worker | `2srv node add worker-1 --to worker-1.json --apply` |
| Help for any command | `2srv help deploy` |

For CI, adapt the [GitHub Actions example](examples/ci/release.yml): a push
to `main`, `stg` or `dev` releases to that branch's own server.

## For agents

The [2server skill](skills/2server/SKILL.md) installs in Claude Code or Codex
from this repository's marketplace; see [agent installation](docs/agent-plugins.md).

```text
Use $2server:2server to inspect api/2server/deploy.yaml and the current connection.
Validate and plan the release. Report the target, proposed changes and any
missing credentials. This task is a preview only.
```

## How it works

Your repository owns the desired configuration. The master VM owns secrets, locks
and applied state. Workers hold only what their Apps need to run, and a copy
of the master's registry logins.

```mermaid
flowchart LR
  Repo[App / Domain / Zone files] --> CLI[2srv]
  CLI <-->|SSH| VM[Master VM: apps, Caddy, data, secrets, history]
  CLI -->|SSH| W[Workers: app replicas]
  VM <-->|WireGuard| W
  CLI -->|API| CF[Cloudflare: DNS, edge apps, email]
```

No control plane or agent stays running. On each VM, one small security service
(`2server-metadata-events`), fail2ban for SSH and a few systemd timers do. They stay
after `node remove` or `server move finish`, until you delete the VM.

## Compared with other tools

Facts about other tools were read on their linked pages on 2026-12-25. If you do
not want to run a server at all, choose a managed platform (PaaS) instead: it runs
the machine for you.

| | 2server | Kamal | Coolify | Dokku | k3s |
| --- | --- | --- | --- | --- | --- |
| Always running on your server | Docker, Caddy, one security service, fail2ban, timers; start at 2 GB | Docker and [kamal-proxy](https://kamal-deploy.org/docs/installation/) | A [dashboard server](https://coolify.io/docs/get-started/installation), minimum 2 cores and 2 GB | Docker, nginx and Dokku; [1 GB of memory](https://dokku.com/docs/getting-started/installation/) or more | A [control plane](https://docs.k3s.io/installation/requirements), minimum 2 cores and 2 GB, plus agents |
| More than one server | Workers named in the App file; the master's Caddy shares traffic | Many servers [behind your load balancer](https://kamal-deploy.org/docs/installation/) | Each server [runs its own copy](https://coolify.io/docs/knowledge-base/server/multiple-servers); you add the load balancer | Through its [k3s scheduler](https://dokku.com/docs/deployment/schedulers/k3s/) | Yes, with a scheduler |
| Databases | Templates; restore drills for Postgres with the default engine | [Accessories](https://kamal-deploy.org/docs/configuration/accessories/), managed apart from releases | [Scheduled backups](https://coolify.io/docs/databases/backups) for PostgreSQL, MySQL, MariaDB, MongoDB, ClickHouse, SQLite | [Official plugins](https://dokku.com/docs/community/plugins/) | Charts or operators you add |
| Choose it when | One to a few VMs, run by an agent or a CLI | Many identical web servers, few databases | You want a web dashboard, or backups for more engines | You like its plugins and work on one server | You need scheduling, self-healing across nodes, or many teams |

## Limits

- One master is one point of failure: it runs Caddy, the databases and monitoring.
  When it is down, the site is down.
- No automatic failover, database promotion or autoscaling.
- Managed domains need Cloudflare.
- VMs must run Debian 12/13 or Ubuntu 22.04/24.04.
- App volumes and databases stay on the master; workers run stateless replicas
  and optional read-only Postgres copies.
- A server move shows a maintenance page while it copies the last changes. Three
  test moves between temporary GCP e2-medium VMs, with little data and no domain,
  took 41 to 53 seconds. The DNS switch comes on top, and more data takes longer; `server move --to FILE --copy-only --apply`
  copies while Apps run and prints the expected time for yours.
- Tested only in part: the DNS switch of a move against a simulated Cloudflare API,
  S3-compatible backup against versitygw, the CI example by hand and not on GitHub.
- Not tried yet: creating a VM on AWS and Postgres readers on cloud VMs.
- Root and Docker administrators can read every secret on a VM.

Plan capacity with [sizing](docs/reliability.md#sizing-the-vm): start at 2 GB,
and count each app twice for the time of a release. A control backup does not
contain volumes or database data; see [recovery](docs/control-state.md).

## Learn more

[Documentation](docs/README.md) · [Changelog](CHANGELOG.md) ·
[Security](SECURITY.md) · [Roadmap](docs/roadmap.md)

## Develop

```sh
bun install --frozen-lockfile
bun src/cli.ts help
bun run check
node scripts/check-docs.mjs
```

Read [AGENTS.md](AGENTS.md), [CLI architecture](docs/ARCHITECT-CLI.md),
[development](docs/development.md) and [branding](BRANDING.md) before a change.

Copyright 2026 2found. Licensed under [Apache-2.0](LICENSE). The licence does not
grant the 2server or 2found names and logos.
