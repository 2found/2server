import type { Snapshot } from "./snapshot";
import { writeFileSync } from 'node:fs';
import { chmod,mkdir,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { connectionArgs,connectionOptions,options } from "../../../shared/cli/control-options";
import { resourceOperation } from '../../../shared/cli/resource-request';
import { setSessionState } from '../../../shared/infrastructure/operator-state';
import { setSshTransport } from '../../../shared/infrastructure/process';
import { guard,halted,interrupted,markChanging,recoveryFile,settle,tracked,untrackTemp } from '../../../shared/infrastructure/interrupt';
import { removeTemp,sweepTemps,tempDir } from '../../../shared/infrastructure/temp';
import { setVmSecrets } from "../../../shared/infrastructure/vm-secrets";
import { type Config } from '../../config/application/config';
import { readConfig } from '../../config/infrastructure/file';
import { extensionFor } from '../../extensions/application/registry';
import { envSchema,secretKeys,selectSecrets } from "../domain/secrets";
import { connection } from "../infrastructure/connection";
import { findConnection,privateWrite } from "../infrastructure/files";
import { captureState,envFile } from "../infrastructure/portable-state";
import { controlOperations } from "./operations";
import { failureCode,historyRecord,imageOf } from './history';
import { leavesNoRecord,recordLocked } from './history-aside';
import { historyTarget,withRecord } from '../domain/history';
import { appResources,controlResources } from './scope';
import { keptLockHint } from './lock-conflict';
import { acquire,commitSnapshot,fetchSnapshot,giveBack,lockWaitMs,release } from "./snapshot";
import { registerSecrets } from '../../../shared/infrastructure/redact';
import { report,setRevision,setServer } from '../../../shared/cli/output';
import { coded,usageError } from '../../../shared/domain/codes';
import { CliError } from '../../../shared/domain/errors';
import { readData } from '../../../shared/infrastructure/serialization';
// Classify the operation, not just --apply: read commands may accept that flag
// for compatibility, but must never create revisions or operation history.
export function mutatesControl(args: string[], config?: Config): boolean {
  if (!args.includes('--apply')) return false;
  const resource = resourceOperation(args);
  if (resource) return !['get', 'describe', 'logs'].includes(resource.verb);
  if (args[0] === 'server') return args[1] === 'env';
  if (args[0] === 'app-action' && (args[2] === 'help' || (config && extensionFor(config,args[1])?.commands?.[args[2]]?.readOnly))) return false;
  if (args[0] === 'secret') return ['set', 'delete'].includes(args[1]);
  return ['app-action', 'file-action', 'setup', 'domains', 'deploy', 'rollback', 'extensions'].includes(args[0]);
}

const named = (value?: string) => value && /^[a-z][a-z0-9-]{0,47}$/.test(value) ? value : undefined;
const kinds: Record<string, string> = {app: 'App', domain: 'Domain', extension: 'Extension', pod: 'Pod'};
// What a lock and its log lines call this command: command words and resource
// names, never other arguments or values.
function publicLabel(rest: string[]): string {
  if (rest[0] === 'file-action') return 'deploy -f';
  if (rest[0] === 'app-action') return ['app', named(rest[1]), named(rest[2])].filter(Boolean).join(' ');
  if (rest[0] === 'server' || rest[0] === 'secret') return `${rest[0]} ${rest[1]}`;
  const found = resourceOperation(rest);
  if (!found) return rest[0]!;
  const name = named(rest[2]), kind = kinds[found.resource];
  return name && kind ? `${found.verb} ${kind}/${name}` : `${found.verb} ${found.resource}`;
}

// The VM's values win over this machine's environment; an absent one is unset,
// never a local fallback. Returns the restore.
function setSecretEnv(keys: string[], values: Record<string, string>): () => void {
  const previous = keys.map(key => [key, process.env[key]] as const);
  const apply = (entries: (readonly [string, string | undefined])[]) => {
    for (const [key, value] of entries) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  };
  registerSecrets(Object.values(values));
  apply(keys.map(key => [key, values[key]] as const));
  return () => apply(previous);
}
// An adopted Compose App's secret namespace holds its whole environment.
const composeApps = (c: Config) => c.apps.filter(a => a.compose).map(a => a.name);
// Runs `fn` with a snapshot's secrets loaded, outside a connected command. Not
// for nesting inside one: VM secrets are cleared afterwards, not stacked.
export async function withSnapshotValues<T>(snapshot: Snapshot, fn: () => T | Promise<T>, config: Config = snapshot.config): Promise<T> {
  const restore = setSecretEnv(secretKeys(config), selectSecrets(config, snapshot.env));
  try {
    setVmSecrets(structuredClone(snapshot.appSecrets ?? {}), composeApps(snapshot.config));
    return await fn();
  } finally {
    setVmSecrets();
    restore();
  }
}

// A plan that no longer matches is refused before any effect: nothing to save.
const refused = (error: unknown) => error instanceof CliError && error.code === 'E_PLAN_CHANGED';

export interface SessionSteps {
  prepareDomains: () => Promise<void>;
  // Adds fields to the history record of this command.
  record?: (fields: Record<string, unknown>) => void;
}
// `operation` names the command in its lock and history. With `marksChanges`, `execute` calls
// markChanging itself before its first effect; otherwise all of it counts.
export async function connectedCommand(args: string[], execute: (args: string[], session?: SessionSteps) => Promise<void>, sessionOptions: {resources?: string[]; operation?: string; marksChanges?: boolean} = {}): Promise<boolean> {
  if (!args.includes('--ssh') && !args.includes('--connection')) {
    // Explicit legacy manifests and provider workflows retain their existing meaning.
    if (args.includes('-f') || args.includes('--file') || args[0] === 'provision' || args[1]?.endsWith('.json')) return false;
    const saved = await findConnection();
    if (!saved) return false;
    args = [...args, '--connection', saved];
  }
  const {opts, rest} = connectionOptions(args);
  const ssh = await connection(opts);
  if (rest.includes('-f') || rest.includes('--file')) throw usageError('Use an SSH connection OR a local manifest');
  // A stopped/destroyed VM cannot synchronize its own state. Terraform belongs
  // in a separate durable backend, never a temporary session directory.
  const operation = resourceOperation(rest);
  // Reading what the server is does not need Terraform state.
  const reads = operation?.resource === 'vm' && ['get','describe'].includes(operation.verb);
  if (!reads && rest.slice(0,2).some(v => ['vm', 'vms', 'disk', 'disks', 'backup-storage', 'provision'].includes(v)))
    throw usageError('Provider/VM/disk lifecycle uses the original provider manifest and Terraform state');
  tracked();
  sweepTemps();
  const initial = await fetchSnapshot({ssh} as Config, {verifyOwner: true});
  const name = initial.config.name;
  setServer(name);
  const transport = {name, ssh} as Config;
  const mutate = mutatesControl(rest,initial.config);
  const label = sessionOptions.operation ?? publicLabel(rest);
  const scopeFor = (c:Config) => {
    if (!sessionOptions.resources) return controlResources(rest,c);
    const names = sessionOptions.resources.filter(r=>r.startsWith('app:')).map(r=>r.slice(4));
    // A source file cannot narrow an existing template app's infrastructure lock.
    if (names.some(name=>c.extensionApps[name] || c.extensions.services[name])) return ['server'];
    return [...new Set([...sessionOptions.resources,...c.apps.filter(a=>names.includes(a.name)).flatMap(appResources)])].sort();
  };
  const resources = scopeFor(initial.config);
  const scoped = !resources.includes('server');
  // A scoped operation may wait for a brief conflicting reservation (a server
  // operation, another app's rollout) when the operator opts in. A server
  // operation would refuse the moved revision after any wait, so it never waits.
  const token = mutate ? crypto.randomUUID() : undefined;
  let domainToken: string | undefined;
  // Every token a lock was asked with: a signal may come before the answer.
  const asked = token ? [token] : [];
  let temp: string | undefined;
  let preserve = false, done = false, recorded = false;
  let abandon: (() => string) | undefined;
  let restoreEnv: (() => void) | undefined;
  // One history record per change, saved with its result, failed or not. A command
  // refused before its own work began saves nothing and has none.
  const extra: Record<string, unknown> = {};
  const entry = (failure?: unknown, saved?: Config) => {
    const target = historyTarget(rest, label);
    const image = !failure && saved ? imageOf(saved, target.resource) : undefined;
    return historyRecord({...target, ok: !failure, ...(failure ? {code: failureCode(failure)} : {}),
      ...(image ? {resolvedImage: image} : {}), ...extra});
  };
  const at = connectionArgs();
  const drop = token ? guard({
    release: async () => { for (const held of [...asked].reverse()) await giveBack(transport, held); },
    done: () => done,
    next: () => `${keptLockHint(at)}${preserve ? `. Private recovery retained at ${temp}` : ''}`,
    abandon: () => abandon?.(),
    record: code => recordLocked(transport, token, entry(coded(code, code))),
  }) : () => {};
  if (token) try { await acquire(transport, label, resources, scoped ? lockWaitMs() : 0, token); }
  catch (error) { drop(); throw error; }
  try {
    // A read holds no lock the snapshot could have changed under: one fetch is enough.
    let snapshot = token ? await fetchSnapshot(transport) : initial;
    setRevision(snapshot.revision);
    if(rest[0]==='file-action')console.log(`VM revision: ${snapshot.revision}`);
    if (token && !scoped && snapshot.revision !== initial.revision) throw coded('E_SERVER_CHANGED','Server changed while acquiring lock; rerun to review the new revision',{retryable:true});
    if (token && scoped && JSON.stringify(scopeFor(snapshot.config)) !== JSON.stringify(resources)) throw coded('E_SERVER_CHANGED','Resource changed while acquiring lock; rerun',{retryable:true});
    if (snapshot.config.name !== name) throw coded('E_SERVER_CHANGED','Server identity changed; reconnect explicitly');
    if (rest[0] === 'server' && rest[1] === 'backup') {
      const backup = options(rest.slice(2), ['--output', '--recipient-file']);
      if (!backup['--output'] || !backup['--recipient-file']) throw usageError('Backup requires --output and --recipient-file');
      const encrypted = await controlOperations.run(['age', '--encrypt', '--armor', '--recipients-file', backup['--recipient-file']], JSON.stringify(snapshot));
      await privateWrite(backup['--output'], encrypted);
      report({output: backup['--output']});
      console.log('Encrypted server config/secrets/certificate backup saved. Copy it to another place than this machine and the VM; database/volume and Terraform backups are separate.');
      return true;
    }
    if (rest[0] === 'server' && rest[1] === 'config') {
      const exportOptions = options(rest.slice(2), ['--output']);
      if (!exportOptions['--output']) throw usageError('server config requires --output path');
      await privateWrite(exportOptions['--output'], JSON.stringify(snapshot.config, null, 2) + '\n');
      report({output: exportOptions['--output']});
      console.log('Server manifest exported privately; secret references are retained, secret values are excluded.');
      return true;
    }
    let appSecrets=structuredClone(snapshot.appSecrets ?? {});
    // One-time migration from adopted private templates; never export these values.
    for(const app of snapshot.config.apps) {
      if(!app.compose || appSecrets[app.name] || (scoped && !resources.includes(`app:${app.name}`))) continue;
      const raw=snapshot.state[`compose/${app.name}/template.json`];
      if(raw) {const t=JSON.parse(raw); const color=t['x-2server'].current as 'blue'|'green';
        appSecrets[app.name]={...t.services[app.compose.services[color]].environment};}
    }
    let importedAppSecrets=structuredClone(appSecrets);
    setVmSecrets(appSecrets, composeApps(snapshot.config));
    if(rest[0]==='secret') {
      const action=rest[1];
      if(!['list','set','delete'].includes(action)) throw usageError('Use secret list|set|delete [--app NAME] [--env-file FILE|--key KEY] [--apply]');
      const o=options(rest.slice(2),['--app','--env-file','--key','--apply']);
      const app=o['--app'];
      if(app && !/^[a-z][a-z0-9-]{0,47}$/.test(app)) throw usageError('Invalid app name');
      const values=app ? {...appSecrets[app]} : {...snapshot.env};
      if(action==='list') {
        if(o['--env-file']||o['--key']||o['--apply']) throw usageError('secret list only accepts --app');
        const listed={scope:app??'server',keys:Object.keys(values).sort()};
        report(listed);
        console.log(JSON.stringify(listed)); return true;
      }
      if(action==='set') {
        if(!o['--env-file']||o['--key']) throw usageError('secret set requires --env-file; never pass secret values as arguments');
        Object.assign(values,envSchema.parse(await envFile(o['--env-file'])));
      } else {
        if(!o['--key']||o['--env-file']) throw usageError('secret delete requires --key KEY');
        if(!Object.hasOwn(values,o['--key'])) throw coded('E_MISSING_SECRET','Secret not found');
        const deployedApp=snapshot.config.apps.find(a=>a.name===app);
        const inUse=app ? [deployedApp?.secrets,deployedApp?.preDeploy?.secrets,snapshot.config.extensions.services?.[app]?.secrets,snapshot.config.extensionApps?.[app]?.secrets].flatMap(refs=>Object.values(refs??{})) : [];
        if(app ? inUse.some(s=>s.provider==='vm'&&s.key===o['--key']) : secretKeys(snapshot.config).includes(o['--key']))
          throw new Error('Secret is referenced by deployed configuration; remove the reference first');
        delete values[o['--key']];
      }
      if(mutate && token) {
        if(app) appSecrets[app]=values;
        await markChanging();
        await settle(async () => {
          await commitSnapshot(transport,snapshot,{...snapshot,revision:crypto.randomUUID(),env:app?snapshot.env:values,appSecrets,
            state:withRecord(snapshot.state,entry())},token,scoped);
          done = recorded = true;
        });
      }
      report({scope:app??'server',action,applied:!!o['--apply']});
      console.log(`${action}: ${app??'server'} secrets${o['--apply']?' saved':''}; values hidden.${o['--apply']?'':' Pass --apply to save.'}`);
      return true;
    }

    const appPos=rest.indexOf('--app');
    let secretApp:string|undefined;
    if(appPos>=0 && rest[0]==='server' && rest[1]==='env') {
      secretApp=rest[appPos+1];
      if(!secretApp || !/^[a-z][a-z0-9-]{0,47}$/.test(secretApp)) throw usageError('Invalid secret app name');
      rest.splice(appPos,2);
    }
    const envPos = rest.indexOf('--env-file');
    let overrides: Record<string, string> = {};
    if (envPos >= 0) {
      if (!rest[envPos + 1]) throw usageError('Missing --env-file path');
      overrides = await envFile(rest[envPos + 1]);
      rest.splice(envPos, 2);
    }
    const c = snapshot.config;
    let secretConfig = c;
    const specPos = rest.indexOf('--spec');
    // Permit secrets introduced by an app/extension spec in this same operation.
    if (specPos >= 0) {
      const spec = await readData(rest[specPos + 1]!, JSON.parse);
      // secretKeys scans references only; validation of the full resource stays in dispatch.
      secretConfig = {...c, pendingSpec: spec} as Config;
    }
    const keys = secretKeys(secretConfig);
    if(secretApp) {appSecrets[secretApp]={...appSecrets[secretApp],...overrides};overrides={};}
    if (Object.keys(overrides).some(k => !keys.includes(k))) throw usageError('--env-file contains keys not referenced by this manifest/spec');
    const env = selectSecrets(secretConfig, {...snapshot.env, ...overrides});
    restoreEnv = setSecretEnv(keys, env);
    temp = await tempDir('2server-session-');
    await chmod(temp, 0o700);
    const state = join(temp, 'state');
    await mkdir(state, {mode: 0o700});
    // Only a change needs certificates and passwords as files; a read is answered from memory.
    if (mutate) for (const [path, value] of Object.entries(snapshot.state)) await privateWrite(join(state, path), value);
    const manifest = join(temp, 'server.json');
    await privateWrite(manifest, JSON.stringify(c));
    setSessionState(state, mutate ? undefined : snapshot.state);
    setSshTransport(ssh);
    let failure: unknown;
    try {
      if (rest[0] === 'server' && rest[1] === 'env') {
        if (envPos < 0 || rest.slice(2).some(v => v !== '--apply')) throw usageError('server env requires --env-file and optional --apply');
        console.log(rest.includes('--apply') ? 'Referenced server secrets updated.' : 'Secret update validated; pass --apply to save.');
      } else {
        if (rest.includes('--apply') && !sessionOptions.marksChanges) await markChanging();
        const legacy = ['validate','plan','setup','domains','deploy','rollback','extensions','verify','status'].includes(rest[0]) && (rest.length === 1 || rest[1]?.startsWith('--'));
        await execute(legacy ? [rest[0], manifest, ...rest.slice(1)] : [...rest, '-f', manifest], {
          record: fields => { Object.assign(extra, fields); },
          prepareDomains: async () => {
            if (!token || !scoped || domainToken) return;
            // Publish the healthy rollout before waiting for domain work. Keep
            // the app reservation through the domain phase and final commit.
            await commitSnapshot(transport,snapshot,{...snapshot,config:await readConfig(manifest),appSecrets,state:await captureState(state)},token,true);
            const next = crypto.randomUUID();
            asked.push(next);
            await acquire(transport,`${label}: domains`,['domains'],120_000,next);
            domainToken = next;
            snapshot = await fetchSnapshot(transport);
            appSecrets = structuredClone(snapshot.appSecrets??{});
            importedAppSecrets = structuredClone(appSecrets);
            setVmSecrets(appSecrets, composeApps(snapshot.config));
            await rm(state,{recursive:true,force:true});
            await mkdir(state,{mode:0o700});
            for (const [path,value] of Object.entries(snapshot.state)) await privateWrite(join(state,path),value);
            await privateWrite(manifest,JSON.stringify(snapshot.config));
          },
        });
      }
    } catch (e) { failure = e; }
    if (mutate && token && !refused(failure)) {
      const updated = await readConfig(manifest);
      // A failed apply can still have issued certificates. Preserve those while
      // retaining the last successful desired config and secret set.
      const next: Snapshot = {
        version: 1, revision: crypto.randomUUID(),
        config: {...updated, ssh: snapshot.config.ssh},
        env: failure ? snapshot.env : {...snapshot.env,...env},
        appSecrets: failure ? importedAppSecrets : appSecrets,
        state: await captureState(state),
      };
      // A usage error refused the command: what it left is saved, without a record.
      if (!(failure instanceof CliError && failure.code === 'E_USAGE')) next.state = withRecord(next.state, entry(failure, updated));
      await markChanging();
      // A second signal during the save leaves the state here instead.
      abandon = () => {
        writeFileSync(join(temp!, recoveryFile), JSON.stringify(next), {mode: 0o600});
        return `The state may not be saved; private recovery retained at ${temp}`;
      };
      recorded = true;
      await settle(async () => {
        try { await commitSnapshot(transport, snapshot, next, token, scoped, domainToken?[domainToken]:[]); }
        catch {
          preserve = true;
          await privateWrite(join(temp!, recoveryFile), JSON.stringify(next));
          throw coded('E_STATE_SAVE',`VM state save failed; operation may have applied. Private recovery retained at ${temp}; inspect before retrying.`);
        }
        done = true;
      });
      abandon = undefined;
    }
    if (failure) throw failure;
    return true;
  } catch (error) {
    // What failed before a save still had the lock: its record alone is saved.
    if (token && !recorded && !interrupted() && !leavesNoRecord(error))
      await settle(async () => { await recordLocked(transport, token, entry(error)); done = true; });
    throw error;
  } finally {
    // After a signal the handler alone ends this session.
    if (interrupted()) await halted();
    done = true;
    setVmSecrets();
    setSessionState();
    setSshTransport();
    restoreEnv?.();
    if (temp) { if (preserve) untrackTemp(temp); else await removeTemp(temp); }
    let releaseFailed = false;
    await settle(async () => {
      for (const held of [domainToken,token]) {
        if (held) try { await release(transport,held); } catch { releaseFailed = true; }
      }
    }, 15_000);
    drop();
    if (releaseFailed) throw coded('E_PARTIAL',`VM lock release failed; inspect /opt/2server/control/lock before retrying.${preserve ? ` Private recovery retained at ${temp}.` : ''}`);
  }
}
