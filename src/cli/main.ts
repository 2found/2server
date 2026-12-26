import { chmod,mkdir,rm } from "node:fs/promises";
import { join } from "node:path";
import { deployApp,rollbackApp } from "../modules/apps/application/deploy";
import { appCommand,appHelp } from '../modules/apps/cli/command';
import { readConfig } from "../modules/config/infrastructure/file";
import { cloudflareClient,inspectDomains,reconcileDomains } from "../modules/domains/application/reconcile";
import { requireCloudflareToken } from "../modules/domains/infrastructure/cloudflare";
import { preflightEdge } from "../modules/domains/infrastructure/edge";
import { resolveOrigin } from "../modules/domains/infrastructure/origin";
import { verifyPublic } from "../modules/domains/infrastructure/verify";
import { maintenanceCommand } from "../modules/domains/cli/maintenance";
import { doctorCommand } from "../modules/server/cli/doctor";
import { accessCommand } from "../modules/access/cli/manage";
import { readOnlyCommand } from "../modules/access/cli/read-only";
import { deployExtensions,extensionAuth } from "../modules/extensions/application/deploy";
import { withExtensionDomains } from "../modules/extensions/application/registry";
import { extensionSummaries } from "../modules/extensions/application/contributions";
import { setup } from "../modules/server/application/setup";
import { fileCommand,fileHelp } from "../modules/source/cli/command";
import { schemaCommand } from "../modules/source/cli/schema";
import { annotate,emit,progress,report,setServer } from "../shared/cli/output";
import { operatorState } from "../shared/infrastructure/operator-state";
import { remote } from "../shared/infrastructure/process";

import { provision } from "../modules/server/infrastructure/provision";
import { resourceCommand,resourceHelp } from "./resources";

import { connectedCommand,mutatesControl } from "../modules/control/application/session";
import { moveCommand } from "../modules/move/cli/command";
import { nodeCommand } from "../modules/cluster/cli/command";
import { cleanupCommand } from "../modules/control/cli/cleanup";
import { controlCommand,controlHelp } from "../modules/control/cli/command";
import { historyCommand } from "../modules/control/cli/history";
import { coded,usageError } from '../shared/domain/codes';

import { commandLabel,listed,unconnected } from "./commands";
import { upgradeCommand } from "./upgrade";

export { commandLabel };

