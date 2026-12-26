# Roadmap

These are design directions, not supported commands or installed templates.
The [docs index](README.md) and CLI/template help describe shipped behavior.
Each addition must fit the existing named App workflow and extension boundaries.

## Portable object storage

A small backend-neutral library could provide logical object references over
GCS and S3-compatible storage, including R2. Integrate one real app and run the
same conformance suite across private provider buckets before generalizing it.

Keep app data access outside the CLI. Existing stored provider URLs need a bounded
compatibility reader with explicitly owned host/bucket mappings. Changing an
infrastructure setting cannot rewrite shipped app code. Migration needs retained
location metadata, resumable copying, checksums, ownership and deletion rules;
no claim of provider portability removes the cost of moving bytes.

## Edge lifecycle

The `url-shortener` Worker + D1 template and `email-routing` already ship.
Extend external runtimes through template-owned `Extension.source` adapters;
core must not branch on provider names. General Worker deployment history,
versioned rollback and portable object-storage bindings remain future work.
Acceptance needs exact account/name/environment ownership, readiness gates,
foreign-route rejection and recovery after partial provider failure.

## Optional Soot operations

A named Soot template could add observation and human handoff. It would consume
a reproducible versioned artifact and own its service lifecycle, private state,
secrets, backup and probes; agent behavior belongs in Soot packs.

Begin with observation and bounded reporting through an explicitly selected
monitoring receiver. Require durable case/outbox state, restart/dedup checks,
model-failure handling and recovery updates. Do not grant a daemon the Docker
socket or root control snapshot. Unattended repair needs operation identity,
resource fencing and reconciliation after SSH loss before authority is expanded.

Security triage is the first concrete use case. The monitoring App already
emits the [host security audit](reliability.md#host-security-audit) and routes
its alerts. A Soot on the same VM could take each alert group, explain it from
the read-only metrics, and hand the decision to a human: reboot, runtime
upgrade, unpublishing a port, or `server harden --apply`. The Soot itself
would execute none of these.

That design is blocked on two Soot-side pieces:

- **An Alertmanager adapter.** Soot accepts only its own event shape at
  `POST /v1/events`.
- **An event-only credential.** Today that endpoint takes the full operator
  token, and Alertmanager must not hold the token that manages the Soot.

Until both exist, Discord receivers remain the delivery path.

## Provider-neutral hosts

Any Debian or Ubuntu VM reachable by SSH can run 2server Apps today. Host
hardening, the security audit and the metadata firewall assume no provider.
Provider behavior sits behind `ssh.kind: gcp`, the AWS `vm:` block and the `gcp`/`aws`
secret providers. Postgres backs up to
[S3-compatible storage](postgres.md#s3-compatible-storage) from any of them.
Three gaps still favor GCP or AWS:

- **Managed backup storage** (`backupStorage`) creates GCS buckets only.
- **VM identity follows the SSH transport.** Lifecycle, disks, origin IP and
  backup storage recognise a GCP VM only through `ssh.kind: gcp`. A
  `vm: {kind: gcp}` block beside `vm: {kind: aws}` would let a GCP VM reached by
  plain SSH keep them, with `ssh.kind: gcp` as the fallback.
- **Credential agents on the VM itself.** The metadata firewall filters traffic
  that leaves the VM. An AWS ECS or EKS agent installed on the VM, which answers
  169.254.170.2 or 169.254.170.23 locally, is not covered.

Acceptance needs a fresh-VM bootstrap, backup and restore drill on at least one
non-GCP, non-AWS host.

## Egress policy per App, to replace `isolated`

`isolated: true` closes everything that is not in `bindings`. Two problems showed
when it was used on running sites:

- An App that calls another container by a name in its image, such as a proxy line
  in a Caddyfile, breaks after a deploy that looks healthy: readiness and the home
  page answer, only the pages behind that call fail. Nothing warns before.
- A binding also gives the App the credentials of the service, so an App that keeps
  its own `DATABASE_URL` in a secret has no way to reach its database.

The replacement says what an App may connect to:

```yaml
spec:
  egress:
    - {service: db}               # the port of the service by default
    - {app: api, port: 8080}
```

- Without `egress` everything is open. With it, new connections from the App to
  other containers pass only when listed; `[]` allows none. Incoming connections,
  answers and the internet are not affected. `bindings` keep opening their own
  service.
- `plan` lists the containers the App calls today, from its environment, the files
  of its image and the connections seen on the server, and names each one the
  policy would close. A mode that only reports comes before one that blocks.
- `isolated` stays valid until Apps that use it have a way to move.

Docker separates containers by network, not by port, so this needs firewall rules:

- **Use an nftables table of our own, family `bridge`**, that drops new connections.
  In a trial on Docker 29.10.2 (TCP over IPv4, not yet on a real server) it held with
  Docker on iptables and on nftables, and with `bridge-nf-call-iptables` on or off.
  A rule in `DOCKER-USER` or in an `inet` table needs that setting on.
- **Do not switch Docker to its nftables backend.** Docker calls it experimental.
- **Move the existing `DOCKER-USER` rules** (cloud metadata, isolation) to such a
  table too. Docker's nftables backend does not call that chain, so after a reboot
  they would stop working without an error. Until then `doctor` should warn when a
  server runs that backend.

## Release gates

Prioritize current users: artifact installation, fresh-VM bootstrap, repeated
release, failure preservation and isolated recovery. New capabilities need
adverse-case tests and provider-specific staging evidence. Multi-cloud scheduling,
a general plugin loader and autonomous database repair remain outside the
current scope. Operator evidence and deployment-specific decisions belong in
the consuming repository.

## Done

- **Authenticated origin pulls**, opt-in per Domain
  ([how it works](operator-guide.md#authenticated-origin-pulls)). Tried once against
  the real Cloudflare on a temporary hostname: enable, a direct request without the
  certificate, and disable. Renewal has run only against a fake Cloudflare.
