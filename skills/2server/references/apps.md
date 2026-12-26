# Apps, release scripts and CI

## Connected deployment

Use `deploy -f app/2server/deploy.yaml` with optional `--image` override.
Read [source configuration](source-config.md) first. The remainder documents
legacy/bootstrap and adoption operations, not the default source workflow.

Applied image App files download their image before acquiring an app reservation,
then re-read VM state and secrets before rollout. Runtime digest checks, migration,
readiness and observation remain protected; the old generation drains and stops in a
detached VM process that keeps only that app's VM `flock`, so the reservation is
released at route commit. A same-app rollout waits for it (up to
120s + drain + stop). `[2srv lock]` stderr events report `waitMs`,
`heldMs` and the blocking reservation ID; inspect with `2srv server lock`. A lock
conflict is distinct from SSH/ownership failure; `TWO_SERVER_LOCK_WAIT=SECONDS` lets a
scoped mutation wait for a brief one. Different apps do not wait for each other: an
App file whose domains are unchanged only verifies its routes and never takes the
`domains` reservation (the output names the reason when it does). Never break a lock
just because it is old. See `docs/locking.md` for timing boundaries.

## Add an app

Use `init app NAME -o app/2server/deploy.yaml`, then edit the image, readiness,
port, resources and domain. Put values in `secret set --app NAME --env-file
PRIVATE_FILE --apply`, references in spec.secrets. Run `plan -f FILE`, then
`deploy -f FILE --apply`; the latter waits for readiness before domain setup.
Read the service's Dockerfile and build/migration contract first. Point
`healthPath` at a cheap readiness route, never a rendered `/`; act on any
`Advisory:` line the CLI prints about probe cost before deploying. Budget capacity
for both blue/green generations. Workers require healthCheck or image HEALTHCHECK
and queue semantics safe for stop/start and the selected concurrency.

The build/push/deploy helper takes a source file:

```bash
<product-root>/scripts/release.sh app/2server/deploy.yaml registry.example/app:release ./app ./app/Dockerfile
```

It builds/pushes and passes Buildx's digest to `deploy -f FILE --image ... --apply`.
Applied state is saved on the VM; source is never rewritten. Registry login must
work on the builder and for root on the VM. Do not run it for a build-only request.
Preserve app build arguments in a thin app-owned wrapper. For VM-side migrations,
use `spec.preDeploy` as described in [source configuration](source-config.md#pre-deploy-tasks).
Never put build secrets in image layers or tracked env files.

Leave `spec.isolated` off unless the user asks for it. With `isolated: true` only
the web server and the services in `spec.bindings` share the App's network. First
search its env, secrets, source and the config files in its image (a proxy line in
a Caddyfile) for container names: nothing warns, and only the pages behind such a
call fail. Bind every service it uses (a host name in env or a secret does not
join), check nothing calls it by container name, and open those pages after. On an older server run `server harden --apply`
once first and deploy the monitoring App again. Image Apps on the master only.
Read `docs/source-config.md#network-isolation`.

Legacy whole-server `deploy server.local.json --apply` deploys every app; use
`deploy app NAME --image DIGEST --apply` for a selected connected app. `scale app
NAME --replicas N` persists 0..32 instances; zero serves 503. `get pod` shows
managed Docker instances, not a resident scheduler. Stateful extensions use
separate restore/update lifecycles.

After deploying check readiness, the public app path and an appropriate failure
case (such as unauthenticated access rejection). `rollback ... --apply` switches
the app to its stored previous color; `rollback app NAME -f server.local.json
--apply` also restores the manifest to that saved replica/image contract. It cannot roll back DB schema or Cloudflare DNS.

## Add or remove CI

Start with `examples/ci/release.yml`; it is an example, not an installed workflow.
Replace the manifest path, environment, registry/auth and app secret references.
Use an explicit environment/server concurrency group with cancel-in-progress
false. Configure SSH from the same manifest: verified known_hosts and private
key for direct SSH, authenticated gcloud/IAP for GCP. Inspect existing CI auth
before selecting an identity method; avoid adding long-lived cloud keys when
workload identity is already available.

Connected CI fetches certificates and monitoring credentials from the VM and
saves updates there; it needs only SSH access (plus GCP auth for IAP). Legacy
local-manifest CI must retain private operator state. Do not upload state as
a public artifact. If monitoring uses `passwordEnv`, provide it to domain
renewal and verification steps too. First-time provisioning/extensions are
separate operations. The sample CI runs on a push to its branches; schedule
`domains --apply` weekly separately once the dependencies are up.
Scheduled domain renewal must not deploy apps unless requested.

Remove only the app's workflow/job, triggers, wrapper and exclusively used CI
secret references. Keep shared certificate renewal, registry credentials and
other apps' workflows. Creating files does not activate hosted CI or create
remote secrets; report what remains to configure without exposing secret values.

## Remove an app

Stop the app's CI and retire or reassign its routes first. Then use:

```bash
2srv delete app NAME -f server.local.json --apply
```

The CLI checks declared and published routes, takes the app/edge locks, validates
Caddy and removes owned generations. It retains release metadata and env files.
Remove only the app's exclusive CI job/wrapper and unused secret references.

Check remaining app routes, absence of the removed containers/import and that
CI will not recreate it. Never use broad Docker prune or delete databases,
volumes, registry images or shared secrets as an implicit part of app removal.

## Availability checks

Read `docs/reliability.md` for availability work. Set two or more service
replicas only after budgeting both blue/green generations and extensions. The
first replica starts alone, the others three at a time; database migrations belong
in `preDeploy`, not in the start command. Current
app deploys render continuous Caddy health checks; rollback uses the saved health
path. Use a cheap 2xx readiness endpoint, without redirects. `stopTimeoutSeconds`
(default 60) and `drainSeconds` (70) are configurable. Images must handle SIGTERM;
workers need durable redelivery and safe concurrency. Docker restarts exited
processes, not unhealthy ones, and does not recreate deleted containers. Do not
claim host-level HA or automatically restart apps on dependency readiness failure.


## Adopt Compose without resetting app state

Use `adopt app NAME --spec compose-app.json --apply` for a healthy existing
blue/green pair. Read `docs/operator-guide.md#adopt-an-existing-compose-app` and `src/modules/apps/infrastructure/compose.ts` first.
Never substitute a stateless native spec for an app with per-colour volumes or
consumer names. Adoption freezes resolved environment/commands/volume names into
VM-owned private state and leaves the routed container running. `sourceFiles`
are read only during adoption and stripped from the saved manifest.

Retire the old deployment path or hand its rollout phase to `2srv deploy app`;
never let two independent scripts keep switching the same upstream. Keep app DB
migrations before rollout, mark `compose.migrationRequired`, and pass
`--migrations-applied` only after they actually succeed. Same-image reload needs no
schema work. Probe the live app and verify volumes/durables/env are preserved.
Fixed Compose pairs reject scaling; pre-adoption parked containers are not an
automatic certified rollback. Deletion of legacy Caddy routes remains explicit.

For migration hooks, use the maintained [pre-deploy reference](source-config.md#pre-deploy-tasks).
