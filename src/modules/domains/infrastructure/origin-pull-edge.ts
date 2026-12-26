// What the live edge release requires of clients, and how it is widened.
import { quote,remote } from "../../../shared/infrastructure/process";
import type { Config } from "../../config/application/config";
import type { PullFiles } from "../domain/origin-pull";
import { activateScript,edgeRoot,pullBundle,upload } from "./edge";
import { splitCertificates } from "./origin-pull-pki";

export interface ProtectedSite { name: string; hosts: string[]; cas: string[] }

export function readProtectedScript(c: Config) {
  return `set -euo pipefail
cd ${edgeRoot}
test "$(cat owner)" = ${quote(c.name)}
# A held site requires it too, now or once maintenance ends.
for f in current/sites/*.caddy; do
  [ -f "$f" ] || continue
  n=$(basename "$f" .caddy)
  if grep -qs '^      mode require_and_verify$' "$f" "current/live/$n.caddy"; then
    printf '%s|%s|' "$n" "$(head -n1 "$f")"
    { cat "current/tls/$n/client-ca.pem" 2>/dev/null || true; } | base64 | tr -d '\\n'
    echo
  fi
done
`;
}
// The truth about what the origin demands: read it, never infer it from state.
export async function readProtected(c: Config): Promise<ProtectedSite[]> {
  return (await remote(c, readProtectedScript(c))).split("\n").filter((line) => line.includes("|")).map((line) => {
    const [name, hosts, cas] = line.split("|");
    return {
      name: name!,
      hosts: hosts!.replace(/\{\s*$/, "").split(/[,\s]+/).filter(Boolean),
      cas: splitCertificates(Buffer.from(cas ?? "", "base64").toString()),
    };
  });
}
// A release that changes only what these sites trust and present in probes;
// every site file stays. Returns its name for rollbackDomains.
export async function publishTrust(c: Config, sites: (PullFiles & { name: string })[]) {
  const release = crypto.randomUUID();
  const files: Record<string, string> = { "sites/.keep": "", "domains.json": "[]" };
  for (const site of sites) Object.assign(files, pullBundle(site.name, site));
  await upload(c, files, `${edgeRoot}/releases/${release}`);
  await remote(c, activateScript(c, release, true));
  return release;
}
