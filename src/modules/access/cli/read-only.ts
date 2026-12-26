// A connection file with `access: read`: the commands that work with it, and a
// refusal of every other one before anything connects. This is convenience; the
// VM runs only the read-only program whatever this CLI sends.
import { resolve } from 'node:path';
import { commandLabel } from '../../../cli/commands';
import { resourceCommand } from '../../../cli/resources';
import { progress,report,setRevision,setServer,emit } from '../../../shared/cli/output';
import { connectionOptions } from '../../../shared/cli/control-options';
import { parseResource,resourceOperation,type Request } from '../../../shared/cli/resource-request';
import { coded,didYouMean,usageError } from '../../../shared/domain/codes';
import { printLog } from '../../../shared/infrastructure/logs';
import { readData } from '../../../shared/infrastructure/serialization';
import { removeTemp,tempDir } from '../../../shared/infrastructure/temp';
import { appCommand } from '../../apps/cli/command';
import { nodeRows } from '../../cluster/domain/placement';
import { configSchema,type Config } from '../../config/application/config';
import { historyOptions,historyResult } from '../../control/cli/history';
import type { HistoryEntry } from '../../control/domain/history';
import { connection } from '../../control/infrastructure/connection';
import { findConnection } from '../../control/infrastructure/files';
import { enabledExtensions,extensionFor,extensionForCliName } from '../../extensions/application/registry';
import { extensionProject } from '../../extensions/application/stateful';
import { doctorCommand } from '../../server/cli/doctor';
import { parseDocument } from '../../source/application/documents';
import { readDoctor,readLogs,readPods,readState } from '../application/read';
import { maxReadTail } from '../domain/protocol';

const can = 'doctor, get, describe, logs, history, validate, schema and help';
const refuse = (what: string) => coded('E_READ_ONLY', `This connection only reads (access: read); ${what} needs an operator connection`,
  {hint: `A read connection runs ${can}. For the rest pass --connection FILE or --ssh user@host of an operator`});

const loaded = (file: string) => readData(resolve(file)).catch(() => undefined) as Promise<Record<string, unknown> | undefined>;

// The read-only connection the command would use, if it would use one.
async function readConnection(args: string[]): Promise<string | undefined> {
  const at = args.indexOf('--connection');
  const file = at >= 0 ? args[at + 1] : args.includes('--ssh') ? undefined : await findConnection();
  return file && (await loaded(file))?.access === 'read' ? file : undefined;
}

// A server manifest names its own VM and login, so no saved connection is used.
async function ownTarget(words: string[]): Promise<boolean> {
  if (words[0] === 'provision') return true;
  const flag = words.findIndex(w => w === '-f' || w === '--file');
  const file = flag >= 0 ? words[flag + 1] : ['plan', 'deploy', 'rollback', 'setup', 'domains', 'extensions', 'verify', 'status'].includes(words[0]!) ? words[1] : undefined;
  if (!file || file.startsWith('-')) return false;
  const value = await loaded(file);
  return !!value && typeof value === 'object' && 'ssh' in value && 'name' in value && !('kind' in value);
}

interface Target { ssh: Config['ssh'] }
async function target(args: string[], file: string): Promise<Target> {
  const {opts} = connectionOptions(args);
  if (!opts['--connection']) opts['--connection'] = file;
  return {ssh: await connection(opts)};
}

// The configuration as the server shows it to a reader: environment values hidden.
async function view(t: Target): Promise<{config: Config; history: HistoryEntry[]}> {
  const state = await readState(t.ssh);
  setServer(state.server);
  setRevision(state.revision);
  const parsed = configSchema.safeParse(state.config);
  if (!parsed.success) throw coded('E_CLI_TOO_OLD', 'This CLI cannot read the configuration of the server', {hint: 'Update 2srv to the release the operator uses'});
  return {config: parsed.data, history: state.history as HistoryEntry[]};
}

async function withManifest(config: Config, run: (manifest: string) => Promise<unknown>): Promise<void> {
  const dir = await tempDir('2server-');
  try {
    const manifest = `${dir}/server.json`;
    await Bun.write(manifest, JSON.stringify(config), {mode: 0o600});
    await run(manifest);
  } finally { await removeTemp(dir); }
}

const show = (value: unknown) => { report(value); console.log(JSON.stringify(value, null, 2)); };

async function inspect(t: Target, resource: string, name: string | undefined): Promise<void> {
  if (resource === 'pod') {
    const rows = (await readPods(t.ssh, name)).map(({id, name, image, status}) => ({id, name, image, status}));
    console.log(rows.map(row => JSON.stringify(row)).join('\n'));
    report(rows);
    return;
  }
  const {config} = await view(t);
  if (resource === 'vm') {
    if (name && name !== config.name) throw usageError('VM name must match the server name');
    const nodes = config.cluster && nodeRows(config.cluster);
    show({name: config.name, ...(nodes ? {nodes} : {address: config.originIp ?? (config.ssh.kind === 'ssh' ? config.ssh.host : undefined)})});
    return;
  }
  await withManifest(config, manifest => resourceCommand(['get', resource, ...(name ? [name] : []), '-f', manifest]));
}

