// `2srv server access add|show|list|remove|refresh`, with an operator connection.
import { connectionOptions,options } from '../../../shared/cli/control-options';
import type { CommandResult } from '../../../shared/cli/result';
import { setServer } from '../../../shared/cli/output';
import { coded,didYouMean,usageError } from '../../../shared/domain/codes';
import { tracked } from '../../../shared/infrastructure/interrupt';
import type { Config } from '../../config/application/config';
import { connection } from '../../control/infrastructure/connection';
import { findConnection } from '../../control/infrastructure/files';
import { changeAccess,listAccess } from '../application/manage';
import { handOver } from '../domain/connection';
import { fingerprint,parseKeyName,parsePublicKey,type PublicKey } from '../domain/public-key';

const verbs = ['add', 'show', 'list', 'remove', 'refresh'];
const may = 'doctor, get, describe, logs and history';

async function publicKey(file: string): Promise<PublicKey> {
  const handle = Bun.file(file);
  if (!await handle.exists()) throw usageError(`No public key file at ${file}`);
  // A large file is not a key; its contents are never quoted either way.
  return parsePublicKey(await handle.slice(0, 16384).text());
}

export async function accessCommand(args: string[]): Promise<CommandResult> {
  tracked();
  const {opts, rest} = connectionOptions(args);
  const [verb = '', ...tail] = rest;
  if (!verbs.includes(verb)) throw usageError(`Use server access ${didYouMean(verb || '(nothing)', verbs)}`, '2srv server access <add|show|list|remove|refresh>');
  const command = `server access ${verb}`;
  const named = ['add', 'show', 'remove'].includes(verb);
  const name = named ? parseKeyName(tail[0]) : undefined;
  const o = options(tail.slice(named ? 1 : 0), verb === 'add' ? ['--public-key', '--apply'] : verb === 'list' || verb === 'show' ? [] : ['--apply']);
  if (verb === 'add' && !o['--public-key']) throw usageError('server access add requires --public-key FILE', `ssh-keygen -t ed25519 -f ./${name}, then pass ./${name}.pub`);
  const key = verb === 'add' ? await publicKey(o['--public-key']!) : undefined;
  if (!Object.keys(opts).length) {
    const saved = await findConnection();
    if (!saved) throw coded('E_NOT_CONNECTED', 'No VM connection; use --ssh or --connection FILE');
    opts['--connection'] = saved;
  }
  const c = {ssh: await connection(opts)} as Config;
  const found = await listAccess(c);
  setServer(found.server);
  const warnings: string[] = [];
  const result = (data: Record<string, unknown>, lines: string[]) => ({command, server: found.server, data, lines, warnings});
  const outdated = 'The read-only program on the server is from another release: 2srv server access refresh --apply';

  if (verb === 'list') {
    if (found.outdated) warnings.push(outdated);
    const rows = [['NAME', 'TYPE', 'FINGERPRINT', 'ADDED'], ...found.keys.map(k => [k.name, k.type, k.fingerprint, k.addedAt])];
    const widths = rows[0]!.map((_, i) => Math.max(...rows.map(row => row[i]!.length)));
    return result({keys: found.keys, outdated: found.outdated}, [
      ...(found.keys.length ? rows.map(row => row.map((cell, i) => cell.padEnd(widths[i]!)).join('  ').trimEnd()) : ['No read-only keys.']),
      ...warnings.map(w => `warning: ${w}`)]);
  }

  const exists = found.keys.some(k => k.name === name);
  if (verb === 'add' && exists) throw usageError(`A read key ${name} exists`, `2srv server access remove ${name} --apply`);
  if ((verb === 'remove' || verb === 'show') && !exists) throw usageError(`No read key ${didYouMean(name!, found.keys.map(k => k.name))}`, '2srv server access list');

  // The same block for `add` and `show`, from the connection and the server's key.
  const connectionLines = (hostKey: string | undefined) => {
    const {file, knownHosts, notes, role, warnings: more} = handOver(c.ssh, found.originIp, hostKey);
    warnings.push(...more);
    return {data: {connection: file, ...(knownHosts ? {knownHosts} : {}), ...(role ? {role} : {})}, lines: [
      'Save this as a connection file for the key holder:',
      ...file.trimEnd().split('\n').map(line => `  ${line}`),
      ...(knownHosts ? ['', 'and this line in their ~/.ssh/known_hosts:', `  ${knownHosts}`] : []),
      ...(notes.length ? ['', ...notes] : []),
      '',
      'Then they run: 2srv connect --connection FILE',
      ...warnings.map(w => `warning: ${w}`),
    ]};
  };
  if (verb === 'show') {
    const {data, lines} = connectionLines(found.hostKey);
    return result({name, ...data}, lines);
  }

  if (!o['--apply']) {
    const what = verb === 'add' ? `Add read key ${name} (${key!.type} ${await fingerprint(key!)}) to ${found.server}. Its holder can run ${may}, and nothing else.`
      : verb === 'remove' ? `Remove read key ${name} from ${found.server} and end the open read sessions.`
      : `Put this release's read-only program on ${found.server}.`;
    return result({applied: false, ...(name ? {name} : {})}, [what, 'Pass --apply to do it.']);
  }

  const change = verb === 'add' ? {action: 'add' as const, name: name!, key: key!}
    : verb === 'remove' ? {action: 'remove' as const, name: name!} : {action: 'refresh' as const};
  const {hostKey} = await changeAccess(c, found.server, change);
  if (verb === 'remove') return result({applied: true, name}, [`Removed read key ${name}; it can no longer log in.`]);
  if (verb === 'refresh') return result({applied: true}, ['The read-only program on the server is current.']);

  const print = await fingerprint(key!);
  const {data, lines} = connectionLines(hostKey);
  return result({applied: true, name, fingerprint: print, ...data},
    [`Added read key ${name} (${print}). Its holder can run ${may}.`, '', ...lines]);
}
