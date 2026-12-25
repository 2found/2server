import { CliError,type CliErrorOptions,type ExitCode } from '../domain/errors';
import type { CommandResult } from './result';

// An error whose text output is a report of its own: `out` goes to stdout and
// `err` replaces the default `CODE: message` and hint on stderr.
export class ReportedError extends CliError {
  constructor(code: string, message: string, options: CliErrorOptions, readonly report: {out?: string[]; err?: string[]}) {
    super(code, message, options);
  }
}

const schema = '2server.cli/v1';
let json = false, server: string | undefined;
export function setJson(on: boolean): void { json = on; }
// Names the server in envelopes, for errors raised after it is known.
export function setServer(name?: string): void { server = name; }
export function progress(line: string): void { console.error(line); }

// With --json, stdout carries exactly this one object.
export function emit(result: CommandResult): void {
  if (!json) { for (const line of result.lines) console.log(line); return; }
  console.log(JSON.stringify({schema, ok: true, command: result.command, server: result.server ?? server,
    data: result.data ?? null, warnings: result.warnings ?? []}));
}

export function emitError(command: string, error: unknown): ExitCode {
  const known = error instanceof CliError ? error : undefined;
  const message = error instanceof Error ? error.message : 'Operation failed';
  const {exit = 1, hint, retryable = false, step, details} = known?.options ?? {};
  if (json) {
    console.log(JSON.stringify({schema, ok: false, command, server, warnings: [],
      error: {code: known?.code ?? 'E_FAILED', message, hint, retryable, step, details}}));
    return exit;
  }
  const report = error instanceof ReportedError ? error.report : {};
  for (const line of report.out ?? []) console.log(line);
  // A plain error prints only its message, as it did before coded errors.
  for (const line of report.err ?? (known ? [`${known.code}: ${message}`, ...(hint ? [hint] : [])] : [message])) console.error(line);
  return exit;
}
