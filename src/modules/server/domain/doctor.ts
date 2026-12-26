import { z } from 'zod';

// What `2srv doctor` and the weekly digest report. The probe on the VM
// (infrastructure/doctor-probe.ts) decides every finding; this side only checks
// the shape and merges findings that need no VM, such as App-file advisories.
export type Severity = 'critical' | 'warning' | 'info';
// `id` is stable and names the kind of problem; `subject` says which one.
// `fix` is a command or a docs path. `firingSince`: an alert repeats this.
export interface Finding { id: string; severity: Severity; subject: string; summary: string; fix: string; firingSince?: string }
// `checked` lists the checks that looked at everything they were asked to; a
// check that could not is in `unchecked`, and an absent part is in neither.
export interface DoctorReport { server: string; checkedAt: string; healthy: boolean; checked: string[];
  findings: Finding[]; unchecked: { id: string; reason: string }[] }

const rank: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };
const finding = z.object({
  id: z.string(), severity: z.enum(['critical', 'warning', 'info']), subject: z.string(),
  summary: z.string(), fix: z.string(), firingSince: z.string().optional(),
}).strict();
export const reportSchema: z.ZodType<DoctorReport> = z.object({
  server: z.string(), checkedAt: z.string(), healthy: z.boolean(), checked: z.array(z.string()),
  findings: z.array(finding), unchecked: z.array(z.object({ id: z.string(), reason: z.string() }).strict()),
}).strict();

const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
// The order of the probe: severity, then id, then subject. Info findings do not
// make a server unhealthy; anything that could not be checked does.
export function withFindings(report: DoctorReport, extra: Finding[]): DoctorReport {
  const findings = [...report.findings, ...extra]
    .sort((a, b) => rank[a.severity] - rank[b.severity] || order(a.id, b.id) || order(a.subject, b.subject));
  return { ...report, findings, healthy: !report.unchecked.length && findings.every(f => f.severity === 'info') };
}
