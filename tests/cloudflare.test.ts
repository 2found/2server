import { expect,test } from "bun:test";
import { configSchema } from "../src/modules/config/application/config";
import {
applyPolicies,
cacheRule,
Cloudflare,
CloudflareError,
inspectDomains,
policiesCurrent,
publishDns,
} from "../src/modules/domains/infrastructure/cloudflare";
const base = await Bun.file(
  new URL("../examples/existing-caddy.json", import.meta.url),
).json();
base.originIp = "203.0.113.10";

function mock(handler: (method: string, path: string, body: any) => any) {
  const calls: { method: string; path: string; body: any }[] = [];
  const cf = new Cloudflare("test-token", (async (url: any, init: any) => {
    const path =
      new URL(url).pathname.replace("/client/v4", "") + new URL(url).search;
    const method = init.method,
      body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    const result = handler(method, path, body);
    return new Response(
      JSON.stringify(
        result?.error
          ? { success: false, errors: [{ code: result.code }] }
          : { success: true, result },
      ),
      { status: result?.error ?? 200 },
    );
  }) as typeof fetch);
  return { cf, calls };
}
const read = (method: string, path: string) => {
  if (path.startsWith("/zones?"))
    return [{ id: "zone", name: "example.com", status: "active" }];
  if (path.includes("/dns_records")) return [];
  if (path.endsWith("/settings/ssl")) return { value: "strict" };
  if (path.includes("/rulesets/phases"))
    return { id: "rules", rules: [{ id: "unrelated", ref: "manual" }] };
  return {};
};
test("preflight is read-only; publishing occurs only when explicitly called", async () => {
  const { cf, calls } = mock(read);
  const c = configSchema.parse(base);
  const p = await inspectDomains(cf, c);
  expect(calls.every((c) => c.method === "GET")).toBe(true);
  await applyPolicies(cf, p);
  expect(
    calls
      .filter((c) => c.method === "POST")
      .every((c) => c.path.endsWith("/rules")),
  ).toBe(true);
  expect(calls.some((c) => c.method === "PUT")).toBe(false);
  await publishDns(cf, c, p);
  expect(
    calls.filter((c) => c.method === "POST" && c.path.endsWith("/dns_records")),
  ).toHaveLength(3);
});
test("auth failure never becomes missing ruleset", async () => {
  const { cf } = mock(() => ({ error: 403, code: 10000 }));
  await expect(cf.ruleset("zone")).rejects.toBeInstanceOf(CloudflareError);
});
test("cache policy retries keep ordering without moving an already-last rule", async () => {
  for (const cache of ["app", "images"] as const) {
    const c = configSchema.parse(base);
    c.domains = [{ ...c.domains[0], cache }];
    let rules: any[] = [{ id: "unrelated", ref: "manual" }];
    const { cf } = mock((method, path, body) => {
      if (path.includes("/rulesets/phases")) return { id: "rules", rules };
      if (path.startsWith("/zones/zone/rulesets/rules/rules")) {
        const id = method === "PATCH" ? path.split("/").at(-1) : `rule-${rules.length}`;
        if (method === "PATCH" && id === rules.at(-1).id && body.position?.after === "")
          return { error: 400, code: 20011 };
        if (method === "PATCH" && !body.position)
          rules = rules.map(r => r.id === id ? { ...body, id } : r);
        else rules = [...rules.filter(r => r.id !== id), { ...body, id }];
        return { id: "rules", rules };
      }
      return read(method, path);
    });
    await applyPolicies(cf, await inspectDomains(cf, c));
    await applyPolicies(cf, await inspectDomains(cf, c));
    expect(rules[0]).toEqual({ id: "unrelated", ref: "manual" });
    expect(rules).toHaveLength(cache === "app" ? 2 : 3);
    expect(rules.at(-1).ref).toBe(cacheRule(c.name, c.domains[0]).ref);
    if (cache === "images") expect(rules.at(-2).ref).toEndWith("_bypass");
  }
});
test("Domains sharing a zone keep their rule positions on re-apply; an unmanaged rule after one still moves it", async () => {
  const c = configSchema.parse(base);
  const other = { ...c.domains[0], name: "other", hosts: ["other.example.com"] };
  c.domains = [c.domains[0], other];
  let rules: any[] = [{ id: "unrelated", ref: "manual" }];
  const moves: string[] = [];
  const { cf } = mock((method, path, body) => {
    if (path.includes("/rulesets/phases")) return { id: "rules", rules };
    if (path.startsWith("/zones/zone/rulesets/rules/rules")) {
      const id = method === "PATCH" ? path.split("/").at(-1) : `rule-${rules.length}`;
      if (method === "PATCH" && !body.position) rules = rules.map(r => r.id === id ? { ...body, id } : r);
      else { if (method === "PATCH") moves.push(body.ref); rules = [...rules.filter(r => r.id !== id), { ...body, id }]; }
      return { id: "rules", rules };
    }
    return read(method, path);
  });
  await applyPolicies(cf, await inspectDomains(cf, c));
  const first = await inspectDomains(cf, c);
  expect(first.map(policiesCurrent)).toEqual([true, true]);
  await applyPolicies(cf, first);
  expect(moves).toEqual([]);
  rules = [...rules, { id: "late", ref: "manual-late" }];
  const late = await inspectDomains(cf, c);
  expect(late.map(policiesCurrent)).toEqual([false, false]);
  await applyPolicies(cf, late);
  expect(moves.length).toBeGreaterThan(0);
  expect(rules.at(-1).ref).toStartWith("two_server_");
});
test("permission failures identify the operation without leaking query or response secrets", async () => {
  const cf = new Cloudflare("secret-token", (async (_url: any, _init: any) => new Response(
    JSON.stringify({ success: false, errors: [{ code: 9109, message: "secret-response" }, { code: "secret-malformed-code" }] }),
    { status: 403 },
  )) as typeof fetch);
  for (const [path, permission] of [
    ["/zones", "Zone: Read"],
    ["/zones/zone", "Zone: Read"],
    ["/zones/zone/settings/ssl", "Zone Settings: Edit"],
    ["/certificates", "SSL and Certificates: Edit"],
    ["/zones/zone/dns_records", "DNS: Edit"],
    ["/zones/zone/rulesets", "Cache Rules / Cache Settings: Edit"],
  ]) {
    try {
      await cf.call("GET", `${path}?secret-query=value`);
      throw new Error("Expected permission failure");
    } catch (e) {
      expect(e).toBeInstanceOf(CloudflareError);
      const message = (e as Error).message;
      expect(message).toContain(`GET ${path}`);
      expect(message).toContain(permission);
      expect(message).toContain("account/zone resource scope");
      expect(message).toContain("2server/.env");
      expect(message).toContain("docs/cloudflare-tokens.md");
      expect(message).not.toContain("Entire <account name> account");
      expect(message).not.toContain("secret-");
    }
  }
});
test("known missing ruleset is distinct from unknown 404", async () => {
  const { cf } = mock(() => ({ error: 404, code: 10003 }));
  expect(await cf.ruleset("zone")).toBeUndefined();
  const bad = mock(() => ({ error: 404, code: 999 }));
  await expect(bad.cf.ruleset("zone")).rejects.toThrow();
});
test("refuses foreign DNS and conflicting AAAA even when adoption enabled", async () => {
  for (const type of ["A", "AAAA"]) {
    const { cf } = mock((m, p) =>
      p.includes("/dns_records")
        ? [{ id: "other", type, name: "example.com", content: "192.0.2.9" }]
        : read(m, p),
    );
    const c = configSchema.parse(base);
    if (type === "AAAA") c.domains[0].adoptDns = true;
    await expect(inspectDomains(cf, c)).rejects.toThrow();
  }
});
test("matching owned DNS is idempotent and stale plans refuse concurrent edits", async () => {
  let ip = "203.0.113.10";
  const c = configSchema.parse(base);
  c.domains = c.domains.slice(0, 1);
  c.domains[0].hosts = ["example.com"];
  const { cf, calls } = mock((m, p) =>
    p.includes("/dns_records")
      ? [
          {
            id: "id",
            type: "A",
            name: "example.com",
            content: ip,
            proxied: true,
            comment: "2server:example-server:app",
          },
        ]
      : read(m, p),
  );
  const plans = await inspectDomains(cf, c);
  await publishDns(cf, c, plans);
  expect(calls.every((x) => x.method === "GET")).toBe(true);
  ip = "192.0.2.99";
  await expect(publishDns(cf, c, plans)).rejects.toThrow(
    "changed since preflight",
  );
});
test("cache presets preserve origin decisions and query keys; app traffic bypasses", () => {
  const d = configSchema.parse(base).domains[0];
  expect(cacheRule("test", d).action_parameters).toEqual({ cache: false });
  d.cache = "audio";
  const audio = cacheRule("test", d);
  expect(audio.expression).toContain("/a/");
  expect(audio.expression).toContain("authorization");
  expect(audio.action_parameters).toEqual({
    cache: true,
    edge_ttl: { mode: "respect_origin" },
    browser_ttl: { mode: "respect_origin" },
  });
  d.cache = "images";
  expect(cacheRule("test", d).expression).toContain("/i/");
});

