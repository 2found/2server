// Turns Authenticated Origin Pulls on and off without a moment where the origin
// demands a certificate Cloudflare is not sending. Cloudflare is confirmed
// first; a release then requires it. In reverse, the edge stops requiring
// first. What the live edge demands is read from the VM, never inferred.
import { coded } from "../../../shared/domain/codes";
import type { Config } from "../../config/application/config";
import type { Domain } from "../domain/schema";
import { inZone,trustsOnlyCurrent,type PullFiles,type PullMaterial,type PullState } from "../domain/origin-pull";
import type { Cloudflare,DomainPlan } from "../infrastructure/cloudflare";
import { probeOrigin,rollbackDomains } from "../infrastructure/edge";
import {
  deleteClientCertificate,listClientCertificates,readAssociations,sends,uploadClientCertificate,writeAssociations,
  type Association,type AssociationWrite,type ClientCertificate,
} from "../infrastructure/origin-pull-cloudflare";
import { publishTrust,readProtected,type ProtectedSite } from "../infrastructure/origin-pull-edge";
import { dropPull,generatePull,issuedFor,loadPull,sameCertificate,savePull,signedBy,usable } from "../infrastructure/origin-pull-pki";

export const originPullOperations = {
  load: loadPull,
  save: savePull,
  drop: dropPull,
  generate: generatePull,
  readProtected,
  publishTrust,
  probeOrigin,
  rollback: rollbackDomains,
  sleep: (ms: number) => Bun.sleep(ms),
  now: () => Date.now(),
};
const intervalMs = 3000, timeoutMs = 300_000;
// Waited after Cloudflare first says "active", before the origin starts to demand.
const settleMs = 30_000;
const unique = <T>(items: T[]) => [...new Set(items)];
const certificates = (items: string[]) => items.filter((item, i) => items.findIndex((other) => sameCertificate(item, other)) === i);
const knownIds = (state: PullState | undefined) =>
  new Set([state?.current.id, state?.next?.id, ...(state?.retired ?? [])].filter((id): id is string => !!id));

// A DNS-only record sends visitors straight to the origin, which would refuse
// them. `required` are hosts that already demand the certificate.
export function refuseDnsOnly(domain: Domain, dns: DomainPlan["dns"], required: string[] = []) {
  if (!domain.originPull) return;
  const found = dns.find((d) => d.existing?.proxied === false && !required.includes(d.host));
  if (found) throw coded('E_INVALID_FILE',
    `${found.host}: originPull needs a DNS record proxied by Cloudflare. This one is DNS only, so visitors reach the origin without a client certificate and would be refused`,
    { hint: "Deploy the domain without originPull first. Once the old DNS answer has expired, add originPull again" });
}

interface Zone {
  zone: string; zoneId: string; value?: PullState; leaf?: PullMaterial; narrow: boolean;
  hosts: string[]; enforced: ProtectedSite[]; before: Map<string, Association | undefined>;
}
export interface OriginPull {
  files: Record<string, PullFiles>;
  // Who may connect changed, so any later failure returns to the release before.
  changed: boolean;
  undo(): Promise<void>;
  finish(): Promise<void>;
}

async function until(what: string, ops: typeof originPullOperations, pending: () => Promise<string | undefined>) {
  const deadline = ops.now() + timeoutMs;
  for (;;) {
    const status = await pending();
    if (status === undefined) return;
    // Anything else will not become active by waiting.
    const waiting = ["", "initializing", "pending_deployment", "missing", "active"].includes(status);
    if (!waiting || ops.now() >= deadline)
      throw coded('E_FAILED', `Cloudflare did not activate ${what} (status ${status || "unknown"}); the origin does not require a certificate it is not sending`, { retryable: waiting });
    await ops.sleep(intervalMs);
  }
}

