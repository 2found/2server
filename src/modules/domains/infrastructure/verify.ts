import type { Config } from "../../config/application/config";
import type { AuthMap } from "../../extensions/domain/types";
import { run } from "../../../shared/infrastructure/process";
import { coded } from '../../../shared/domain/codes';
import { probePath } from '../domain/schema';
import { readAll } from './cloudflare';

// DNS propagation is checked on the operator's own resolver, which can be
// stuck with a stale negative/AAAA-only cache long after authoritative NS
// serves the A record (observed: local getaddrinfo ENOTFOUND while dig and
// the VM resolve fine). When fetch can't connect, fall back to curl with a
// DoH-resolved IPv4 literal — TLS SNI still carries the hostname, so the
// certificate and Host routing checks are unchanged.
async function resolveIPv4(host: string): Promise<string | undefined> {
  const doh = await fetch(
    `https://dns.google/resolve?name=${encodeURIComponent(host)}&type=A`,
  ).then((r) => r.json()).catch(() => undefined);
  return (doh as { Answer?: { data?: string }[] } | undefined)?.Answer
    ?.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a.data ?? ""))?.data;
}
// One HTTPS request with the same DoH fallback, returning status and a bounded
// body. curl reads its whole config (including any Authorization header) from
// stdin, so a credential never appears in a process argument.
export async function httpsRequest(
  url: string,
  authorization?: string,
): Promise<{ status: number; body: string }> {
  const headers: Record<string, string> = authorization ? { Authorization: authorization } : {};
  try {
    const r = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(15000) });
    return { status: r.status, body: (await r.text()).slice(0, 1 << 20) };
  } catch {
    const host = new URL(url).hostname, ip = await resolveIPv4(host);
    if (!ip) throw new Error(`${host} is unreachable`);
    const config = [`url = ${JSON.stringify(url)}`, `resolve = ${JSON.stringify(`${host}:443:${ip}`)}`,
      ...(authorization ? [`header = ${JSON.stringify("Authorization: " + authorization)}`] : [])].join("\n") + "\n";
    const out = await run(["curl", "-s", "--connect-timeout", "10", "--max-time", "15", "--max-filesize", "1048576", "-w", "\n%{http_code}", "-K", "-"], config)
      .catch(() => { throw new Error(`${host} is unreachable`); });
    const at = out.lastIndexOf("\n"), status = Number.parseInt(out.slice(at + 1), 10);
    if (!(status > 0)) throw new Error(`${host} is unreachable`);
    return { status, body: out.slice(0, at) };
  }
}
export const maintenanceHeader = "x-2server-maintenance";
export type Probe = { status: number; marker?: string };
async function probeViaResolvedIp(url: string): Promise<Probe | undefined> {
  const host = new URL(url).hostname;
  const ip = await resolveIPv4(host);
  if (!ip) return undefined;
  const out = await run([
    "curl", "-s", "-o", "/dev/null", "-D", "-", "-w", "%{http_code}",
    "--resolve", `${host}:443:${ip}`,
    "--connect-timeout", "10", "--max-time", "15",
    url,
  ]).catch(() => "");
  const text = typeof out === "string" ? out.trim() : "";
  const status = Number.parseInt(text.slice(text.lastIndexOf("\n") + 1), 10);
  const marker = new RegExp(`^${maintenanceHeader}:[ \t]*(\\S+)`, "im").exec(text)?.[1];
  return Number.isFinite(status) && status > 0 ? { status, marker } : undefined;
}
// Status and maintenance marker of one public request; status 0 is unreachable.
export async function probePublic(url: string): Promise<Probe> {
  try {
    const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15000) });
    await r.body?.cancel();
    return { status: r.status, marker: r.headers.get(maintenanceHeader) ?? undefined };
  } catch {
    return (await probeViaResolvedIp(url)) ?? { status: 0 };
  }
}
// Hosts are checked in parallel; each keeps its own `attempts` times `delay`.
const publicChecksAtOnce = 6;
export async function verifyPublic(
  c: Config,
  request: (url: string, init?: RequestInit) => Promise<Response> = fetch,
  attempts = 5,
  delay = 3000,
  auth: AuthMap = {},
  allowMaintenance = true,
) {
  for (const d of c.domains)
    if (d.hosts.length && d.requireAuth && !auth[d.name])
      throw coded('E_MISSING_SECRET', `Missing credentials to verify ${d.name}`);
  const targets = c.domains.flatMap((d) => d.hosts.map((host) => ({ d, host })));
  const results = await readAll(targets, async ({ d, host }) => {
    const credential = auth[d.name];
    let healthy = false;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const url = `https://${host}${d.requireAuth ? "/-/ready" : probePath(d, c.apps)}`;
        const response = await request(url, {
          redirect: "manual",
          signal: AbortSignal.timeout(15000),
        }).catch(async () => {
          const probe = await probeViaResolvedIp(url);
          if (probe === undefined) throw new Error("unreachable");
          return new Response(null, { status: probe.status, headers: probe.marker ? { [maintenanceHeader]: probe.marker } : {} });
        });
        if (allowMaintenance && response.status === 503 && response.headers.has(maintenanceHeader)) {
          await response.body?.cancel();
          return { host, healthy: true, held: true };
        }
        healthy = d.requireAuth
          ? response.status === 401
          : d.cache === "app"
            ? response.status >= 200 && response.status < 400
            : response.status === 404;
        await response.body?.cancel();
        if (healthy && d.requireAuth) {
          const signed = await request(`https://${host}/-/ready`, {
            redirect: "manual",
            signal: AbortSignal.timeout(15000),
            headers: {
              Authorization:
                "Basic " +
                Buffer.from(
                  `${credential!.username}:${credential!.password}`,
                ).toString("base64"),
            },
          });
          healthy = signed.status === 200;
          await signed.body?.cancel();
        }
        if (healthy) break;
      } catch {
        healthy = false; /* DNS and Universal SSL may still be propagating. */
      }
      if (attempt + 1 < attempts) await Bun.sleep(delay);
    }
    return { host, healthy, held: false };
  }, publicChecksAtOnce);
  for (const r of results) if (r.held) console.warn(`warning: ${r.host} shows the maintenance page; public check skipped`);
  const [first, ...rest] = results.filter((r) => !r.healthy).map((r) => r.host);
  if (first !== undefined)
    throw coded('E_DNS_VERIFY',
      `${first}: public HTTPS verification failed; DNS may already be published. Check propagation/origin, then retry the domain command (or run verify for an already-saved manifest).${rest.length ? ` Also failing: ${rest.join(", ")}.` : ""}`,
    );
}