test('source domain plan reads Cloudflare and rejects DNS conflicts without writes', async () => {
  const {planSourceDomains}=await import('../src/modules/domains/application/reconcile');
  const original=Cloudflare.prototype.call,token=process.env.CLOUDFLARE_API_TOKEN;
  process.env.CLOUDFLARE_API_TOKEN='test-only-source-plan';
  const methods:string[]=[];
  let conflict=false;
  Cloudflare.prototype.call=async function<T>(method:string,path:string):Promise<T> {
    methods.push(method);
    if(conflict && path.includes('/dns_records'))return [{id:'foreign',name:'example.com',type:'A',content:'203.0.113.99',proxied:true,comment:'another-owner'}] as T;
    return read(method,path) as T;
  };
  try {
    const c=configSchema.parse(base);
    await planSourceDomains(c,c.domains);
    expect(methods.length).toBeGreaterThan(0);
    expect(methods.every(m=>m==='GET')).toBe(true);
    conflict=true;
    await expect(planSourceDomains(c,c.domains)).rejects.toThrow();
    expect(methods.every(m=>m==='GET')).toBe(true);
    await expect(planSourceDomains(c,[{...c.domains[0],zone:'other.example',hosts:['other.example']}])).rejects.toThrow('Retire');
  } finally {Cloudflare.prototype.call=original;if(token===undefined)delete process.env.CLOUDFLARE_API_TOKEN;else process.env.CLOUDFLARE_API_TOKEN=token;}
});

