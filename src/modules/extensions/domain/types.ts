import { z } from "zod";
import type { Config } from "../../config/application/config";
import type { Domain } from "../../domains/domain/schema";
import type { Retention } from "../../control/infrastructure/retention";
import type { MoveBlocker,MoveUnit } from "./move";
import type { ExtensionOutput } from "./outputs";

// Extension authoring standard — see docs/extensions.md.
//
// One extension = one YAML under src/modules/extensions/infrastructure/templates/*/extension.yaml, optionally using
// a native hook. The discovered registry drives engines (stateful.ts,
// deploy-extensions.ts), CLI dispatch (resources.ts), source documents
// (documents.ts, templates.ts, file-command.ts) and config validation
// (config.ts) all derive their behavior from these fields.

// Credentials a domain-facing extension contributes to the edge release,
// keyed by the domain name they protect (Caddy basic_auth).
export type Credentials = {
  username: string;
  password: string;
  passwordHash: string;
};
export type AuthMap = Record<string, Credentials>;

// What a master move does differently for a stateful extension. Without any of
// these the extension's files are copied while it is stopped and its saved
// bundle is started again (application/move.ts). Declaring `move`, even empty,
// is the template author's statement that this is enough.
export interface StatefulMove {
  start?: 'before-open';                                   // default after-open
  timers?(c: Config): string[];
  paths?(c: Config): string[];                             // beyond extensionRoot, dataPath, backupRoot
  settle?(c: Config): string;
  beforeStart?(c: Config): string;                         // new VM, after the copy, before compose up
  extraArgs?(c: Config): string[];                         // appended to the engine command until its next deploy
  open?(c: Config): string;
  facts?(c: Config): string;
  blockers?(from: Config, to: Config): MoveBlocker[];
  // A check that only the new VM can answer: `script` runs there before the move
  // stops anything, and a failure reports the blocker. While `ready` fails, what
  // it needs has not been copied yet and it waits.
  probe?(c: Config): (MoveBlocker & {ready: string; script: string}) | undefined;
}

// A container of this App on a worker that depends on the one on the master
// (Postgres readers), published on that node's cluster address at the App's
// exposed port. The engine uploads `files` to `<root>/releases/ID` there, runs
// `install` in that directory, points `<root>/current` at it and drops older
// releases. Scripts run as root on the node, after its identity is checked and
// under the App's lock there, and must be safe to run twice.
export interface Satellite {
  node: string;
  project: string;                                         // compose project and container name
  root: string;                                            // instance directory on the worker
  files(): Promise<Record<string, string>>;                // may read secrets; asked only when applying
  prepare?(): string;                                      // for the master, right before `install` replaces the data
  install: string;                                         // `$fresh` is 1 to replace its data; prints one line for the operator
  remove: string;                                          // also deletes the data it kept there
  status: string;                                          // read-only; prints one JSON object
  keep?(): Promise<string | undefined>;                    // why a deploy must not touch the one that runs now
}

// Hooks for extensions whose lifecycle is the shared stateful engine
// (src/modules/extensions/application/stateful.ts): postgres, redis, nats. All shell strings run under
// `set -Eeuo pipefail` on the VM while holding the per-extension lock.
export interface StatefulHooks {
  // Build this extension's release files and its compose service fragment.
  // `files` starts with extension.json; the engine appends compose.json.
  // `service` is pre-filled with the shared safety baseline (image, container
  // name, restart, mem/cpu limits, pids_limit, no-new-privileges, ownership
  // labels, edge network, bounded logging, no published ports). Mutate both.
  files(c: Config, files: Record<string, string>, service: Record<string, unknown>): void | Promise<void>;
  // Extra containers of the same compose project, keyed by container name
  // (e.g. cliproxy's quota alert). `base` is a fresh copy of the safety
  // baseline above; each sidecar starts from it so it carries the ownership
  // labels and network. A sidecar the next release drops is removed as an
  // orphan of the project. Default: none.
  sidecars?(c: Config, base: Record<string, unknown>): Record<string, Record<string, unknown>>;
  // Extra preflight shell appended after ownership/data-path checks. Used for
  // disk mounts, credentials and data-layout invariants. Default: "".
  preflight?(c: Config): string;
  // Host preparation before the release activates (idempotent, runs inside
  // the deploy script). Example: redis vm.overcommit sysctl. Default: "".
  prepareHost?(c: Config): string;
  // Per-release file adjustments run inside the release dir. `release` is the
  // absolute bundle path. Example: making pgbackrest.conf world-readable.
  // Default: "".
  prepareRelease?(c: Config, release: string): string;
  // Operator-side step between preflight and upload. Example: provisioning
  // backup storage. Default: none.
  beforeUpload?(c: Config): Promise<void>;
  // Post-start verification shell run while the release is still unattached;
  // a failure restores the previous bundle. Default: "".
  verify?(c: Config): string;
  // Install shell appended after the release pointer flips (systemd units,
  // metric files). Failures do not roll back the release. Default: "".
  postInstall?(c: Config): string;
  // Extra remote SSH invocations after the deploy script returns (they must
  // not take the extension's deployment lock). Default: none.
  afterDeploy?(c: Config): Promise<void>;
  // Extra shell at the start of removal, before `compose down`. Default: "".
  teardown?(c: Config): string;
  // Containers of this App on workers, rolled out after the main one. `nodes`
  // asks for those nodes instead of the configured ones, to remove what an
  // earlier release had. Must not read secrets: validation calls it. Default: none.
  satellites?(c: Config, nodes?: string[]): Satellite[];
  // The declared output that connects to a satellite instead of the main
  // container, and what to do when an App binds to it on a node that has none.
  satelliteOutput?: {name: string; hint(node: string): string};
  // Read-only lines for `plan`, given the spec that is deployed now; throws
  // what a deploy would refuse. Default: none.
  plan?(c: Config, before?: unknown): Promise<string[]>;
  move?: StatefulMove;
}

