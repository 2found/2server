// `2srv doctor`: what is wrong on the server and how to fix it. Changes nothing.
import { resolve } from 'node:path';
import { isJson, progress } from '../../../shared/cli/output';
import type { CommandResult } from '../../../shared/cli/result';
import { accessCheck, programFiles } from '../../access/infrastructure/program';
import { extensionDoctorChecks } from '../../extensions/application/contributions';
import { coded, usageError } from '../../../shared/domain/codes';
import { invalidFile } from '../../../shared/infrastructure/operator-file';
import { quote } from '../../../shared/infrastructure/process';
import { readData } from '../../../shared/infrastructure/serialization';
import { connectedSsh, connectionFlags } from '../../cluster/cli/connection';
import type { Config } from '../../config/application/config';
import { controlOperations } from '../../control/application/operations';
import { documentAdvisories } from '../../source/application/advisories';
import { parseDocument } from '../../source/application/documents';
import { diagnose, DOCTOR_VM_SECONDS } from '../application/doctor';
import { type DoctorReport, type Finding, withFindings } from '../domain/doctor';

const synopsis = '2srv doctor [--ssh user@host | --connection FILE] [-f APP_FILE] [--json]';
const usage = (message: string) => usageError(message, synopsis);

export const doctorOperations = {
  // Above the limit on the VM, so that one answers first.
  deadlineMs: (DOCTOR_VM_SECONDS + 60) * 1000,
  watching: () => !isJson() && !!process.stderr.isTTY,
};

function parse(args: string[]): Record<string, string> {
  const found: Record<string, string> = {};
  let named = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i] === '--file' ? '-f' : args[i]!;
    // Connection options may stand before the command word.
    if (flag === 'doctor' && !named) { named = true; continue; }
    if (flag === '--apply') throw usage('doctor changes nothing and has no --apply');
    if (flag !== '-f' && !connectionFlags.includes(flag)) throw usage(flag.startsWith('-') ? `unknown option ${flag}` : 'unexpected argument');
    if (found[flag]) throw usage(`${flag} is given twice`);
    const value = args[++i];
    if (!value || value.startsWith('-')) throw usage(`${flag} needs a value`);
    found[flag] = value;
  }
  return found;
}

// What `plan` would advise about the file, as findings.
async function fileFindings(file: string): Promise<Finding[]> {
  let document: ReturnType<typeof parseDocument>;
  try { document = parseDocument(await readData(resolve(file))); }
  catch (error) { throw invalidFile(file, error); }
  const shown = /^[\w./-]+$/.test(file) ? file : quote(file);
  return documentAdvisories(document).map(summary => ({id: 'app-file', severity: 'warning', subject: document.metadata.name, summary,
    fix: `edit ${shown}, then 2srv deploy -f ${shown} --apply`}));
}

// The transport ends a dead connection, not a silent one (a stuck gcloud or
// channel), so the command sets the last limit itself.
async function bounded<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // The ssh child still holds the process open: leave once the error is out.
      setTimeout(() => process.exit(), 500).unref();
      reject(coded('E_SSH_UNREACHABLE', 'The VM did not answer in time', {retryable: true}));
    }, doctorOperations.deadlineMs);
  });
  try { return await Promise.race([work, late]); }
  finally { clearTimeout(timer); }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

// Prometheus restarts the count when monitoring is redeployed, hence "at least".
function firing(since: string, now: string): string {
  const seconds = (Date.parse(now) - Date.parse(since)) / 1000;
  for (const [size, unit] of [[86400, 'day'], [3600, 'hour'], [60, 'minute']] as const)
    if (seconds >= size) return `alert firing for at least ${plural(Math.floor(seconds / size), unit)}`;
  return 'alert firing';
}

export function reportLines(report: DoctorReport): string[] {
  const lines = report.findings.flatMap(f => [
    `${f.severity.padEnd(9)}${f.subject}: ${f.summary}${f.firingSince ? ` (${firing(f.firingSince, report.checkedAt)})` : ''}`,
    `${' '.repeat(9)}fix: ${f.fix}`,
  ]);
  if (report.unchecked.length) lines.push('Not checked:', ...report.unchecked.map(u => `  ${u.id}: ${u.reason}`));
  const count = (severity: Finding['severity']) => report.findings.filter(f => f.severity === severity).length;
  const critical = count('critical'), warnings = count('warning'), info = count('info');
  const counts = [critical && `${critical} critical`, warnings && plural(warnings, 'warning'), info && `${info} info`,
    report.unchecked.length && `${report.unchecked.length} not checked`].filter(Boolean).join(', ');
  lines.push(report.healthy ? `${report.server} is healthy: ${plural(report.checked.length, 'check')}, ${info ? `${info} info` : 'nothing to fix'}.`
    : `${report.server} needs attention: ${counts}.`);
  return lines;
}

// The probe of an operator connection; it also says when the read program is old.
async function operatorProbe(ssh: Config['ssh']): Promise<DoctorReport> {
  const {digest} = await programFiles();
  return diagnose({ssh} as Config, controlOperations.remote, [...extensionDoctorChecks(), accessCheck(digest)]);
}

export async function doctorCommand(args: string[], probe = operatorProbe): Promise<CommandResult> {
  // Arguments and the file are checked before anything connects.
  const found = parse(args);
  const fromFile = found['-f'] ? await fileFindings(found['-f']) : [];
  const ssh = await connectedSsh(found, usage);
  if (doctorOperations.watching()) progress('Checking the server; this can take a minute or two…');
  const report = withFindings(await bounded(probe(ssh)), fromFile);
  return {command: 'doctor', server: report.server, data: report, lines: reportLines(report)};
}
