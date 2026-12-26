import { quote } from "../../../shared/infrastructure/process";
import type { Config } from "../../config/application/config";
import { type AuditReport,hardenedChecks,hardeningScript,parseAudit,securityAuditScript } from "../infrastructure/hardening";
import { installMetadataPolicy,policyStateScript,readPolicyState,type PolicyState } from "../infrastructure/security";

type Remote = (c: Config, script: string) => Promise<string>;

// Only a VM 2server set up (and, with a manifest, the same server) is audited
// or changed; a foreign host is never hardened by a mistyped connection.
export function ownerGuard(name?: string) {
  return name
    ? `test "$(cat /opt/2server/edge/owner 2>/dev/null)" = ${quote(name)} || { echo 'VM is not owned by this server manifest' >&2; exit 1; }`
    : `test -s /opt/2server/edge/owner || { echo 'VM is not managed by 2server' >&2; exit 1; }`;
}

export type HardenResult = {
  applied: boolean;
  report: AuditReport;
  // Failing checks --apply would fix, and findings it never changes.
  fixable: string[];
  reportOnly: string[];
  // The programs on the VM that keep workload networks (metadata, isolated Apps).
  networkPrograms: PolicyState;
};

function result(applied: boolean, text: string): HardenResult {
  const report = parseAudit(text), networkPrograms = readPolicyState(text);
  const reportOnly = [
    ...report.failing.filter((c) => !hardenedChecks.test(c)),
    ...(report.rebootRequired ? ["reboot required"] : []),
    ...Object.entries(report.updatesPending).filter(([, n]) => n > 0).map(([kind, n]) => `${n} ${kind} update(s) pending`),
    ...report.publicListeners.map((p) => `public listener ${p}`),
    ...report.containerRisks.map((r) => `container ${r.container}: ${r.risk}`),
  ];
  const fixable = [...report.failing.filter((c) => hardenedChecks.test(c)), ...(networkPrograms === "outdated" ? ["network programs"] : [])];
  return { applied, report, fixable, reportOnly, networkPrograms };
}

export async function hardenServer(c: Config, apply: boolean, remote: Remote, owner?: string, install = installMetadataPolicy): Promise<HardenResult> {
  const guard = ownerGuard(owner), policy = await policyStateScript();
  const audit = () => remote(c, `${guard}\n${policy}\n${securityAuditScript()}`);
  if (apply) {
    await remote(c, `${guard}\n${hardeningScript(c.ssh)}`);
    // Only what the server already runs is brought up to date: a first install
    // closes the metadata address to Apps that never declared they need it.
    if (readPolicyState(await remote(c, `${guard}\n${policy}`)) === "outdated") await install(c);
  }
  return result(apply, await audit());
}
