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
let json = false, server: string | undefined, revision: string | undefined;
// The one writer of stdout while --json captures console.log.
let toStdout: ((line: string) => void) | undefined;
let data: unknown, emitted = false;
const captured: string[] = [], warnings: string[] = [];
// Fields that go beside what a command printed.
let beside: Record<string, unknown> | undefined;
const write = (line: string) => (toStdout ?? console.log)(line);

export function setJson(on: boolean): void { json = on; }
export function isJson(): boolean { return json; }
// Names the server in envelopes, for errors raised after it is known.
export function setServer(name?: string): void { server = name; }
export function setRevision(value?: string): void { revision = value; }
export function sessionRevision(): string | undefined { return revision; }
export function progress(line: string): void { console.error(line); }

const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
// What a command that prints its text as it goes returns in the envelope.
// Objects merge, so a command can add fields as it learns them.
export function report(value: unknown): void {
  data = plain(data) && plain(value) ? {...data, ...value} : value;
}

export function annotate(fields: Record<string, unknown>): void { beside = {...beside, ...fields}; }

export function reportDefault(value: unknown): void {
  if (data === undefined) data = value;
}

// With --json, console.log is prose: it goes to stderr and is kept for
// `data.output`. Returns the restore.
export function captureProse(): () => void {
  const {log, info, warn} = console;
  data = undefined; beside = undefined; emitted = false; captured.length = 0; warnings.length = 0;
  toStdout = line => log(line);
  const prose = (...parts: unknown[]) => { const line = parts.map(String).join(' '); captured.push(line); console.error(line); };
  console.log = prose;
  console.info = prose;
  console.warn = (...parts: unknown[]) => { const line = parts.map(String).join(' '); warnings.push(line); console.error(line); };
  return () => { Object.assign(console, {log, info, warn}); toStdout = undefined; };
}

// With --json, stdout carries exactly this one object.
export function emit(result: CommandResult): void {
  if (!json) { for (const line of result.lines) write(line); return; }
  emitted = true;
  write(JSON.stringify({schema, ok: true, command: result.command, server: result.server ?? server,
    data: result.data ?? null, warnings: [...warnings, ...result.warnings ?? []]}));
}

function capturedOutput(): {output: unknown} | null {
  const text = captured.join('\n').trim();
  if (!text) return null;
  try { return {output: JSON.parse(text)}; } catch { return {output: text}; }
}
// The envelope of a command that printed instead of returning a result.
export function emitReported(command: string): void {
  if (!json || emitted) return;
  const printed = beside ? {output: '', ...capturedOutput(), ...beside} : capturedOutput();
  emit({command, data: data ?? printed, lines: []});
}

export function emitError(command: string, error: unknown): ExitCode {
  const known = error instanceof CliError ? error : undefined;
  const message = error instanceof Error ? error.message : 'Operation failed';
  const {exit = 1, hint, retryable = false, step, details} = known?.options ?? {};
  if (json) {
    write(JSON.stringify({schema, ok: false, command, server, warnings: [...warnings],
      error: {code: known?.code ?? 'E_FAILED', message, hint, retryable, step, details}}));
    return exit;
  }
  const report = error instanceof ReportedError ? error.report : {};
  for (const line of report.out ?? []) console.log(line);
  // A plain error prints only its message, as it did before coded errors.
  for (const line of report.err ?? (known ? [`${known.code}: ${message}`, ...(hint ? [hint] : [])] : [message])) console.error(line);
  return exit;
}
