import { chmod,mkdir } from "node:fs/promises";
import { join } from "node:path";
import { hostReachable } from "../../../shared/infrastructure/probe";
import { failureCause } from "../../../shared/infrastructure/causes";
import { CommandError,quote,remote,run,ssh,sshArgs } from "../../../shared/infrastructure/process";
import { removeTemp,tempDir } from "../../../shared/infrastructure/temp";
import type { Config } from "../../config/application/config";
import type { AuthMap } from "../../extensions/domain/types";
import type { PullFiles } from "../domain/origin-pull";
import { renderSite } from "./render";
import { probePath } from '../domain/schema';
import { coded } from '../../../shared/domain/codes';
import { edgeRetention } from "../../control/infrastructure/retention";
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
// A site that requires a client certificate keeps requiring it while held.
export const holdFunction = `two_hold() {
  (umask 077; { head -n1 "$1/live/$2.caddy"
    if grep -qx '    client_auth {' "$1/live/$2.caddy"; then sed -n '/^  tls .*{$/,/^  }$/p' "$1/live/$2.caddy"; sed '/^  tls /d' "$1/maintenance/$2.caddy"; else cat "$1/maintenance/$2.caddy"; fi
    printf '# Published site, held while maintenance is on:\\n'; sed 's/^/# /' "$1/live/$2.caddy"; } > "$1/sites/$2.caddy")
}`;
// Without --force Caddy ignores a reload whose config text is unchanged, and
// keeps serving the certificates it read before: the paths stay the same.
export function reloadEdge(c: Config) {
  return `docker exec ${quote(c.edge.container)} caddy reload --force --config ${quote(c.edge.configPath)} >/dev/null`;
}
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
${reloadEdge(c)}
trap - ERR
printf '%s\\n' "$old" > previous`;
}
// Payloads travel over SSH stdin. No private key or secret appears in argv.
export async function upload(
  c: Config,
  files: Record<string, string>,
  target: string,
) {
  const temp = await tempDir("2server-");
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
    await removeTemp(temp);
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
# A domain that no longer requires a client certificate keeps no private key.
for d in releases/${release}/tls/*/; do [ -d "$d" ] || continue; rm -f "$combined/tls/$(basename "$d")"/client*.pem; done
cp -a releases/${release}/. "$combined/"
{ if [ -f current/domains.json ]; then cat current/domains.json; else printf '[]'; fi; cat releases/${release}/domains.json; } | jq -s 'add | unique' > "$combined/domains.json"
cp -a "$combined"/. releases/${release}/
rm -rf "$combined"
trap - ERR
`
    : ""
}
${switchScript(c, release)}
${edgeRetention()}
printf '%s\\n' ${quote(release)}
`;
}
// Root-only in the release: what the site trusts, and the client certificate
// the probes present to it.
export function pullBundle(domain: string, pull: PullFiles): Record<string, string> {
  return {
    [`tls/${domain}/client-ca.pem`]: pull.ca,
    [`tls/${domain}/client.pem`]: pull.cert,
    [`tls/${domain}/client-key.pem`]: pull.key,
    ...(pull.next ? {
      [`tls/${domain}/client-next.pem`]: pull.next.cert,
      [`tls/${domain}/client-next-key.pem`]: pull.next.key,
    } : {}),
  };
}
export async function installDomains(
  c: Config,
  pairs: Record<string, { cert: string; key: string }>,
  auth: AuthMap = {},
  merge = false,
  pulls: Record<string, PullFiles> = {},
) {
  const release = crypto.randomUUID();
  const files: Record<string, string> = {};
  for (const d of c.domains) {
    files[`sites/${d.name}.caddy`] = renderSite(d, auth[d.name]);
    files[`tls/${d.name}/cert.pem`] = pairs[d.name].cert;
    files[`tls/${d.name}/key.pem`] = pairs[d.name].key;
    if (!d.originPull) continue;
    // Never a site that demands a certificate without what it trusts.
    if (!pulls[d.name]) throw coded('E_FAILED', `${d.name}: no origin-pull certificate was prepared`);
    Object.assign(files, pullBundle(d.name, pulls[d.name]!));
  }
  files["sites/.keep"] = "";
  files["domains.json"] = JSON.stringify(c.domains.flatMap((d) => d.hosts));
  await upload(c, files, `${edgeRoot}/releases/${release}`);
  await remote(c, activateScript(c, release, merge));
  return release;
}
// `client` names the domain whose client certificate the edge requires.
// `omit` asks without it and expects the TLS handshake to be refused. A held
// site still requires it, so with `client` it is probed all the same.
// `next` presents the renewal that Cloudflare does not send yet.
export function originProbeScript(
  c: Config,
  host: string,
  path: string,
  expected: string,
  authorization?: string,
  client?: { name: string; omit?: boolean; next?: boolean },
) {
  const input = authorization
    ? `printf '%s\\n' ${quote("header = " + JSON.stringify("Authorization: " + authorization))} | `
    : "";
  const curl = `-sk --connect-timeout 5 --max-time 20 ${authorization ? "--config - " : ""}-o /dev/null -w '%{http_code}'`;
  const url = quote(`https://${host}${path}`);
  // The files stay on the VM, readable by root only; never values in argv.
  const dir = client && !client.omit ? `${edgeRoot}/current/tls/${client.name}` : undefined;
  const stem = client?.next ? "client-next" : "client";
  const present = dir ? `--cert ${dir}/${stem}.pem --key ${dir}/${stem}-key.pem ` : "";
  const mount = dir ? `--user 0 -v "$(readlink -f ${dir})":/two-client:ro ` : "";
  const presentMounted = dir ? `--cert /two-client/${stem}.pem --key /two-client/${stem}-key.pem ` : "";
  const request = `$(${input}if ${hostReachable(c.edge.network, quote(c.edge.container))}; then curl ${present}${curl} --connect-to ${quote(`${host}:443:`)}"$probe_ip:443" ${url}; else docker run --rm ${authorization ? "-i " : ""}${mount}--network ${quote(c.edge.network)} curlimages/curl:8.12.1 ${presentMounted}${curl} --connect-to ${quote(`${host}:443:${c.edge.container}:443`)} ${url}; fi)`;
  const held = `awk 'FNR==1' ${edgeRoot}/current/live/*.caddy 2>/dev/null | tr -d '{' | tr ', ' '\\n\\n' | grep -xF ${quote(host)} >/dev/null`;
  const judge = `case "$code" in ${expected}) ;; *) echo "origin answered $code, expected ${expected.replaceAll('*', 'xx')}" >&2; exit 1;; esac`;
  if (client?.omit) return `set -euo pipefail
status=0
code=${request} || status=$?
case "$status:$code" in 35:000|55:000|56:000) ;; *) echo "origin accepted a connection without the client certificate (curl $status, HTTP $code)" >&2; exit 1;; esac
`;
  // Host curl to the edge's address when the host can reach it, as app
  // readiness does; the header still arrives on stdin, never in argv.
  // A held host answers 503 on purpose; report it instead of judging.
  if (client) return `set -euo pipefail
code=${request} || code=000
if [ "$code" != 000 ] && ${held}; then echo maintenance; exit 0; fi
${judge}
`;
  return `set -euo pipefail
if ${held}; then echo maintenance; exit 0; fi
code=${request}
${judge}
`;
}
// Digests of the live edge release's files for each domain, and its host list.
// Hashing on the VM keeps the private key off the wire.
export async function readEdgeDigests(c: Config, names: string[], pulls: string[] = []) {
  const files = [...names.flatMap((n) => [`sites/${n}.caddy`, `tls/${n}/cert.pem`, `tls/${n}/key.pem`]),
    ...pulls.flatMap((n) => Object.keys(pullBundle(n, { ca: "", cert: "", key: "" })))];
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
// `client`: the domain requires its client certificate, so a probe without it
// must be refused as well.
export interface OriginCheck { host: string; path: string; expected: string; authorization?: string; client?: string; next?: boolean }
const originProbesAtOnce = 4;
// Every host in one SSH session, a few at a time. A host is asked without the
// credential first; one with `authorization` then has to answer 200 with it.
// Always exits 0 when it ran: each host prints `host N STATUS MAINTENANCE` and
// then its own error lines, so the CLI reports them in the manifest's order.
export function originCheckScript(c: Config, checks: OriginCheck[]) {
  const probe = (o: OriginCheck, authorization?: string, omit?: boolean) =>
    originProbeScript(c, o.host, o.path, authorization ? "200" : o.expected, authorization,
      o.client === undefined ? undefined : { name: o.client, omit, next: o.next });
  const start = (o: OriginCheck, i: number) => `(
set -euo pipefail
(
${probe(o)}) >"$work/${i}.out"
${o.client === undefined ? "" : `(\n${probe(o, undefined, true)}) >/dev/null`}
${o.authorization ? `[ "$(<"$work/${i}.out")" != maintenance ] || exit 0
(
${probe(o, o.authorization)}) >/dev/null` : ""}
) 2>"$work/${i}.err" &
pid[${i}]=$!`;
  const batches: string[] = [];
  for (let first = 0; first < checks.length; first += originProbesAtOnce) {
    const batch = checks.slice(first, first + originProbesAtOnce);
    batches.push(`${batch.map((o, i) => start(o, first + i)).join("\n")}
for i in ${batch.map((_, i) => first + i).join(" ")}; do status[i]=0; wait "\${pid[i]}" || status[i]=$?; done`);
  }
  return `set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
${batches.join("\n")}
for i in ${checks.map((_, i) => i).join(" ")}; do
  held=0
  if [ -f "$work/$i.out" ] && [ "$(<"$work/$i.out")" = maintenance ]; then held=1; fi
  echo "host $i \${status[i]} $held"
  awk -v n="$i" '{ print "err " n " " $0 }' "$work/$i.err"
done
`;
}
export async function verifyOrigin(c: Config, auth: AuthMap = {}) {
  const checks: OriginCheck[] = [];
  for (const d of c.domains)
    for (const host of d.hosts) {
      const client = d.originPull ? d.name : undefined;
      if (!d.requireAuth) {
        checks.push({ host, path: probePath(d, c.apps), expected: d.cache === "app" ? "2*|3*" : "404", client });
        continue;
      }
      const credential = auth[d.name];
      if (!credential)
        throw coded('E_MISSING_SECRET', `Missing credentials to verify ${d.name}`);
      const authorization = "Basic " + Buffer.from(`${credential.username}:${credential.password}`).toString("base64");
      checks.push({ host, path: "/-/ready", expected: "401", authorization, client });
    }
  await probeOrigin(c, checks);
}
export async function probeOrigin(c: Config, checks: OriginCheck[]) {
  if (!checks.length) return;
  const lines = (await remote(c, originCheckScript(c, checks))).split("\n");
  checks.forEach(({ host }, i) => {
    const report = lines.find((line) => line.startsWith(`host ${i} `))?.split(" ");
    if (!report) throw coded('E_FAILED', `${host}: the origin check reported nothing`);
    const status = Number(report[2]), prefix = `err ${i} `;
    if (status !== 0) {
      // The same error a probe of this host alone would raise.
      const args = sshArgs(c, "sudo -n bash -se");
      const stderr = lines.filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length)).join("\n");
      const cause = failureCause(args, status, stderr);
      throw new CommandError(cause.message, args[0]!, status, cause);
    }
    if (report[3] === "1") console.warn(`warning: ${host} shows the maintenance page; origin check skipped`);
  });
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
${reloadEdge(c)}
`,
  );
}