async function logs(t: Target, request: Request): Promise<void> {
  const {resource, name, options} = request;
  if (resource === 'vm') throw refuse('the journal of the VM');
  if (!name) throw usageError(`logs ${resource} requires NAME`);
  const tail = options.tail ?? '100';
  if (!/^\d{1,4}$/.test(tail) || +tail < 1 || +tail > maxReadTail) throw usageError(`--tail must be 1..${maxReadTail} with a read connection`);
  if (options.node && options.node !== 'master') throw usageError('A read key reaches the master only; --node needs an operator connection');
  let found: {app: string} | {pod: string} = {pod: name};
  if (resource !== 'pod') {
    const {config} = await view(t);
    const image = resource === 'app' && config.apps.some(a => a.name === name);
    const extension = resource === 'app' ? enabledExtensions(config).find(e => e.name === name) : extensionFor(config, name);
    if (!image && !extension) throw usageError(`No App ${didYouMean(name, [...config.apps, ...enabledExtensions(config)].map(a => a.name))}`, 'Run 2srv app for the list');
    found = image ? {app: name} : {pod: extension!.logTarget?.(config) ?? extensionProject(config, extension!.name)};
  }
  const answer = await readLogs(t.ssh, found, +tail, options.since);
  printLog(answer.output.replace(/\n$/, ''), options);
  if (answer.truncated) progress('warning: the oldest lines were left out; an answer is at most 2 MB');
  if (answer.note) progress(`warning: ${answer.note}`);
}

// `get -f` and `describe -f` of a source file name the resource in the file.
async function fromFile(t: Target, verb: string, file: string): Promise<void> {
  const document = parseDocument(await readData(resolve(file)));
  if (document.kind === 'SootSource') throw refuse(`${verb} of a SootSource`);
  if (document.kind === 'Zone') {
    const {config} = await view(t);
    show({zone: document.spec.zone, configured: config.cloudflare.zones?.[document.spec.zone] ?? null});
    return;
  }
  const named = document.kind === 'Extension' && !!document.template;
  const resource = named ? 'app' : document.kind === 'Service' ? 'extension' : document.kind.toLowerCase();
  const name = !named && document.kind === 'Extension' ? extensionForCliName(document.metadata.name)?.name ?? document.metadata.name : document.metadata.name;
  await inspect(t, resource, name);
}

// False when this is not a read connection, or the command needs no server and
// goes its usual way.
export async function readOnlyCommand(args: string[], reenter: (args: string[]) => Promise<void>): Promise<boolean> {
  const file = await readConnection(args);
  if (!file) return false;
  const {rest: words} = connectionOptions(args);
  const [command, second, third] = words;
  if (!command || ['help', '--help', 'validate', 'schema', 'init', 'connect'].includes(command) || await ownTarget(words)) return false;
  if (command === 'doctor') {
    const t = await target(args, file);
    emit(await doctorCommand(args, () => readDoctor(t.ssh)));
    return true;
  }
  if (command === 'history') {
    const {app, limit} = historyOptions(args);
    const state = await readState((await target(args, file)).ssh);
    emit(historyResult(state.server, state.history as HistoryEntry[], app, limit));
    return true;
  }
  const operation = resourceOperation(words);
  if (command === 'app' && !operation) {
    // `app`, `app NAME [get|logs|help]` are rewritten to the forms below.
    if (second && !second.startsWith('-') && third && !third.startsWith('-') && !['get', 'logs', 'help'].includes(third)) throw refuse(`app NAME ${third}`);
    return false;
  }
  if (command === 'app-action' && third === 'help') {
    const {config} = await view(await target(args, file));
    await withManifest(config, manifest => appCommand(['app-action', second!, 'help', '-f', manifest], reenter));
    return true;
  }
  const flag = words.findIndex(w => w === '-f' || w === '--file');
  if (['get', 'describe'].includes(command) && flag === 1 && words.length === 3) {
    await fromFile(await target(args, file), command, words[2]!);
    return true;
  }
  if (operation && ['get', 'describe'].includes(operation.verb) && ['app', 'pod', 'domain', 'extension', 'vm'].includes(operation.resource)) {
    const request = parseResource([...words, '-f', 'server.json'])!;
    await inspect(await target(args, file), request.resource, request.name);
    return true;
  }
  if (operation?.verb === 'logs' && ['app', 'pod', 'extension', 'vm'].includes(operation.resource)) {
    const request = parseResource([...words, '-f', 'server.json'])!;
    await logs(await target(args, file), request);
    return true;
  }
  throw refuse(command === 'app-action' ? `app NAME ${third}` : commandLabel(args));
}
