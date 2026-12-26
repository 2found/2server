import { connectionOptions,options } from "../../../shared/cli/control-options";
import { readState } from '../../access/application/read';
import { CliError } from '../../../shared/domain/errors';
import { guard,markChanging,settle,tracked } from '../../../shared/infrastructure/interrupt';
import { operatorState } from '../../../shared/infrastructure/operator-state';
import { type Config } from '../../config/application/config';
import { readConfig } from '../../config/infrastructure/file';
import { hardenServer } from '../../server/application/harden';
import { controlOperations } from "../application/operations";
import { keptLockHint,lockFacts } from '../application/lock-conflict';
import { failureCode,historyRecord } from '../application/history';
import { leavesNoRecord,recordLocked,recordUnlocked } from '../application/history-aside';
import { fetchSnapshot,storeSnapshot,validateSnapshot,withReservation } from '../application/snapshot';
import { historyTarget,trimHistory,withRecord } from '../domain/history';
import { selectSecrets } from "../domain/secrets";
import { connection } from "../infrastructure/connection";
import { findConnection,saveConnection } from "../infrastructure/files";
import { controlGuard,controlLockScript,controlRoot,lockOperator } from '../infrastructure/lock';
import { retained } from '../infrastructure/retention';
import { captureState,envFile } from "../infrastructure/portable-state";
import { registerSecrets } from '../../../shared/infrastructure/redact';
import { quote,vmReason } from '../../../shared/infrastructure/process';
import { isTransportError } from '../../../shared/infrastructure/causes';
import { coded,usageError } from '../../../shared/domain/codes';
import { report } from '../../../shared/cli/output';
export const controlHelp = `Stateless VM configuration:
  2srv server bootstrap -f server.json [--env-file .env] [--apply]  # setup + publish + connect
  2srv server publish -f server.json [--env-file .env] [--apply]
  2srv connect --ssh user@host [--port 22] [--identity /private/key]
  2srv connect --connection connection.yaml  # SSH object (plain SSH or GCP IAP)
  2srv get app --ssh user@host
  2srv deploy app APP --ssh user@host [--image repository@sha256:...] [--apply]
  2srv server env --ssh user@host --env-file secrets.env [--apply]
  2srv server config --output .2server/server.json [--ssh user@host]
  2srv server backup --ssh user@host --output .2server/server.age --recipient-file /private/recipients.txt
  2srv server move --to server.json [--copy-only] [--apply] | move status | move rollback | move finish
  2srv server restore -f replacement.json --backup .2server/server.age --backup-identity /private/age-key [--replace NAME] [--apply]
  2srv server lock [--ssh user@host | --connection FILE | -f server.json]
  2srv server harden [--ssh user@host | --connection FILE | -f server.json] [--apply]  # audit; --apply sets the SSH/fail2ban/sysctl/update baseline
  2srv server unlock --lock-id ID [--apply]  # break exactly the inspected lock
  Use --connection connection.yaml instead of --ssh for GCP IAP or structured SSH.
  connect saves only SSH to .2server/connection.yaml with .gitignore. Other commands auto-discover it.
  Config, referenced secrets and cert state are VM-owned.
  Provider provisioning/power/disk/storage changes use the original Terraform/provider workflow.`;