export interface Extension {
  // Key of config.extensions — camelCase: "postgres", "imageProxy".
  name: string;
  container?: string;
  containers?(c:Config):string[];
  // Those of `containers` that this configuration does not run.
  unusedContainers?(c:Config):string[];
  context?(c:Config):Config;
  commands?: Record<string, {description:string; usage?:string; readOnly?:boolean}>;
  outputs?: Record<string, ExtensionOutput>;
  // Runtime identity is metadata; dispatch uses capabilities, never engine names.
  runtimeEngine?: string;
  // External workloads are operated from source files and have no VM lifecycle.
  source?: ExternalRuntime["source"];
  // Native VM workloads may require reviewed source outside the serialized spec.
  sourceDeployment?: NativeSourceDeployment;
  // Independently deployed slices of one running instance (kind: SootSource).
  sourceSlice?: NativeSliceDeployment;
  // Template-owned contributions consumed through shared orchestration.
  summary?(c: Config, state: string): string[];
  diagnostics?(c: Config): string;
  backupStoragePermissions?(c: Config): {objectAdmin: boolean};
  // Static alert groups apply to metrics from all instances of this template.
  alertRules?: string;
  // Python checks `2srv doctor` and the digest run for this template's instances
  // (the contract is in server/infrastructure/doctor-probe.ts). Static, like alertRules.
  doctorCheck?: string;
  // Old releases `server cleanup` may remove, for a template that does not keep them
  // the way the stateful engine does. A deploy removes the same ones.
  cleanup?(c: Config): Retention[];
  // Exact portable paths, including disabled/retired instances' retained state.
  controlState?: {roots: readonly string[]; schema: z.ZodType<string>};
  // Name used in `2srv init extension <name>` and Extension source
  // documents — kebab-case DNS-style, matching ^[a-z][a-z0-9-]{0,47}$.
  // Omit when it equals `name`.
  cliName?: string;
  // Zod schema for the manifest value at config.extensions[name]. Parsed
  // output must be falsy when disabled or carry the full desired state.
  schema: z.ZodType;
  // Bare spec used by `init extension` to generate an Extension document.
  // Reference every required secret via its *Env field; init wraps them as
  // provider:vm references automatically.
  template?: Record<string, unknown>;
  // Where the enabled spec lives. Default: config.extensions[name]; generic
  // services resolve their entry from config.extensions.services[name].
  spec?(c: Config): unknown;
  // Deploy the configured extension onto the VM. Stateful extensions leave
  // this unset; the engine (src/modules/extensions/application/stateful.ts) owns their lifecycle.
  deploy?(c: Config): Promise<void>;
  // Stop the extension on the VM before its manifest entry is removed.
  // Must not delete user data volumes. Stateful extensions leave this unset.
  remove?(c: Config): Promise<void>;
  // Opt-in `delete --purge` for a non-stateful lifecycle: retire, then remove
  // every host artifact this instance owns, returning a safe summary.
  // Stateful extensions get purge from the shared engine instead.
  purge?(c: Config): Promise<Record<string, unknown>>;
  // Container whose stdout `logs extension NAME` tails. Default:
  // `two-<server>-<name>`.
  logTarget?(c: Config): string;
  // Domains this extension publishes when enabled (e.g. monitoring's
  // authenticated Prometheus route). Appended to config.domains by
  // withExtensionDomains and reconciled by the extension deploy workflow.
  domains?(c: Config): Domain[];
  // Edge credentials for published domains, keyed by domain name.
  auth?(c: Config, state: string, create?:boolean): Promise<AuthMap>;
  // Cross-field validation beyond `schema`; runs inside configSchema's
  // superRefine with access to the whole parsed config. Keep unconditional
  // checks unconditional — e.g. webhook name uniqueness must hold even while
  // monitoring is disabled.
  validate?(c: Config, ctx: z.RefinementCtx): void;
  // Stateful extensions declare their engine hooks here.
  stateful?: StatefulHooks;
  // What a master move carries for a workload the stateful engine does not run.
  // Every VM workload needs this or `stateful.move`; external runtimes are
  // answered by `source`.
  move?(from: Config, to: Config): {unit?: MoveUnit; blockers: MoveBlocker[]; note?: string};
  // Host data paths that must be distinct and non-overlapping across
  // extensions (checked by config.ts). Stateful extensions return dataPath.
  dataPaths?(c: Config): string[];
  // Fields that may never change once the extension exists in the manifest
  // (guards implicit data migration through source-file apply).
  immutable?: string[];
  // Extension source documents may carry a `webhooks:` receiver list only
  // for the extension that owns alerting (monitoring).
  acceptsWebhooks?: boolean;
}

