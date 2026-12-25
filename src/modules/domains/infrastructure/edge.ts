import { chmod,mkdir,mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostReachable } from "../../../shared/infrastructure/probe";
import { quote,remote,run,ssh } from "../../../shared/infrastructure/process";
import type { Config } from "../../config/application/config";
import type { AuthMap } from "../../extensions/domain/types";
import { renderSite } from "./render";
import { probePath } from '../domain/schema';
import { coded } from '../../../shared/domain/codes';
export const edgeRoot = "/opt/2server/edge";
export async function preflightEdge(c: Config, checkRetirement = true) {
  const previous = await remote(
    c,
    `if [ -f ${edgeRoot}/current/domains.json ]; then cat ${edgeRoot}/current/domains.json; else printf '[]'; fi`,
  );
  const oldHosts = JSON.parse(previous) as string[];
  const hosts = new Set(c.domains.flatMap((d) => d.hosts));
  if (checkRetirement && oldHosts.some((h) => !hosts.has(h)))
    throw new Error(
      "Removing a published hostname requires explicit DNS retirement first; retain existing domains in this manifest",
    );
  return remote(
    c,
    `set -euo pipefail
command -v flock >/dev/null
command -v docker >/dev/null
docker inspect ${quote(c.edge.container)} >/dev/null
docker exec ${quote(c.edge.container)} sh -ec 'test -d /etc/2server/apps && test -d /etc/2server/current/sites'
test -f ${edgeRoot}/owner
test "$(cat ${edgeRoot}/owner)" = ${quote(c.name)}
docker exec ${quote(c.edge.container)} grep -F '/etc/2server/current/sites/*.caddy' ${quote(c.edge.configPath)} >/dev/null
`,
  );
}
// Maintenance keeps the published site in live/<name>.caddy and serves a 503
// site in its place. The held site is also appended as comments, so the guards
// that grep sites/ for upstreams (retire, purge, proxy removal) still see it.
export const holdFunction = `two_hold() {
  (umask 077; { head -n1 "$1/live/$2.caddy"; cat "$1/maintenance/$2.caddy"; printf '# Published site, held while maintenance is on:\\n'; sed 's/^/# /' "$1/live/$2.caddy"; } > "$1/sites/$2.caddy")
}`;
// Points `current` at a release, validates and reloads; `$old` is restored on
// failure. Runs under the edge lock, in the edge root.
export function switchScript(c: Config, release: string) {
  return `rm -f current.next current.restore
restore() {
  ln -s "$old" current.restore
  mv -Tf current.restore current
}
trap 'restore' ERR
ln -s ${quote(`releases/${release}`)} current.next
mv -Tf current.next current
docker exec ${quote(c.edge.container)} caddy validate --config ${quote(c.edge.configPath)} >/dev/null
docker exec ${quote(c.edge.container)} caddy reload --config ${quote(c.edge.configPath)} >/dev/null
trap - ERR
printf '%s\\n' "$old" > previous`;
}
// Payloads travel over SSH stdin. No private key or secret appears in argv.
export async function upload(
  c: Config,
  files: Record<string, string>,
  target: string,
) {
  const temp = await mkdtemp(join(tmpdir(), "2server-"));
  try {
    for (const [path, value] of Object.entries(files)) {
      if (path.startsWith("/") || path.split("/").includes(".."))
        throw new Error("Invalid bundle path");
      const full = join(temp, path);
      await mkdir(join(full, ".."), { recursive: true, mode: 0o700 });
      await Bun.write(full, value, { mode: 0o600 });
      await chmod(full, 0o600);
    }
    await run([
      "env",
      "COPYFILE_DISABLE=1",
      "tar",
      "-czf",
      join(temp, "bundle.tgz"),
      "-C",
      temp,
      ...Object.keys(files),
    ]);
    const bytes = new Uint8Array(
      await Bun.file(join(temp, "bundle.tgz")).arrayBuffer(),
    );
    await ssh(
      c,
      `sudo -n bash -c ${quote(`set -euo pipefail; umask 077; mkdir -p ${quote(target)}; tar -xzf - -C ${quote(target)} --no-same-owner`)}`,
      bytes,
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
export function activateScript(c: Config, release: string, merge = false) {
  return `set -euo pipefail
exec 9>/var/lock/2server-edge.lock
flock -w 120 9
cd ${edgeRoot}
test "$(cat owner)" = ${quote(c.name)}
old=$(readlink current)
if [ -f current/maintenance.json ]; then
  # A held domain stays held: its new site goes to live/.
  ${holdFunction}
  new=releases/${release}
  mkdir -p "$new/sites" "$new/live"
  cp -a current/maintenance current/maintenance.json "$new/"
  for held in current/live/*.caddy; do
    [ -f "$held" ] || continue
    n=$(basename "$held" .caddy)
    if [ -f "$new/sites/$n.caddy" ]; then
      mv "$new/sites/$n.caddy" "$new/live/$n.caddy"
      two_hold "$new" "$n"
    fi
  done
fi
${
  merge
    ? `# Merge under the host lock so extension-only changes retain every live site.
combined=$(mktemp -d releases/.merge.XXXXXX)
trap 'rm -rf "$combined"' ERR
cp -a current/. "$combined/"
cp -a releases/${release}/. "$combined/"
{ if [ -f current/domains.json ]; then cat current/domains.json; else printf '[]'; fi; cat releases/${release}/domains.json; } | jq -s 'add | unique' > "$combined/domains.json"
cp -a "$combined"/. releases/${release}/
rm -rf "$combined"
trap - ERR
`
    : ""
}
${switchScript(c, release)}
printf '%s\\n' ${quote(release)}
`;
}
export async function installDomains(
  c: Config,
  pairs: Record<string, { cert: string; key: string }>,
  auth: AuthMap = {},
  merge = false,
) {
  const release = crypto.randomUUID();
  const files: Record<string, string> = {};
  for (const d of c.domains) {
    files[`sites/${d.name}.caddy`] = renderSite(d, auth[d.name]);
    files[`tls/${d.name}/cert.pem`] = pairs[d.name].cert;
    files[`tls/${d.name}/key.pem`] = pairs[d.name].key;
  }
  files["sites/.keep"] = "";
  files["domains.json"] = JSON.stringify(c.domains.flatMap((d) => d.hosts));
  await upload(c, files, `${edgeRoot}/releases/${release}`);
  await remote(c, activateScript(c, release, merge));
  return release;
}
export function originProbeScript(
  c: Config,
  host: string,
  path: string,
  expected: string,
  authorization?: string,
) {
  const input = authorization
    ? `printf '%s\\n' ${quote("header = " + JSON.stringify("Authorization: " + authorization))} | `
    : "";
  const curl = `-sk --connect-timeout 5 --max-time 20 ${authorization ? "--config - " : ""}-o /dev/null -w '%{http_code}'`;
  const url = quote(`https://${host}${path}`);
  // Host curl to the edge's address when the host can reach it, as app
  // readiness does; the header still arrives on stdin, never in argv.
  // A held host answers 503 on purpose; report it instead of probing.
  return `set -euo pipefail
if awk 'FNR==1' ${edgeRoot}/current/live/*.caddy 2>/dev/null | tr -d '{' | tr ', ' '\\n\\n' | grep -xF ${quote(host)} >/dev/null; then echo maintenance; exit 0; fi
code=$(${input}if ${hostReachable(c.edge.network, quote(c.edge.container))}; then curl ${curl} --connect-to ${quote(`${host}:443:`)}"$probe_ip:443" ${url}; else docker run --rm ${authorization ? "-i " : ""}--network ${quote(c.edge.network)} curlimages/curl:8.12.1 ${curl} --connect-to ${quote(`${host}:443:${c.edge.container}:443`)} ${url}; fi)
case "$code" in ${expected}) ;; *) echo "origin answered $code, expected ${expected.replaceAll('*', 'xx')}" >&2; exit 1;; esac
`;
}
// Digests of the live edge release's files for each domain, and its host list.
// Hashing on the VM keeps the private key off the wire.
export async function readEdgeDigests(c: Config, names: string[]) {
  const files = names.flatMap((n) => [`sites/${n}.caddy`, `tls/${n}/cert.pem`, `tls/${n}/key.pem`]);
  const out = await remote(
    c,
    `set -euo pipefail
cd ${edgeRoot}
test "$(cat owner)" = ${quote(c.name)}
for f in ${files.map(quote).join(" ")}; do
  p="current/$f"
  # While maintenance holds a domain, its published site is in live/.
  case "$f" in sites/*) if [ -f "current/live/\${f#sites/}" ]; then p="current/live/\${f#sites/}"; fi ;; esac
  if [ -f "$p" ]; then sha256sum < "$p" | cut -d' ' -f1; else echo -; fi
done
if [ -f current/domains.json ]; then cat current/domains.json; else printf '[]'; fi
`,
  );
  const lines = out.trim().split("\n");
  const digests = Object.fromEntries(files.map((f, i) => [f, lines[i]?.trim() ?? "-"]));
  return { digests, hosts: JSON.parse(lines.slice(files.length).join("\n") || "[]") as string[] };
}
export async function verifyOrigin(c: Config, auth: AuthMap = {}) {
  for (const d of c.domains)
    for (const host of d.hosts) {
      const probe = async (path: string, expected: string, authorization?: string) =>
        (await remote(c, originProbeScript(c, host, path, expected, authorization))).trim() !== "maintenance";
      const skipped = () => console.warn(`warning: ${host} shows the maintenance page; origin check skipped`);
      if (d.requireAuth) {
        const credential = auth[d.name];
        if (!credential)
          throw coded('E_MISSING_SECRET', `Missing credentials to verify ${d.name}`);
        if (!(await probe("/-/ready", "401"))) { skipped(); continue; }
        const authorization =
          "Basic " +
          Buffer.from(`${credential.username}:${credential.password}`).toString(
            "base64",
          );
        await probe("/-/ready", "200", authorization);
      } else if (!(await probe(probePath(d, c.apps), d.cache === "app" ? "2*|3*" : "404"))) skipped();
    }
}

export async function rollbackDomains(c: Config, release: string) {
  await remote(
    c,
    `set -euo pipefail
exec 9>/var/lock/2server-edge.lock
flock -w 120 9
cd ${edgeRoot}
test "$(readlink current)" = ${quote(`releases/${release}`)}
old=$(cat previous)
ln -s "$old" current.rollback
mv -Tf current.rollback current
docker exec ${quote(c.edge.container)} caddy reload --config ${quote(c.edge.configPath)} >/dev/null
`,
  );
}
