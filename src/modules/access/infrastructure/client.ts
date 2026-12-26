// One request to the read-only program over SSH. The VM runs it whatever command
// is sent, so the command only says what was meant.
import { CliError } from '../../../shared/domain/errors';
import { coded } from '../../../shared/domain/codes';
import { CommandError,iapOf,ssh } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import { answerSchema,protocol,type ReadRequest } from '../domain/protocol';

export const accessOperations = {ssh, sleep: (ms: number) => Bun.sleep(ms), which: (program: string) => Bun.which(program, {PATH: process.env.PATH ?? ''})};

// Two reads run at a time: a busy server is asked again for this long.
const busyWaits = [200, 500, 1000, 2000, 3000, 3000];

function failure(code: string, message: string): CliError {
  if (code === 'moved') return coded('E_SERVER_MOVED', message);
  if (code === 'usage' || code === 'not_found') return coded('E_USAGE', message);
  return coded('E_FAILED', message, code === 'busy' ? {retryable: true} : {});
}

export async function ask(target: Config['ssh'], request: ReadRequest): Promise<{data: unknown; digest: string}> {
  const line = `${JSON.stringify(request)}\n`;
  // Without it ssh only says that the connection closed.
  if (iapOf(target) && !accessOperations.which('gcloud'))
    throw coded('E_SSH_UNREACHABLE', 'This connection reaches the server through GCP IAP, and gcloud is not installed here',
      {hint: 'Install the Google Cloud CLI, log in with gcloud auth login (or a service account), and run the command again'});
  for (let attempt = 0; ; attempt++) {
    let output: string;
    try { output = await accessOperations.ssh({ssh: target} as Config, protocol, line); }
    catch (error) {
      // sudo refuses the forced command of a key that was removed.
      if (error instanceof CommandError && error.code === 'E_SUDO')
        throw coded('E_SUDO', 'The VM refused this key: it has no read access any more', {hint: 'Ask the operator to run 2srv server access add'});
      throw error;
    }
    const answer = output.split('\n').reverse().find(row => row.startsWith(`${protocol} `));
    let parsed: ReturnType<typeof answerSchema.parse>;
    try { parsed = answerSchema.parse(JSON.parse(answer!.slice(answer!.indexOf(' ', protocol.length + 1) + 1))); }
    catch {
      // No quote: what came back is whatever that login printed.
      throw coded('E_FAILED', 'The VM did not answer as the read-only program', {hint: 'A connection with `access: read` must use the two-read user and a key added with 2srv server access add'});
    }
    if (parsed.ok) return {data: parsed.data, digest: parsed.digest};
    if (parsed.error.code !== 'busy' || attempt >= busyWaits.length) throw failure(parsed.error.code, parsed.error.message);
    await accessOperations.sleep(busyWaits[attempt]!);
  }
}