// Native modules contain behavior only; declarations are owned by YAML.
export type ExtensionHooks = Pick<Extension, "stateful" | "deploy" | "remove" | "purge" | "validate" | "domains" | "auth" | "summary" | "diagnostics" | "backupStoragePermissions" | "alertRules" | "doctorCheck" | "cleanup" | "controlState" | "sourceDeployment" | "sourceSlice" | "move" | "unusedContainers"> & {
  refineSpec?(value: unknown, ctx: z.RefinementCtx): void;
};

export interface NativeSourceInput {
  path: string;
  document: {spec: Record<string, unknown>; metadata: {name: string}; template?: string; secrets: Record<string, {provider: 'vm'; key: string}>; domains: Domain[]};
}
// What applying a plan decides on the operator's behalf. 'none' and 'safe'
// replace nothing on the instance, so a one-step `deploy --apply` approves them;
// 'replace' discards state edited on the instance and needs --replace-edits or
// an interactive confirmation. approve() returns the artifact with that decision.
export interface PlanDecision {
  kind: 'none' | 'safe' | 'replace';
  message: string;
  approve(artifact: unknown): unknown;
}
export interface NativeSourceDeployment {
  validate(input: NativeSourceInput): Promise<void>;
  plan(input: NativeSourceInput & {config: Config}): Promise<{artifact: unknown; summary: unknown; decision?: PlanDecision}>;
  apply(input: NativeSourceInput & {config: Config; artifact: unknown}): Promise<{
    status: 'initialized' | 'applied' | 'pending' | 'rejected';
    spec: Record<string, unknown>;
    summary: unknown;
  }>;
  // Verify extension-specific public API after shared domain/TLS reconciliation.
  verify?(input: NativeSourceInput & {config: Config}): Promise<void>;
}

// A slice document (kind: SootSource) deploys one repository's part of an
// installed instance. It never changes the instance's control spec.
export interface NativeSliceInput {
  path: string;
  document: {metadata: {name: string}; spec: {runtime: string; bundle: string; source?: string}};
}
export interface NativeSliceDeployment {
  validate(input: NativeSliceInput): Promise<void>;
  plan(input: NativeSliceInput & {config: Config}): Promise<{artifact: unknown; summary: unknown; decision: PlanDecision}>;
  apply(input: NativeSliceInput & {config: Config; artifact: unknown}): Promise<{status: 'applied' | 'pending' | 'rejected'; summary: unknown}>;
}

// Explicit contract for shipped runtimes outside the VM. Only registry-owned
// adapters can be selected by YAML; documents never name an executable module.
export interface ExternalRuntime {
  schema: z.ZodType;
  source: {
    operations: readonly string[];
    connection: 'optional' | 'none';
    initHint: string;
    planMessage: string;
    validateDocument?(document: {
      domains: readonly unknown[];
      requires: readonly unknown[];
      secrets: Record<string, unknown>;
      webhooks: readonly unknown[];
    }): void;
    // What the operator should change in this spec before the next deploy;
    // offline, so `validate`, `plan` and `doctor -f` can all print it.
    advisories?(spec: Record<string, unknown>): string[];
    run(input: {
      operation: string;
      spec: Record<string, unknown>;
      instance: string;
      template: string;
      apply: boolean;
      config?: Config;
    }): Promise<unknown>;
  };
}