test('source domain plan names the originPull change, its permission, and refuses a DNS-only record', async () => {
  const {planSourceDomains}=await import('../src/modules/domains/application/reconcile');
  const original=Cloudflare.prototype.call,token=process.env.CLOUDFLARE_API_TOKEN;
  process.env.CLOUDFLARE_API_TOKEN='test-only-source-plan';
  let proxied=true;
  Cloudflare.prototype.call=async function<T>(method:string,path:string):Promise<T> {
    if(!proxied && path.includes('/dns_records'))return [{id:'r',name:'example.com',type:'A',content:'192.0.2.10',proxied:false,comment:'2server:test'}] as T;
    return read(method,path) as T;
  };
  try {
    const off=configSchema.parse(base), on={...off.domains[0]!,originPull:true};
    expect(JSON.stringify(await planSourceDomains(off,off.domains))).not.toContain('originPull');
    expect(await planSourceDomains(off,[on])).toMatchObject([{originPull:'require the Cloudflare client certificate',tokenPermission:'SSL and Certificates: Edit'}]);
    const enabled=configSchema.parse({...base,domains:[on]});
    expect(await planSourceDomains(enabled,[on])).toMatchObject([{originPull:'keep'}]);
    expect(await planSourceDomains(enabled,[off.domains[0]!])).toMatchObject([{originPull:'stop requiring the Cloudflare client certificate'}]);
    proxied=false;
    await expect(planSourceDomains(off,[{...on,adoptDns:true}])).rejects.toThrow('DNS only');
  } finally {Cloudflare.prototype.call=original;if(token===undefined)delete process.env.CLOUDFLARE_API_TOKEN;else process.env.CLOUDFLARE_API_TOKEN=token;}
});
