# Development and verification

Use Bun >= 1.3 and Node >= 20. Install with `bun install --frozen-lockfile`;
run the source CLI with `bun src/cli.ts`. See [CLI architecture](ARCHITECT-CLI.md)
for module ownership and [release](release.md) for artifact verification.

## Checks

```bash
bun run check
DOCKER_TESTS=1 HOST_TESTS=0 bun run check # Caddy routing/recovery and Prometheus startup/security
DOCKER_TESTS=1 bun test tests/move-runtime.test.ts # one suite on systemd hosts at a time
TERRAFORM_TESTS=1 bun test tests/provision.test.ts # local built-in Terraform provider
terraform -chdir=terraform/gcp init -backend=false
terraform -chdir=terraform/gcp validate
terraform -chdir=terraform/aws init -backend=false
terraform -chdir=terraform/aws validate
terraform fmt -check -recursive terraform
```

Docker runtime tests need Docker, Compose, `jq` and `flock`; macOS also needs GNU `gmv`.
Cloudflare interactions use HTTP mocks; no live DNS, billing, SSH, cloud VM or
OAuth change is performed by these tests. Before a production rollout, verify
the workload's declared readiness, public HTTPS/authentication where applicable,
data persistence and relevant backup/restore or provider behavior.
Fresh-VM bootstrap, live provider permissions and DNS propagation require a staging rollout.


For Terraform mock-provider tests, use Terraform >= 1.7 (1.9.8 verified):

```bash
TERRAFORM_BIN=terraform scripts/test-terraform.sh
```

The temporary roots use mocked providers and create no cloud resources. Docker
checks use isolated local resources; PostgreSQL tests exercise real recovery with
local substitutes for cloud object transfers. Live IAM and disk resizing need a
staging check. Do not point test fixtures at a production manifest.

The repository's [AGENTS.md](../AGENTS.md) is self-contained contributor guidance.
Architecture tests prohibit importing template implementations outside explicit
composition and importing sibling template behavior. Contribution tests cover
bound instances, shared alerts/diagnostics, backup IAM intent and portable state
allowlists, including legacy paths and traversal/symlink rejection. See the
[extension compatibility boundaries](extension-boundaries.md).

## Live test on temporary VMs

Local Docker cannot prove the cluster link through a provider firewall, SSH
through IAP, provider images and kernels, real reboots or real downtime.
`scripts/live/run.ts` (not in the npm package) checks those on GCP VMs it creates
and deletes. It costs money and needs a `gcloud` login with rights to create VMs,
networks and service accounts.

```bash
bun test ./scripts/live   # the script against a fake gcloud; free
bun scripts/live/run.ts --project ID --region us-central1 --cap-usd 10 --hours 4 --scenario smoke
```

| Parameter | Meaning |
| --- | --- |
| `--project` | No default. Names in `LIVE_TEST_DENY_PROJECTS` are refused |
| `--region` | Only a region the script has a price for: `us-central1` |
| `--cap-usd` | No default. Earlier runs on this machine plus the worst case of this one must stay under it |
| `--hours` | Lifetime of each VM; GCP deletes it then, also if the script died |
| `--scenario` | `smoke`: 2 VMs, SSH and the link. `move`: 4 VMs, Debian 12→13 and Ubuntu 22.04→24.04. `cluster`: 4 VMs, two workers, a reboot, a dead worker, a master move. `isolated`: 4 VMs, one per system: what an isolated App reaches, a reboot, an upgrade from an older setup. `access`: 2 VMs, a read-only key through IAP, across a move and a rollback. `all` (default): `move`, `cluster`, `isolated`, then `access` |
| `--shared-project ID` | Repeat the `--project` id. Needed when the project has VMs that are not live-test VMs. The run region must hold none of them. Other VMs, disks, networks and firewall rules are compared before and after: a change made by this account fails the run, others are only reported |
| `--sweep` | With `--project` only: print the commands that remove what broken runs left. It deletes nothing |

The script refuses to start when the Compute, IAP or IAM API is off, quota is
short, or a VM image or the machine type does not exist; it changes none of them. It creates only names starting `two-live-<run>` (with
the label `purpose=2server-live-test` on VMs and disks), in its own network whose
only inbound rule is SSH from IAP, with a service account without roles. It uses
its own SSH key, kept in the VM's metadata, so no project key or OS Login profile
changes. It deletes only the names it recorded before creating them, on success,
failure or Ctrl-C.

Ledger, logs and `evidence.json` are in `~/.local/state/2server-live/`. The
evidence lists what was proven, downtimes, what stays unproven (DNS and public
HTTPS, among others) and whether anything was left. A run that leaves a resource
fails; run `--sweep` for the commands, check each, then run them.

## Soot isolated checks

Run `bun test tests/soot-template.test.ts tests/soot-deployment.test.ts` for offline
C1/receipt, isolation and source-plan races. After obtaining the exact local
afb1e0d image, run `DOCKER_TESTS=1 SOOT_RUNTIME_IMAGE=VERIFIED_LOCAL_IMAGE bun test
tests/soot-runtime.test.ts`. The fixture verifies the mounted producer receipt,
C3 source transactions, edit conflicts, restart/guarded restore, retained owner-API
history and HTTPS with a local trusted certificate. It uses disposable loopback
containers and never publishes a registry image or copies live databases.
[Soot's verification boundaries](soot.md#verification-boundaries) distinguish
these checks from public DNS, registry availability and a staging VM rollout.