// What the VM of `c` holds: its owner, and the revision of its state if it has any.
async function vmState(c: Config): Promise<{owner: string; revision?: string}> {
  const [owner = '', current = ''] = (await controlOperations.remote(c, `${controlGuard}
if test -f /opt/2server/edge/owner; then head -n 1 /opt/2server/edge/owner; else echo; fi
if test -e ${controlRoot}/current || test -L ${controlRoot}/current; then readlink ${controlRoot}/current; fi`)).split('\n').map(line => line.trim());
  return {owner, ...(current ? {revision: current.replace(/^revisions\//, '')} : {})};
}

// `publish` and `restore` once they hold the lock. A VM without state takes none.
function reserved(c: Config, action: string, hint: () => string,
  fn: (token: string, held: {saved: () => void}) => Promise<void>): Promise<void> {
  const record = (token: string, code: string) => recordLocked(c, token, historyRecord({action, resource: 'server', ok: false, code}));
  return withReservation(c, action, hint, async (token, held) => {
    try { await fn(token, held); }
    catch (error) {
      // Refusals of these two are thrown before anything changed.
      if (!leavesNoRecord(error) && !(error instanceof Refusal))
        await settle(async () => { await record(token, failureCode(error)); held.saved(); });
      throw error;
    }
  }, record);
}
class Refusal extends Error {}
// `server unlock` names the command whose lock it broke. The VM's text is checked.
function unlockRecord(operation: unknown) {
  const label = typeof operation === 'string' && /^[a-z][A-Za-z0-9 _./:-]{0,80}$/.test(operation)
    ? operation === 'file-action' ? 'deploy -f' : operation : undefined;
  const target = label ? historyTarget([], label) : undefined;
  return historyRecord({action: target ? `server unlock (${target.action})` : 'server unlock', resource: target?.resource ?? 'server', ok: true});
}

// The state of a first publish or a restore, with the record of it.
function published(state: Record<string, string>, action: string): Record<string, string> {
  const next = withRecord(state, historyRecord({action, resource: 'server', ok: true}));
  trimHistory(next);
  return next;
}

export async function controlCommand(args: string[]): Promise<boolean> {
  if (args[0] === 'server' && args[1] === 'harden') {
    const {opts, rest} = connectionOptions(args.slice(2));
    const o = options(rest, ['-f', '--apply']);
    let c: Config, owner: string | undefined;
    if (o['-f']) {
      if (Object.keys(opts).length) throw usageError('Use an SSH connection OR -f server.json');
      c = await readConfig(o['-f']);
      owner = c.name;
    } else {
      if (!Object.keys(opts).length) {
        const saved = await findConnection();
        if (!saved) throw coded('E_NOT_CONNECTED','No VM connection; use --ssh, --connection or -f server.json');
        opts['--connection'] = saved;
      }
      c = {ssh: await connection(opts)} as Config;
    }
    const apply = !!o['--apply'];
    const audit = async () => {
      const outcome = await hardenServer(c, apply, controlOperations.remote, owner);
      report(outcome);
      console.log(JSON.stringify(outcome, null, 2));
      if (!o['--apply']) console.log(outcome.fixable.length
        ? `Read-only audit. server harden --apply sets the baseline for: ${outcome.fixable.join(', ')}.`
        : 'Read-only audit; the host baseline already holds.');
      else if (outcome.fixable.length) throw new Error(`Baseline applied but still failing: ${outcome.fixable.join(', ')}; inspect the VM`);
      if (outcome.reportOnly.length) console.log(`Not changed by harden (operator decision): ${outcome.reportOnly.join('; ')}.`);
    };
    // A server that is only a local manifest keeps no history.
    if (!apply || o['-f']) { await audit(); return true; }
    const record = (code?: string) => historyRecord({action: 'server harden', resource: 'server', ok: !code, ...(code ? {code} : {})});
    let done = false;
    const drop = guard({done: () => done, record: code => recordUnlocked(c, record(code))});
    const written = (code?: string) => settle(async () => { await recordUnlocked(c, record(code)); done = true; });
    try {
      try { await audit(); }
      catch (error) {
        if (!leavesNoRecord(error)) await written(failureCode(error));
        throw error;
      }
      await written();
    } finally { drop(); }
    return true;
  }
  if (args[0] === 'server' && ['lock', 'unlock'].includes(args[1])) {
    const {opts, rest} = connectionOptions(args.slice(2));
    const o = options(rest, args[1] === 'lock' ? ['-f'] : ['-f', '--lock-id', '--apply']);
    if (o['--lock-id'] && !/^[a-f0-9]{64}$/.test(o['--lock-id'])) throw usageError('Invalid --lock-id; copy it from server lock');
    if (o['--apply'] && !o['--lock-id']) throw usageError('server unlock --apply requires --lock-id from server lock');
    let c: Config;
    if (o['-f']) {
      if (Object.keys(opts).length) throw usageError('Use an SSH connection OR -f server.json');
      c = await readConfig(o['-f']);
    } else {
      if (!Object.keys(opts).length) {
        const saved = await findConnection();
        if (!saved) throw coded('E_NOT_CONNECTED','No VM connection; use --ssh, --connection or -f server.json');
        opts['--connection'] = saved;
      }
      c = {ssh: await connection(opts)} as Config;
    }
    const action = o['--apply'] ? 'break' : 'inspect';
    let result;
    try {
      result = JSON.parse(await controlOperations.remote(c, controlLockScript(c, action,
        {lockId: o['--lock-id'], operator: lockOperator('server unlock')})));
    } catch (error) {
      if (isTransportError(error)) throw error;
      throw new Error(`Cannot inspect/break VM control lock; check SSH, ownership and control directory permissions${vmReason(error)}`);
    }
    if (result.code === 'E_MOVE_INCOMPLETE') throw new CliError('E_MOVE_INCOMPLETE', 'This lock belongs to an unfinished server move; it ends when the move finishes or is rolled back', {exit: 3, hint: '2srv server move status'});
    if (result.error) throw new Error(result.error);
    if (action === 'inspect') result = result.locks ? {...result, locks: result.locks.map(lockFacts)} : lockFacts(result);
    report(result);
    console.log(JSON.stringify(result, null, 2));
    if (args[1] === 'unlock' && !o['--apply']) console.log('Dry run. After confirming the prior operator/CI operation stopped, use server unlock --lock-id ID --apply.');
    if (result.unlocked) console.log('Lock archived and released. This does not cancel an in-flight deployment or provider request.');
    if (result.unlocked && !o['-f']) await recordUnlocked(c, unlockRecord(result.operation));
    return true;
  }
  if (args[0] === 'connect') {
    const {opts, rest} = connectionOptions(args.slice(1));
    if (rest.length) throw usageError('Unexpected connect argument');
    const ssh = await connection(opts);
    // A read-only key cannot fetch the state; the read program says which server it is.
    const name = 'access' in ssh ? (await readState(ssh)).server : (await fetchSnapshot({ssh} as Config)).config.name;
    await saveConnection(ssh);
    report({server: name, saved: '.2server/connection.yaml', ...('access' in ssh ? {access: 'read'} : {})});
    if ('access' in ssh) console.log(`Connected ${name} read-only (doctor, get, describe, logs, history); saved in .2server/connection.yaml (gitignored).`);
    else console.log(`Connected ${name}; SSH saved in .2server/connection.yaml (gitignored). Configuration and secrets remain on the VM.`);
    return true;
  }
  if (args[0] === 'server' && args[1] === 'restore') {
    // Everything up to markChanging only reads.
    tracked();
    const opts = options(args.slice(2), ['-f', '--backup', '--backup-identity', '--replace', '--apply']);
    if (!opts['-f'] || !opts['--backup'] || !opts['--backup-identity']) throw usageError('Restore requires -f replacement.json, --backup and --backup-identity');
    const c = await readConfig(opts['-f']);
    const snapshot = validateSnapshot(await controlOperations.run(['age', '--decrypt', '--identity', opts['--backup-identity'], opts['--backup']]));
    if (c.name !== snapshot.config.name) throw usageError('Replacement manifest must keep the original server name');
    // The configuration is the file's, so what only the backup knows is named.
    const named = (config: Config) => [...config.apps.map(a => `App/${a.name}`), ...[...Object.keys(config.extensionApps), ...Object.keys(config.extensions.services)].map(name => `App/${name}`), ...config.domains.map(d => `Domain/${d.name}`)];
    const missing = named(snapshot.config).filter(name => !named(c).includes(name));
    const left = missing.length ? [`The backup also has ${missing.join(', ')}, which ${opts['-f']} does not list. Deploy their files after the restore, or add them to ${opts['-f']} first.`] : [];
    if (!opts['--apply']) {
      report({server: c.name, applied: false, missing});
      console.log([`The backup of ${c.name} is readable. --apply puts its secrets and certificates, and the configuration in ${opts['-f']}, on the VM named there. A VM that already has state of its own refuses that.`, ...left, 'The VM was not contacted; nothing changed.'].join('\n'));
      return true;
    }
    const live = await vmState(c);
    if (live.owner && live.owner !== c.name) throw new Error(`The VM in ${opts['-f']} belongs to another server, or a server move locked it; nothing was changed`);
    if (live.revision && opts['--replace'] !== c.name) throw coded('E_CONFIRM', `The VM in ${opts['-f']} already has the state of ${c.name}; a restore replaces its secrets, certificates and configuration; nothing was changed`,
      {hint: `${left.map(line => `${line} `).join('')}To use this server as it is: 2srv connect. To replace its state: 2srv server restore -f ${opts['-f']} --backup ${opts['--backup']} --backup-identity ${opts['--backup-identity']} --replace ${c.name} --apply`});
    await reserved(c, 'server restore', () => keptLockHint(` -f ${quote(opts['-f']!)}`), async (token, held) => {
      const changed = () => coded('E_SERVER_CHANGED', `The state of ${c.name} changed during the restore; it was not replaced`, {retryable: true});
      if ((await vmState(c)).revision !== live.revision) throw changed();
      await markChanging();
      await settle(async () => {
        if (!await storeSnapshot(c, {...snapshot, revision: crypto.randomUUID(), config: c, env: snapshot.env, state: published(snapshot.state, 'server restore')}, token, live.revision)) throw changed();
        held.saved();
      });
      report({server: c.name, applied: true, replacedRevision: live.revision ?? null, missing});
      if (live.revision) console.log(`The state it had is kept on the VM until ${retained.control} newer revisions exist: ${controlRoot}/revisions/${live.revision}`);
      console.log([`Restored control state for ${c.name}. Review/setup apps and restore database/volume backups separately.`, ...left].join('\n'));
    });
    return true;
  }
  if (args[0] !== 'server' || !['publish', 'bootstrap'].includes(args[1])) return false;
  tracked();
  const bootstrap = args[1] === 'bootstrap';
  const opts = options(args.slice(2), ['-f', '--env-file', '--apply']);
  if (!opts['-f']) throw usageError(`server ${args[1]} requires -f manifest.json`);
  const c = await readConfig(opts['-f']);
  const env = selectSecrets(c, {...process.env, ...await envFile(opts['--env-file'])});
  registerSecrets(Object.values(env));
  const state = await captureState(operatorState(c.name));
  if (bootstrap && (c.apps.length || Object.keys(c.extensionApps).length || c.domains.length || Object.values(c.extensions).some(v => Array.isArray(v) ? v.length : v && (typeof v !== 'object' || Object.keys(v).length))))
    throw usageError('Bootstrap requires an empty server manifest; deploy App/Extension/Domain files after bootstrap. Use server publish for an existing setup.');
  if (!opts['--apply']) {
    console.log(`${bootstrap ? 'Set up Docker and Caddy, harden SSH (key login only), kernel settings, fail2ban and security updates, publish' : 'Publish'} ${c.name} configuration, ${Object.keys(env).length} referenced secrets and ${Object.keys(state).length} state files to the VM${bootstrap ? ', then save .2server/connection.yaml' : ''}; pass --apply. Offline intent only; SSH/provider access is not checked.`);
    return true;
  }
  await reserved(c, `server ${args[1]}`, () => keptLockHint(` -f ${quote(opts['-f']!)}`), async (token, held) => {
    // Never overwrite a server that is already managed, and refuse before changing Docker or Caddy.
    if ((await vmState(c)).revision) throw new Refusal(`VM already has control state; use connect for this server, not ${args[1]}. ${bootstrap ? 'No setup performed' : 'Nothing was changed'}.`);
    await markChanging();
    if (bootstrap) await controlOperations.setup(c);
    await settle(async () => {
      await storeSnapshot(c, {version: 1, revision: crypto.randomUUID(), config: c, env, state: published(state, `server ${args[1]}`)}, token);
      held.saved();
    });
    console.log(`Published ${c.name} to ${controlRoot}/current. Pass the SSH connection from any machine.`);
  });
  if (bootstrap) {
    try { await controlOperations.saveConnection(c.ssh); }
    catch { throw new Error('VM bootstrap succeeded, but saving the local connection failed; use connect --connection FILE with the manifest SSH object. Do not bootstrap again.'); }
    console.log('Server ready; SSH saved in .2server/connection.yaml. Deploy source files with deploy -f FILE --apply.');
  }
  return true;
}