export async function main(args: string[]) {
  const [command, file, ...flags] = args;
  if (!command || command === "help" || command === "--help") {
    if(file!=='legacy') annotate({commands: listed()});
    if(file==='legacy') console.log(fileHelp+'\n'+controlHelp+'\n'+resourceHelp);
    else console.log(`2server — infrastructure and deployment by 2found
Use 2srv (2server is a compatibility alias).
  init server NAME -o server.local.json
  init app NAME [--template TEMPLATE] -o FILE
  validate -f FILE | plan -f FILE | deploy -f FILE [--apply]
  schema [KIND | --template NAME]  # JSON Schema of the source files; offline
  doctor [-f APP_FILE]  # what is wrong on the server and how to fix it; read-only
  history [--app NAME] [--limit N]  # who changed what; read-only
  apply -f platform/zone.yaml [--apply]  # zone policy only; no app rollout
  ${appHelp}
  secret <list|set|delete> [--app NAME] [--env-file FILE|--key KEY] [--apply]
  server <bootstrap|publish|harden|cleanup|env|config|backup|restore|lock|unlock> ...
  server move --to FILE [--copy-only] [--apply]  # to a new VM; also move status|rollback|finish
  server access add NAME --public-key FILE [--apply]  # a read-only key for an agent or CI; also show|list|remove|refresh
  server maintenance on|off|status [--domains a,b] [--apply]  # 503 page while Apps keep running
  node add|list|status|remove|replace [NAME] [--to FILE] [--apply]  # worker VMs over an encrypted link
  connect --ssh user@host | --connection FILE
  provision <gcp|aws> TFVARS [--output FILE] [--ssh-user USER] [--apply]
  upgrade [--check] | upgrade --auto on|off  # this CLI; it updates itself unless off

App commands come from the installed template: app NAME help.
COMMAND --help shows one command. --json prints one JSON object. --version.
Use help legacy for compatibility/provider commands. Remote changes require --apply.`);
    return;
  }
  if (command === "upgrade") { emit(await upgradeCommand(args.slice(1))); return; }
  // A `access: read` connection has its own few commands.
  if (await readOnlyCommand(args, main)) return;
  // Before the sessions below: doctor never fetches the control state.
  if (unconnected(args)[0] === "doctor") { emit(await doctorCommand(args)); return; }
  if (unconnected(args)[0] === "schema") { emit(schemaCommand(args)); return; }
  if (unconnected(args)[0] === "history") { emit(await historyCommand(args)); return; }
  if (await appCommand(args,main)) return;
  if (await fileCommand(args)) return;
  if (command === "server" && file === "maintenance") {
    const result = await maintenanceCommand(args);
    for (const warning of result.warnings ?? []) progress(`warning: ${warning}`);
    emit(result);
    return;
  }
  if (command === "server" && file === "access") { emit(await accessCommand(args.slice(2))); return; }
  if (command === "server" && file === "cleanup") { emit(await cleanupCommand(args.slice(2))); return; }
  if (command === "server" && file === "move") { emit(await moveCommand(args.slice(2))); return; }
  if (command === "node") { emit(await nodeCommand(args.slice(1))); return; }
  if (await controlCommand(args)) return;
  if (await connectedCommand(args, main)) return;
  if(command === "app-action")throw coded('E_NOT_CONNECTED',"No VM connection; connect before using app commands");
  if(command === "secret")throw coded('E_NOT_CONNECTED',"No VM connection; run connect --ssh user@host or pass --connection FILE");
  if (await resourceCommand(args)) return;
  if (command === "provision") {
    if (!flags[0] || flags[0].startsWith('-')) throw usageError('provision requires gcp|aws|gcs-backup and a tfvars path');
    const options: Record<string,string> = {};
    for(let i=1;i<flags.length;i++) {
      const key=flags[i];
      if(!['--apply','--output','--ssh-user'].includes(key)||key in options) throw usageError('Unknown or duplicate provision option');
      if(key==='--apply') options[key]='true';
      else { const value=flags[++i]; if(!value||value.startsWith('-'))throw usageError(`Missing ${key}`);options[key]=value; }
    }
    await provision(file, flags[0], !!options['--apply'], false, {output:options['--output'],sshUser:options['--ssh-user']});
    return;
  }
  if (!file || flags.some((f) => f !== "--apply"))
    throw usageError("Expected manifest path and optional --apply", `Run 2srv ${commandLabel(args)} --help`);
  const c = withExtensionDomains(await readConfig(file));
  setServer(c.name);
  const state = operatorState(c.name);
  const apply = flags.includes("--apply");
  if (command === "validate") {
    report({valid: true, kind: "Server", name: c.name});
    console.log(`Valid manifest: ${c.name}`);
    return;
  }
  if (command === "verify") {
    await verifyPublic(
      c,
      undefined,
      undefined,
      undefined,
      await extensionAuth(c, state, false),
    );
    report({verified: true});
    console.log("Public HTTPS checks passed");
    return;
  }
  if (command === "status") {
    console.log(
      await remote(
        c,
        'docker ps --format "table {{.Names}}\\t{{.Status}}\\t{{.Image}}"',
      ),
    );
    return;
  }
  if (
    ["setup", "deploy", "rollback", "extensions"].includes(command) &&
    !apply
  ) {
    console.log(
      `${command}: ${c.name}; ${c.edge.mode} Caddy; extensions: ${extensionSummaries(c,state).join("; ") || "none"}; apps: ${c.apps.map((a) => a.name).join(", ") || "none"}. Pass --apply to execute.`,
    );
    return;
  }
  const lock = join(state, "lock");
  const mutate = mutatesControl(args);
  if (mutate) {
    await mkdir(state, { recursive: true, mode: 0o700 });
    await chmod(state, 0o700);
    try {
      await mkdir(lock);
    } catch {
      throw coded('E_LOCKED', `Another operation holds ${lock}; only remove it after confirming no operation is running`, {retryable: true});
    }
  }
  try {
    if (command === "setup") {
      await setup(c);
      console.log("VM and edge ready");
      return;
    }
    if (command === "rollback") {
      await preflightEdge(c);
      for (const a of [...c.apps].reverse()) await rollbackApp(c, a);
      console.log("Apps rolled back");
      return;
    }
    if (command === "deploy") {
      await preflightEdge(c);
      for (const a of c.apps) await deployApp(c, a);
      console.log("Apps deployed");
      return;
    }
    if (command === "extensions") {
      await deployExtensions(c, state);
      console.log("Extensions configured");
      for (const summary of extensionSummaries(c,state)) console.log(summary);
      return;
    }
    if (!["plan", "domains"].includes(command))
      throw usageError("Unknown command; use help");
    const cf = cloudflareClient(c);
    if (command === "domains" && apply)
      requireCloudflareToken(c.cloudflare.originTokenEnv);
    await resolveOrigin(c);
    const plans = await inspectDomains(cf, c);
    const summary = plans.map((p) => ({
          domain: p.domain.name,
          zone: p.domain.zone,
          hosts: p.domain.hosts,
          dns: p.dns.map((d) => ({
            host: d.host,
            action: d.change ? "upsert" : "keep",
          })),
          ssl: p.sslChange ? "set zone Full (strict)" : "keep strict",
          cache: p.domain.cache,
          ...(p.domain.originPull ? {originPull: "require the Cloudflare client certificate", tokenPermission: "SSL and Certificates: Edit"} : {}),
        }));
    report(summary);
    console.log(JSON.stringify(summary, null, 2));
    if (command === "plan" || !apply) return;
    await preflightEdge(c);
    const auth = await extensionAuth(c, state);
    const release = await reconcileDomains(c, state, cf, plans, auth);
    console.log(
      `Domains published; edge release ${release}. Public HTTPS passed; verify app login before retiring any old domain.`,
    );
  } finally {
    if (mutate) await rm(lock, { recursive: true, force: true });
  }
}
