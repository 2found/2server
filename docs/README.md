# Documentation

Start with the [quick start](quick-start.md): from an empty VM to a released app
and a backup of the server's configuration. The [documentation website](https://2found.dev/docs/2server/) publishes a
snapshot of this directory, which stays the source of truth.

Paths and source commands assume a standalone 2server checkout. App manifests and
operational evidence belong to the repository using 2server.

## Operate

| Job | Read |
| --- | --- |
| **Start** | |
| First release, second release, rollback, backup | [Quick start](quick-start.md) |
| Provision a VM, host hardening, adopt an existing Compose app | [Operator guide](operator-guide.md) |
| Create a Cloudflare token with the right permissions | [Cloudflare tokens](cloudflare-tokens.md) |
| Update the CLI, turn automatic updates off | [Updating the CLI](operator-guide.md#updating-the-cli) |
| **Release** | |
| App, Domain and Zone fields, secrets, bindings, migrations, private registries | [Source configuration](source-config.md) |
| Exit codes, `--json`, error codes, releases from CI | [CLI contract](cli-contract.md) |
| Concurrent releases and interrupted work | [Locking](locking.md) |
| A key for an agent or CI that only reads | [Read-only access](read-only-access.md) |
| Show a maintenance page | [Maintenance](maintenance.md) |
| **Check** | |
| What is wrong on a server, how to fix it, update Docker safely, the weekly message | [Doctor](doctor.md) |
| **Move** | |
| Move to a new VM or OS, resume, roll back, finish | [Move a server](move-master.md) |
| **Grow** | |
| Add, check, replace or remove worker VMs | [Worker nodes](cluster.md) |
| What survives a failure, sizing, monitoring, Redis and NATS durability | [Availability](reliability.md) |
| **Back up** | |
| PostgreSQL backup, restore drills, S3-compatible storage, readers | [PostgreSQL](postgres.md) |
| Back up and restore configuration and secrets, connect from another machine | [Control state](control-state.md) |
| **Services** | |
| Forward incoming email | [Email routing](email-routing.md) |
| AI gateway over provider accounts | [CLIProxyAPI](cliproxy.md) |
| Search engine | [Meilisearch](meilisearch.md) |
| Pinned Soot runtime, source review, guarded restore | [Soot](soot.md) |
| **Automate with an agent** | |
| Install the skill in Claude Code or Codex | [Agent plugins](agent-plugins.md) |
| Let an agent pick the right reference | [Skill](../skills/2server/SKILL.md) |

CLI `help` lists the core commands and `app NAME help` those of an installed
template. `help legacy` covers the older manifest commands.

## Build and release

| Job | Read |
| --- | --- |
| Contributor constraints and naming | [AGENTS.md](../AGENTS.md), [BRANDING.md](../BRANDING.md) |
| CLI routing, layers, state and lifecycle | [CLI architecture](ARCHITECT-CLI.md) |
| Add a recipe, native hook, external runtime or template command | [Extension authoring](extensions.md) |
| Shared contributions and compatibility contracts | [Extension boundaries](extension-boundaries.md) |
| Local tests, Docker, Terraform and live checks | [Development](development.md) |
| Package verification and publishing | [Release](release.md) |
| Shipped changes and design directions | [Changelog](../CHANGELOG.md), [Roadmap](roadmap.md) |

The source schema, CLI help and template definitions describe supported behavior.
Roadmap proposals are not commands or installed capabilities.