// Associations this run made or replaced go back, unless the edge still demands
// a certificate that only the new one satisfies.
async function restore(c: Config, cf: Cloudflare, ops: typeof originPullOperations,
  touched: { zoneId: string; host: string; certId: string; before?: Association }[]) {
  if (!touched.length) return;
  try {
    const sites = await ops.readProtected(c);
    for (const zoneId of unique(touched.map((t) => t.zoneId))) {
      const uploaded = await listClientCertificates(cf, zoneId);
      const writes: AssociationWrite[] = [];
      for (const t of touched.filter((t) => t.zoneId === zoneId)) {
        const demanding = sites.filter((s) => s.hosts.includes(t.host));
        const previous = t.before && uploaded.find((u) => u.id === t.before!.certId);
        const back = t.before && { hostname: t.host, cert_id: t.before.certId, enabled: t.before.enabled };
        if (!demanding.length) writes.push(back ?? { hostname: t.host, cert_id: t.certId, enabled: null });
        else if (back && t.before!.enabled && previous && demanding.every((s) => s.cas.some((ca) => signedBy(previous.certificate, ca))))
          writes.push(back);
      }
      await writeAssociations(cf, zoneId, writes);
    }
  } catch (error) {
    console.warn(`warning: Cloudflare may still send this server's client certificate for ${touched.map((t) => t.host).join(", ")}. That breaks nothing; the next domain apply corrects it. ${(error as Error).message}`);
  }
}

// Voids this server's associations of hosts that no longer demand a certificate,
// and removes the zone certificate with the last host that uses it.
async function release(c: Config, cf: Cloudflare, state: string, ops: typeof originPullOperations,
  zone: { zone: string; zoneId: string; value: PullState }, hosts: string[], stillWanted: boolean) {
  const sites = await ops.readProtected(c);
  const known = knownIds(zone.value);
  const uploaded = await listClientCertificates(cf, zone.zoneId);
  const ours = (id: string) => known.has(id) || uploaded.some((u) => u.id === id && issuedFor(u.certificate, c.name, zone.zone));
  const now = await readAssociations(cf, zone.zoneId, hosts);
  const voided = hosts.filter((host) => {
    const found = now.get(host);
    return !!found && ours(found.certId) && !sites.some((s) => s.hosts.includes(host));
  });
  await writeAssociations(cf, zone.zoneId, voided.map((hostname) => ({ hostname, cert_id: now.get(hostname)!.certId, enabled: null })));
  if (stillWanted || sites.some((s) => s.hosts.some((h) => inZone(h, zone.zone)))) return false;
  for (const id of known) if (uploaded.some((u) => u.id === id)) await deleteClientCertificate(cf, zone.zoneId, id);
  await ops.drop(state, zone.zone);
  return true;
}
const cleanupWarning = (zone: string, error: unknown) =>
  console.warn(`warning: origin-pull cleanup at Cloudflare for ${zone} did not finish; the next domain apply tries again. ${(error as Error).message}`);

