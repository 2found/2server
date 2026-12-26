import { z } from "zod";
import { hostname,name,path } from "../../../shared/domain/schema";
export const upstream = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("import"),
      name: z.string().regex(/^up_[a-z0-9_-]+$/),
    })
    .strict(),
  z
    .object({
      kind: z.literal("proxy"),
      target: z.string().regex(/^[a-z0-9][a-z0-9.-]*:[0-9]{1,5}$/),
    })
    .strict(),
]);
export const domainSchema = z
  .object({
    name,
    zone: hostname,
    hosts: z.array(hostname).min(1).max(50),
    routes: z
      .array(
        z
          .object({ prefix: path, strip: z.boolean().default(false), upstream })
          .strict(),
      )
      .default([]),
    upstream,
    cache: z.enum(["app", "images", "audio"]).default("app"),
    // Readiness path the origin and public checks expect 2xx/3xx from; for API
    // origins that serve nothing at "/". Defaults to "/".
    healthPath: path.optional(),
    // Drop the edge's X-Frame-Options DENY so an embeddable widget can be
    // framed; the upstream must send its own CSP frame-ancestors allowlist.
    allowFraming: z.boolean().optional(),
    // Forward Cloudflare's CF-Connecting-IP as X-Forwarded-For so the upstream
    // sees the visitor instead of a shared Cloudflare edge address. Trust holds
    // only while the origin admits 80/443 from Cloudflare ranges alone.
    clientIp: z.literal("cloudflare").optional(),
    // DNS records are adopted only with an explicit manifest decision.
    adoptDns: z.boolean().default(false),
    requireAuth: z.boolean().default(false),
    // Authenticated Origin Pulls: the origin refuses a connection that does not
    // present this server's client certificate, which Cloudflare holds.
    originPull: z.boolean().optional(),
    certificate: z
      .object({
        scope: z.enum(["hosts", "zone"]).default("hosts"),
        validityDays: z
          .union([z.literal(365), z.literal(730), z.literal(1095), z.literal(5475)])
          .default(365),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    for (const h of d.hosts)
      if (h !== d.zone && !h.endsWith(`.${d.zone}`))
        ctx.addIssue({ code: "custom", message: `${h} is outside ${d.zone}` });
    if (d.healthPath && (d.cache !== "app" || d.requireAuth))
      ctx.addIssue({
        code: "custom",
        message: "healthPath applies only to app domains without requireAuth",
      });
    if (d.allowFraming && (d.cache !== "app" || d.requireAuth))
      ctx.addIssue({
        code: "custom",
        message: "allowFraming applies only to app domains without requireAuth",
      });
    if (d.clientIp && (d.cache !== "app" || [d.upstream, ...d.routes.map((r) => r.upstream)].some((u) => u.kind !== "proxy")))
      ctx.addIssue({
        code: "custom",
        message: "clientIp applies only to app domains whose upstreams are direct proxy targets",
      });
    if (d.cache !== "app" && d.routes.length)
      ctx.addIssue({
        code: "custom",
        message: "Proxy cache presets have fixed path boundaries",
      });
  })
  // Written only when used: an older CLI refuses the field.
  .overwrite((d) => {
    if (d.originPull !== false) return d;
    const { originPull, ...rest } = d;
    return rest;
  });
export type Domain = z.infer<typeof domainSchema>;

// The path the origin and public checks ask for: the Domain's, else the health
// path of the App it serves, so an API with nothing at "/" is not reported down.
// `edgeHealthPath` is what the edge itself asks, so an outage behind the App
// does not fail the domain.
export function probePath(d: Pick<Domain, 'healthPath'|'cache'|'upstream'>,
  apps: {name: string; healthPath: string; edgeHealthPath?: string; compose?: {upstreamName?: string}}[]): string {
  const {upstream} = d;
  const app = d.cache === 'app' && upstream.kind === 'import'
    ? apps.find(a => upstream.name === `up_two_${a.name}` || upstream.name === a.compose?.upstreamName) : undefined;
  return d.healthPath ?? app?.edgeHealthPath ?? app?.healthPath ?? '/';
}
