import type { Config } from "../../config/application/config";
import type { Domain } from "../domain/schema";
import { registerSecrets } from '../../../shared/infrastructure/redact';
import { halted,stopped } from '../../../shared/infrastructure/interrupt';
import { coded,exitCodes } from '../../../shared/domain/codes';
import { CliError } from '../../../shared/domain/errors';

export function requireCloudflareToken(envName: string): string {
  const token = process.env[envName]?.trim();
  if (!token)
    throw coded('E_MISSING_SECRET',
      `Missing Cloudflare credential: ${envName}. For Apps and domains on a VM, store it there: 2srv server env --env-file secrets.env --apply. For a template that runs on Cloudflare, or a legacy -f server.json, export it in this shell or set it in 2server/.env. See docs/cloudflare-tokens.md for token setup.`,
      {hint: 'An App on a VM without a public domain needs no token: remove the domains block from its file.'},
    );
  registerSecrets([token]);
  return token;
}

export class CloudflareError extends CliError {
  constructor(
    public status: number,
    public codes: number[],
    public operation?: string,
    public permission?: string,
  ) {
    const safeCodes = codes.filter(code => Number.isInteger(code));
    const denied = [401, 403].includes(status);
    super(denied ? 'E_CLOUDFLARE_AUTH' : 'E_FAILED',
      `Cloudflare ${operation ?? "request"} failed (HTTP ${status}, codes ${safeCodes.join(",")}); ${[401, 403].includes(status)
        ? `check the VM-owned API token (server env), or 2server/.env for legacy local mode, its expiry, ${permission ? `${permission} permission, ` : "permissions, "}and account/zone resource scope. Account permissions must include the target account; zone permissions must include each managed zone. Account-level permissions do not replace zone-level permissions. Token verification alone does not prove these rights. See docs/cloudflare-tokens.md.`
        : "check token permissions and zone plan"}`,
      {exit: denied ? exitCodes.E_CLOUDFLARE_AUTH : 1},
    );
    this.codes = safeCodes;
  }
}
type RecordRow = {
  id: string;
  name: string;
  type: string;
  content: string;
  proxied?: boolean;
  comment?: string;
};
export type Rule = {
  id?: string;
  ref?: string;
  expression: string;
  action: string;
  action_parameters: Record<string, unknown>;
  description: string;
  enabled: boolean;
};
type Ruleset = { id: string; rules?: Rule[] };
// A zone's id does not change, so one lookup serves the process. It is the only
// answer kept: SSL mode, records and rulesets are read each time, because checks
// under a lock and every write decide from them. Keyed by transport and token.
const zoneIds = new WeakMap<typeof fetch, Map<string, string>>();
export class Cloudflare {
  constructor(
    private token: string,
    private request: typeof fetch = fetch,
  ) {
    registerSecrets([token]);
  }
  async call<T>(method: string, path: string, body?: unknown, permissionOverride?: string): Promise<T> {
    if (stopped()) return halted();
    // Never include query parameters, credentials or provider response bodies.
    const pathname = path.split("?")[0];
    const operation = `${method} ${pathname}`;
    const permission = permissionOverride ?? (pathname === "/zones" || /^\/zones\/[^/]+$/.test(pathname)
      ? "Zone: Read"
      : pathname === "/certificates" || pathname.includes("/origin_tls_client_auth/")
        ? "SSL and Certificates: Edit"
        : pathname.endsWith("/settings/ssl")
          ? "Zone Settings: Edit"
          : pathname.includes("/dns_records")
            ? "DNS: Edit"
            : pathname.includes("/rulesets")
              ? "Cache Rules / Cache Settings: Edit"
              : undefined);
    const response = await this.request(
      `https://api.cloudflare.com/client/v4${path}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      },
    );
    let data: { success: boolean; result: T; errors?: { code: number }[] };
    try {
      data = (await response.json()) as typeof data;
    } catch {
      throw new CloudflareError(response.status, [], operation, permission);
    }
    if (!response.ok || !data.success)
      throw new CloudflareError(
        response.status,
        data.errors?.map((e) => e.code) ?? [],
        operation,
        permission,
      );
    return data.result;
  }
  async zone(name: string) {
    const key = JSON.stringify([this.token, name]);
    const known = zoneIds.get(this.request)?.get(key);
    if (known) return known;
    const zones = await this.call<
      { id: string; name: string; status: string }[]
    >(
      "GET",
      `/zones?name=${encodeURIComponent(name)}&status=active&per_page=50`,
    );
    if (zones.length !== 1 || zones[0].name !== name)
      throw coded('E_INVALID_FILE', `Expected one active Cloudflare zone: ${name}`);
    zoneIds.set(this.request, (zoneIds.get(this.request) ?? new Map()).set(key, zones[0].id));
    return zones[0].id;
  }
  async records(zone: string, host: string) {
    return this.call<RecordRow[]>(
      "GET",
      `/zones/${zone}/dns_records?name=${encodeURIComponent(host)}&per_page=100`,
    );
  }
  async ruleset(zone: string): Promise<Ruleset | undefined> {
    try {
      return await this.call<Ruleset>(
        "GET",
        `/zones/${zone}/rulesets/phases/http_request_cache_settings/entrypoint`,
      );
    } catch (e) {
      if (
        e instanceof CloudflareError &&
        e.status === 404 &&
        e.codes.includes(10003)
      )
        return undefined;
      throw e;
    }
  }
}
export function cacheRule(project: string, domain: Domain): Rule {
  const host = `http.host in {${domain.hosts.map((h) => `"${h}"`).join(" ")}}`;
  const publicPath = domain.cache === "images" ? "/i/" : "/a/";
  return {
    ref: `two_server_${project}_${domain.name}`.replaceAll("-", "_"),
    description: `2server:${project}:${domain.name}`,
    enabled: true,
    expression:
      domain.cache === "app"
        ? `(${host})`
        : `(${host} and starts_with(http.request.uri.path, "${publicPath}") and http.request.method in {"GET" "HEAD"} and http.cookie eq "" and not any(http.request.headers["authorization"][*] ne ""))`,
    action: "set_cache_settings",
    action_parameters:
      domain.cache === "app"
        ? { cache: false }
        : {
            cache: true,
            edge_ttl: { mode: "respect_origin" },
            browser_ttl: { mode: "respect_origin" },
          },
  };
}
export type DomainPlan = {
  domain: Domain;
  zoneId: string;
  dns: { host: string; existing?: RecordRow; change: boolean }[];
  sslChange: boolean;
  rule: Rule;
  ruleset?: Ruleset;
};
// Runs read-only requests a few at a time and returns results in input order.
// Every request is awaited before the first failure (in input order) is thrown,
// so an error never leaves a request running behind it.
export async function readAll<T, R>(items: readonly T[], read: (item: T) => Promise<R>, limit = 6): Promise<R[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await read(items[i]!).then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
  return results.map((r) => (r as PromiseFulfilledResult<R>).value);
}
// Reads every domain's zone, SSL mode, records and cache ruleset. These were
// one request at a time, ~0.3s each, and a deploy reads them while it holds the
// domains reservation; independent reads now overlap and a zone shared by
// several domains is looked up once.
export async function inspectDomains(
  cf: Cloudflare,
  c: Config,
): Promise<DomainPlan[]> {
  if (!c.originIp)
    throw new Error("Resolve the VM origin address before planning domains");
  const zones = new Map<string, Promise<string>>();
  const zone = (name: string) => {
    if (!zones.has(name)) zones.set(name, cf.zone(name));
    return zones.get(name)!;
  };
  return readAll(c.domains, async (domain) => {
    const zoneId = await zone(domain.zone);
    const [ssl, records, ruleset] = await Promise.all([
      cf.call<{ value: string }>("GET", `/zones/${zoneId}/settings/ssl`),
      readAll(domain.hosts, (host) => cf.records(zoneId, host), 3),
      cf.ruleset(zoneId),
    ]);
    const dns: DomainPlan["dns"] = [];
    domain.hosts.forEach((host, i) => {
      const rows = records[i]!.filter((r) =>
        ["A", "AAAA", "CNAME"].includes(r.type),
      );
      if (rows.length > 1 || rows.some((r) => r.type !== "A"))
        throw coded('E_DNS_NOT_OWNED',
          `${host}: conflicting A/AAAA/CNAME records; reconcile these explicitly first`,
        );
      const existing = rows[0];
      const owner = `2server:${c.name}:${domain.name}`;
      if (existing && existing.comment !== owner && !domain.adoptDns)
        throw coded('E_DNS_NOT_OWNED',
          `${host}: existing DNS is unowned; set adoptDns after reviewing it`,
        );
      dns.push({
        host,
        existing,
        change:
          !existing ||
          existing.content !== c.originIp ||
          !existing.proxied ||
          existing.comment !== owner,
      });
    });
    const rule = cacheRule(c.name, domain);
    if ((ruleset?.rules ?? []).filter((r) => r.ref === rule.ref).length > 1)
      throw new Error("Duplicate managed cache rule");
    return {
      domain,
      zoneId,
      dns,
      sslChange: ssl.value !== "strict",
      rule,
      ruleset,
    };
  }, 4);
}
// The managed cache rules of one domain, in the order they are applied.
function policyRules(p: DomainPlan): Rule[] {
  return p.domain.cache === "app"
    ? [p.rule]
    : [
        {
          ...cacheRule("unused", { ...p.domain, cache: "app" }),
          ref: `${p.rule.ref}_bypass`,
          description: `${p.rule.description}: bypass by default`,
        },
        p.rule,
      ];
}
// Zone path policies override Domain presets, so a managed rule must sit before
// the first zone rule. With none, no unmanaged rule may follow it. Other
// Domains' rules may: they select disjoint hosts, so their mutual order is
// irrelevant, and demanding "last" made every Domain in a shared zone move its
// rule on each deploy and never count as unchanged.
function ruleOrderOk(rows: Rule[], old: Rule | undefined) {
  if (!old) return false;
  const at = rows.indexOf(old);
  const zoneRule = rows.findIndex((r) => r.ref?.startsWith("two_zone_cache_"));
  return zoneRule >= 0
    ? at < zoneRule
    : rows.slice(at + 1).every((r) => r.ref?.startsWith("two_server_"));
}
function covers(expected: unknown, actual: unknown): boolean {
  if (expected === null || typeof expected !== "object")
    return expected === actual;
  if (actual === null || typeof actual !== "object" || Array.isArray(expected) !== Array.isArray(actual))
    return false;
  return Object.entries(expected).every(([k, v]) =>
    covers(v, (actual as Record<string, unknown>)[k]),
  );
}
// True when applyPolicies would only rewrite what the zone already holds, read
// from the ruleset fetched with the plan. Every applied field must match;
// Cloudflare may add defaults beside the action parameters we send.
export function policiesCurrent(p: DomainPlan): boolean {
  const rows = p.ruleset?.rules ?? [];
  const rules = policyRules(p);
  return rules.every((rule, i) => {
    const old = rows.find((r) => r.ref === rule.ref);
    if (
      !old ||
      old.expression !== rule.expression ||
      old.action !== rule.action ||
      old.description !== rule.description ||
      old.enabled !== rule.enabled ||
      !covers(rule.action_parameters, old.action_parameters)
    )
      return false;
    // A bypass rule precedes the domain's own rule; the last one is placed.
    return i < rules.length - 1
      ? rows.indexOf(old) < rows.findIndex((r) => r.ref === rules[i + 1]!.ref)
      : ruleOrderOk(rows, old);
  });
}
export async function applyPolicies(cf: Cloudflare, plans: DomainPlan[]) {
  for (const p of plans) {
    const rules = policyRules(p);
    for (const rule of rules) {
      // Re-read each time; never overwrite unrelated rules in an existing zone.
      const ruleset = await cf.ruleset(p.zoneId);
      if (!ruleset)
        await cf.call("POST", `/zones/${p.zoneId}/rulesets`, {
          name: "2server cache policies",
          kind: "zone",
          phase: "http_request_cache_settings",
          rules: [rule],
        });
      else {
        const rows = ruleset.rules ?? [];
        const old = rows.find((r) => r.ref === rule.ref);
        // Zone path policies override Domain presets, including on later Domain deploys.
        const zoneRule = rows.find(r => r.ref?.startsWith('two_zone_cache_'));
        // Only send a position when the order is actually wrong: Cloudflare
        // rejects a no-op move (20011), so a re-apply that would keep the
        // rule where it already sits must PATCH without position.
        const orderOk = ruleOrderOk(rows, old);
        await cf.call(
          old ? "PATCH" : "POST",
          `/zones/${p.zoneId}/rulesets/${ruleset.id}/rules${old ? `/${old.id}` : ""}`,
          {
            ...rule,
            // Cloudflare rejects moving the last rule after "" (error 20011).
            ...(orderOk
              ? {}
              : zoneRule
                ? { position: { before: zoneRule.id } }
                : { position: { after: "" } }),
          },
        );
      }
    }
  }
}
export async function publishDns(
  cf: Cloudflare,
  c: Config,
  plans: DomainPlan[],
) {
  if (!c.originIp)
    throw new Error("Origin IPv4 is required before publishing DNS");
  // Last step, after origin routing is installed and checked.
  for (const p of plans) {
    if (p.sslChange)
      await cf.call("PATCH", `/zones/${p.zoneId}/settings/ssl`, {
        value: "strict",
      });
    // Refuse concurrent edits between preflight and publish. Every host of the
    // domain is re-read together and checked before the first write.
    const current = await readAll(p.dns, (d) => cf.records(p.zoneId, d.host), 3);
    p.dns.forEach((d, i) => {
      const now = current[i]!.filter((r) =>
        ["A", "AAAA", "CNAME"].includes(r.type),
      );
      if (
        JSON.stringify(now) !== JSON.stringify(d.existing ? [d.existing] : [])
      )
        throw coded('E_SERVER_CHANGED', `${d.host}: DNS changed since preflight; rerun plan`, {retryable: true});
    });
    for (const d of p.dns) {
      if (d.change)
        await cf.call(
          d.existing ? "PATCH" : "POST",
          `/zones/${p.zoneId}/dns_records${d.existing ? `/${d.existing.id}` : ""}`,
          {
            type: "A",
            name: d.host,
            content: c.originIp,
            ttl: 1,
            proxied: true,
            comment: `2server:${c.name}:${p.domain.name}`,
          },
        );
    }
  }
}