// Undefined when no domain here uses the feature: nothing else then changes.
// Returns once Cloudflare sends a certificate for every host that will demand it.
export async function prepareOriginPull(
  c: Config, state: string, plans: DomainPlan[], cf: Cloudflare, ops = originPullOperations,
): Promise<OriginPull | undefined> {
  const wanted = c.domains.filter((d) => d.originPull);
  const priors = new Map<string, PullState | undefined>();
  for (const zone of unique(c.domains.map((d) => d.zone))) priors.set(zone, await ops.load(state, zone));
  const involved = [...priors.keys()].filter((zone) => priors.get(zone) || wanted.some((d) => d.zone === zone));
  if (!involved.length) return undefined;

  const edge = await ops.readProtected(c);
  const dropped = new Set(c.domains.filter((d) => !d.originPull).map((d) => d.name));
  for (const p of plans) refuseDnsOnly(p.domain, p.dns, edge.flatMap((s) => s.hosts));
  const newly = wanted.some((d) => d.hosts.some((h) => !edge.some((s) => s.hosts.includes(h))));
  let changed = newly || edge.some((s) => dropped.has(s.name));

  // Every zone is read and checked before the first write.
  const zones: (Zone & { listed: ClientCertificate[] })[] = [];
  for (const zone of involved) {
    const zoneId = plans.find((p) => p.domain.zone === zone)!.zoneId;
    const enforced = edge.filter((s) => !dropped.has(s.name) && s.hosts.some((h) => inZone(h, zone)));
    const hosts = unique([...wanted.filter((d) => d.zone === zone).flatMap((d) => d.hosts),
      ...enforced.flatMap((s) => s.hosts).filter((h) => inZone(h, zone))]);
    const listed = hosts.length ? await listClientCertificates(cf, zoneId) : [];
    const before = await readAssociations(cf, zoneId, hosts);
    const known = knownIds(priors.get(zone));
    for (const [host, found] of before) {
      if (!found?.enabled || known.has(found.certId)) continue;
      if (!listed.some((l) => l.id === found.certId && issuedFor(l.certificate, c.name, zone)))
        throw coded('E_DNS_NOT_OWNED', `${host}: Cloudflare already sends a per-hostname client certificate that 2server did not make; remove that association first`);
    }
    zones.push({ zone, zoneId, value: priors.get(zone), hosts, enforced, before, listed, narrow: false });
  }

  const files: Record<string, PullFiles> = {};
  const touched: Parameters<typeof restore>[3] = [];
  try {
    for (const z of zones) {
      if (!z.hosts.length) continue;
      const prior = z.value, now = ops.now();
      const leaf = usable(prior?.current, now) ? prior!.current : usable(prior?.next, now) ? prior!.next! : await ops.generate(c.name, z.zone);
      const value: PullState = prior ? structuredClone(prior) : { version: 1, zone: z.zone, current: structuredClone(leaf), retired: [] };
      const current = value.current.cert === leaf.cert;
      const material = current ? value.current : structuredClone(leaf);
      if (current) {
        if (value.next?.id) value.retired.push(value.next.id);
        delete value.next;
      } else value.next = material;
      // A copy Cloudflare deleted or gave up on will never become active.
      material.id = z.listed.find((l) => !/delet|timed_out/.test(l.status) && sameCertificate(l.certificate, material.cert))?.id;
      z.value = value;
      z.leaf = material;
      await ops.save(state, value);

      z.narrow = current && trustsOnlyCurrent(value, now) && z.hosts.every((h) => sends(z.before.get(h), material.id ?? ""));
      // Dropping a CA changes who may connect, too.
      if (z.narrow && z.enforced.some((s) => s.cas.length > 1)) changed = true;
      const trusted = certificates([material.ca, ...(z.narrow ? [] : [...z.enforced.flatMap((s) => s.cas), ...(prior ? [prior.current.ca] : [])])]).join("");
      for (const d of wanted.filter((d) => d.zone === z.zone)) files[d.name] = { ca: trusted, cert: material.cert, key: material.key };

      // A site that already demands a certificate learns the new CA, proven with
      // a real client, before Cloudflare changes what it sends.
      const widen = z.enforced.filter((s) => !s.cas.some((ca) => sameCertificate(ca, material.ca)));
      if (widen.length) {
        changed = true;
        // client.pem stays what Cloudflare sends, so a run that stops here leaves
        // doctor looking at the right expiry.
        const sent = prior?.current ?? material;
        const next = sent.cert === material.cert ? undefined : { cert: material.cert, key: material.key };
        const published = await ops.publishTrust(c, widen.map((s) => ({ name: s.name, ca: trusted, cert: sent.cert, key: sent.key, next })));
        try {
          await ops.probeOrigin(c, widen.flatMap((s) => s.hosts.map((host) =>
            ({ host, path: "/", expected: "[1-5][0-9][0-9]", client: s.name, next: !!next }))));
        } catch (error) {
          await ops.rollback(c, published);
          throw error;
        }
      }

      if (!material.id) {
        material.id = await uploadClientCertificate(cf, z.zoneId, material.cert, material.key);
        await ops.save(state, value);
      }
      const id = material.id;
      await until(`the client certificate of ${z.zone}`, ops, async () => {
        const found = (await listClientCertificates(cf, z.zoneId)).find((l) => l.id === id);
        return found?.status === "active" ? undefined : found?.status ?? "missing";
      });
      const change = z.hosts.filter((h) => !sends(z.before.get(h), id));
      if (change.length) {
        changed = true;
        touched.push(...change.map((host) => ({ zoneId: z.zoneId, host, certId: id, before: z.before.get(host) })));
        await writeAssociations(cf, z.zoneId, change.map((hostname) => ({ hostname, cert_id: id, enabled: true })));
      }
      await until(`client certificates for ${z.hosts.join(", ")}`, ops, async () => {
        const found = await readAssociations(cf, z.zoneId, z.hosts);
        const waiting = z.hosts.find((h) => !sends(found.get(h), id));
        return waiting === undefined ? undefined : found.get(waiting)?.status ?? "missing";
      });
    }
    if (newly && touched.length) await ops.sleep(settleMs);
  } catch (error) {
    await restore(c, cf, ops, touched);
    throw error;
  }

  return {
    files,
    changed,
    undo: () => restore(c, cf, ops, touched),
    async finish() {
      for (const z of zones) {
        const value = z.value;
        if (!value) continue;
        try {
          if (z.leaf) {
            if (value.current.cert !== z.leaf.cert) {
              if (value.current.id) value.retired.push(value.current.id);
              value.current = z.leaf;
              value.switchedAt = new Date(ops.now()).toISOString();
            }
            value.switchedAt ??= new Date(ops.now()).toISOString();
            delete value.next;
            await ops.save(state, value);
          }
          const gone = c.domains.filter((d) => d.zone === z.zone && !d.originPull).flatMap((d) => d.hosts);
          if (await release(c, cf, state, ops, { ...z, value }, gone, wanted.some((d) => d.zone === z.zone))) continue;
          if (z.narrow && value.retired.length) {
            const uploaded = await listClientCertificates(cf, z.zoneId);
            for (const id of value.retired) if (uploaded.some((u) => u.id === id)) await deleteClientCertificate(cf, z.zoneId, id);
            value.retired = [];
            await ops.save(state, value);
          }
        } catch (error) { cleanupWarning(z.zone, error); }
      }
    },
  };
}

