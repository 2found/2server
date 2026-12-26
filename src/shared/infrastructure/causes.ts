// The real cause of a failed tool: a stable code, a sentence and what to try.
// Causes are matched on the raw stderr; only its redacted tail is ever printed.
import type { CliErrorOptions } from '../domain/errors';
import { exitCodes,type Code } from '../domain/codes';
import { failureTail,hiddenLogLines,redact } from './redact';

export interface Cause { code: Code; message: string; options: CliErrorOptions }

const cause = (code: Code, message: string, options: CliErrorOptions = {}): Cause =>
  ({code, message, options: {exit: exitCodes[code], ...options}});

const line = (stderr: string, pattern: RegExp) =>
  redact(stderr.split('\n').find(l => pattern.test(l))?.trim() ?? '').slice(0, 300);

const unreachable = /Connection timed out|Operation timed out|Connection refused|No route to host|Network is unreachable|Could not resolve hostname|Connection closed|Connection reset|port \d+:/i;
const cloudLogin = /Reauthentication (failed|required)|gcloud auth login|do not currently have an active account|does not have any valid credentials|problem refreshing your current auth tokens|Unable to locate credentials|ExpiredToken|security token included in the request is (expired|invalid)/i;
const noSudo = /sudo: (a password is required|a terminal is required|no password was provided)/;
export const unhealthyHint = 'Check the port, the health path and what the image needs to start: Apps run without Linux capabilities (docs/source-config.md).';
const unhealthy = /failed (its )?health check|did not become healthy|is unhealthy/i;

// `user@host` of an ssh command, or the instance of `gcloud compute ssh`.
function target(args: string[]): {user?: string; host: string} {
  if (args[1] === 'compute' && args[2] === 'ssh') return {host: args[3] ?? 'the VM'};
  const found = args.find(a => /^[^\s@-][^\s@]*@[^\s@]+$/.test(a));
  if (!found) return {host: 'the VM'};
  const [user, host] = found.split('@') as [string, string];
  return {user, host};
}

// The first `Error:` block, without Terraform's box drawing.
function terraformError(stderr: string): string | undefined {
  const raw = stderr.replace(/\x1b\[[0-9;]*m/g, '').split('\n');
  const lines = raw.map(l => l.replace(/^\s*[│╷╵]\s?/, '').trimEnd());
  const start = lines.findIndex(l => l.startsWith('Error:'));
  if (start < 0) return undefined;
  let end = start + 1;
  while (end < lines.length && !lines[end]!.startsWith('Error:') && !/^\s*[╷╵]/.test(raw[end]!)) end++;
  return failureTail(lines.slice(start, end).filter(l => l.trim()).join('\n'));
}

export function failureCause(args: string[], exit: number, stderr: string): Cause {
  const program = args[0]!.split('/').at(-1)!;
  const tool = program === 'env' ? args.find((a, i) => i && !a.includes('='))! : program;
  const viaSsh = tool === 'ssh' || (tool === 'gcloud' && args[1] === 'compute' && args[2] === 'ssh');
  const {user, host} = target(args);
  const at = user ? `${user}@${host}` : host;
  // A read key behind IAP: gcloud runs inside ssh, and says why on its own line.
  const tunneled = tool === 'ssh' && args.some(a => a.startsWith('ProxyCommand=gcloud compute start-iap-tunnel '));
  const gcloudSaid = /^ERROR: \(gcloud\./m.test(stderr);
  const tail = failureTail(stderr);
  if (viaSsh && noSudo.test(stderr))
    return cause('E_SUDO', `${user ?? 'the SSH user'} has no passwordless sudo on ${host}: ${line(stderr, noSudo)}`,
      {hint: 'Grant passwordless sudo to the SSH user.'});
  // Over `gcloud compute ssh` the VM's own output is here too; only gcloud's
  // error line says the operator's login is what failed.
  if ((tool === 'gcloud' || tool === 'aws' || tunneled) && cloudLogin.test(stderr) && (!viaSsh || gcloudSaid)) {
    const login = tool === 'aws' ? 'aws' : 'gcloud';
    return cause('E_CLOUD_AUTH', `${login} is not logged in: ${line(stderr, cloudLogin)}`,
      {hint: login === 'gcloud' ? 'Run gcloud auth login, then run the command again.' : 'Refresh the AWS credentials, then run the command again.'});
  }
  if (tunneled && exit === 255 && gcloudSaid) {
    const said = redact(stderr.slice(stderr.search(/^ERROR: \(gcloud\./m)).split('\n').slice(0, 3).map(l => l.trim()).filter(Boolean).join(' ')).slice(0, 400);
    return cause('E_SSH_UNREACHABLE', `the IAP tunnel to ${host} failed: ${said}`,
      {hint: 'The gcloud account needs the role roles/iap.tunnelResourceAccessor on this VM; check the instance, project and zone of the connection file.'});
  }
  // ssh exits 255 for its own failures; a script on the VM that prints
  // "Connection refused" exits with its own code.
  if (viaSsh && exit === 255) {
    if (/Permission denied \((publickey|password|keyboard-interactive)/.test(stderr))
      return cause('E_SSH_AUTH', `${at} refused the key: ${line(stderr, /Permission denied/).replace(/^.*?(Permission denied)/, '$1')}`,
        {hint: 'Check --identity or your ssh-agent.'});
    if (/Host key verification failed/.test(stderr))
      return cause('E_SSH_HOST_KEY', `${at}: Host key verification failed`,
        {hint: tunneled ? 'Put the line that 2srv server access show NAME prints into ~/.ssh/known_hosts; after a server move it is a new one.'
          : 'Connect once with ssh, check the host key fingerprint, then run the command again.'});
    return cause('E_SSH_UNREACHABLE', `cannot reach ${at}${unreachable.test(stderr) ? `: ${line(stderr, unreachable)}` : tail ? `:\n${tail}` : ''}`,
      {hint: 'Check the address, port, firewall and that the VM is running.', retryable: true});
  }
  if (tool === 'terraform') {
    const block = terraformError(stderr);
    if (block) return cause('E_TERRAFORM', block, {step: 'terraform'});
  }
  if (viaSsh && unhealthy.test(stderr)) {
    const hidden = hiddenLogLines(tail);
    return cause('E_ROLLOUT_UNHEALTHY', tail, {hint: unhealthyHint, ...(hidden ? {details: {hiddenLogLines: hidden}} : {})});
  }
  const code: Code = tool === 'terraform' ? 'E_TERRAFORM' : 'E_FAILED';
  return cause(code, `${tool} failed (exit ${exit})${tail ? `:\n${tail}` : ' and printed no error'}`);
}

const transport = new Set<string>(['E_SSH_AUTH', 'E_SSH_HOST_KEY', 'E_SSH_UNREACHABLE', 'E_SUDO', 'E_CLOUD_AUTH']);
// A wrapper that adds its own sentence keeps these as they are: the cause is
// how this machine reaches the VM, not what was being done there.
export const isTransportError = (error: unknown): boolean => transport.has((error as {code?: string} | undefined)?.code ?? '');