// After a Domain is retired: its DNS and edge site are already gone.
export async function releaseOriginPull(
  c: Config, domain: Domain, state: string, cf: () => Cloudflare, ops = originPullOperations,
) {
  const value = await ops.load(state, domain.zone);
  if (!value) return;
  const others = c.domains.some((d) => d.name !== domain.name && d.zone === domain.zone && d.originPull);
  try {
    const client = cf();
    await release(c, client, state, ops, { zone: domain.zone, zoneId: await client.zone(domain.zone), value }, domain.hosts, others);
  } catch (error) { cleanupWarning(domain.zone, error); }
}

// Why Cloudflare is not as these domains need it, or undefined. `pulls` holds
// the state of each domain whose zone has any.
export async function associationsStale(cf: Cloudflare, plans: DomainPlan[], pulls: Record<string, PullState>) {
  for (const p of plans) {
    const value = pulls[p.domain.name];
    if (!value) continue;
    const found = await readAssociations(cf, p.zoneId, p.domain.hosts);
    if (p.domain.originPull) {
      if (p.domain.hosts.some((h) => !sends(found.get(h), value.current.id ?? "")))
        return `${p.domain.name} client certificate is not active at Cloudflare`;
    } else if (p.domain.hosts.some((h) => found.get(h) && knownIds(value).has(found.get(h)!.certId)))
      return `${p.domain.name} still has an origin-pull association at Cloudflare`;
  }
  return undefined;
}
