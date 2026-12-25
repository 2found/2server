// Moves the DNS records 2server owns from one origin address to another, and back.
import { isIP } from "node:net";
import { CliError } from "../../../shared/domain/errors";
import type { Config } from "../../config/application/config";
import { withExtensionDomains } from "../../extensions/application/registry";
import type { DnsChange, DnsPlan } from "../domain/switch";
import type { Cloudflare } from "../infrastructure/cloudflare";
import { probePublic } from "../infrastructure/verify";
import { cloudflareClient } from "./reconcile";

export const switchOperations = {
  client: cloudflareClient,
  probe: probePublic,
  sleep: (ms: number) => Bun.sleep(ms),
};

type Row = { id: string; name: string; type: string; content: string; comment?: string };
const pageSize = 1000;
// Cloudflare's Free plan limit for one batch call.
const batchSize = 200;

async function zoneRecords(cf: Cloudflare, zoneId: string) {
  const rows: Row[] = [];
  for (let page = 1; ; page++) {
    const found = await cf.call<Row[]>("GET", `/zones/${zoneId}/dns_records?per_page=${pageSize}&page=${page}`);
    rows.push(...found);
    if (found.length < pageSize) return rows;
  }
}

// Reads only. A record changes when it is an A record with our comment for that
// domain and it points at `from`.
export async function planOriginSwitch(c: Config, from: string, to: string): Promise<DnsPlan> {
  if (isIP(from) !== 4 || isIP(to) !== 4 || from === to)
    throw new CliError("E_USAGE", "A DNS switch needs two different IPv4 addresses", { exit: 2 });
  const domains = withExtensionDomains(c).domains;
  const plan: DnsPlan = { changes: [], kept: [], stale: [], blockers: [] };
  if (!domains.length) return plan;
  const cf = switchOperations.client(c);
  const ours = `2server:${c.name}:`;
  for (const zone of new Set(domains.map((d) => d.zone))) {
    const zoneId = await cf.zone(zone);
    const all = await zoneRecords(cf, zoneId);
    const records = all.filter((r) => ["A", "AAAA", "CNAME"].includes(r.type));
    const seen = new Set<string>();
    for (const domain of domains.filter((d) => d.zone === zone))
      for (const host of domain.hosts) {
        const rows = records.filter((r) => r.name.toLowerCase() === host.toLowerCase());
        if (!rows.length) plan.kept.push(`${host}: no DNS record`);
        for (const row of rows) {
          seen.add(row.id);
          const owned = row.comment === ours + domain.name;
          if (owned && row.type === "A" && row.content === from)
            plan.changes.push({ domain: domain.name, zone, zoneId, host, recordId: row.id, from, to });
          else if (owned && row.type === "A" && row.content === to) plan.kept.push(`${host}: already points to ${to}`);
          else if (owned)
            plan.blockers.push({ host, reason: `${row.type} record points to ${row.content}, not to this server, although 2server created it` });
          // It would still point at the old server after the move.
          else if (row.type === "A" && row.content === from)
            plan.blockers.push({ host, reason: `points to this server, but the record is not marked as created by 2server for domain ${domain.name}` });
          else plan.kept.push(`${host}: ${row.type} record to ${row.content} is not 2server's`);
        }
      }
    // The rest of the zone: one that uses the old address is named, others are counted.
    const others = new Map<string, number>();
    for (const row of all) {
      if (seen.has(row.id)) continue;
      const mine = row.comment?.startsWith(ours) && row.type !== "TXT", old = row.type === "A" && row.content === from;
      if (old) plan.stale!.push(row.name);
      if (mine || old)
        plan.kept.push(`${row.name}: ${mine ? "2server record, but no configured domain uses this host" : "no configured domain uses this host"}${old ? `; it keeps pointing to ${from}` : ""}`);
      else others.set(row.type, (others.get(row.type) ?? 0) + 1);
    }
    if (others.size)
      plan.kept.push(`${zone}: other records, not touched: ${[...others].map(([type, count]) => `${count} ${type}`).join(", ")}`);
  }
  return plan;
}

const batches = <T>(items: T[]) =>
  Array.from({ length: Math.ceil(items.length / batchSize) }, (_, i) => items.slice(i * batchSize, (i + 1) * batchSize));

// Splits one zone's changes by what the zone holds now: `write` needs a patch,
// `foreign` is no longer ours to touch, the rest already has the target content.
async function inspectZone(c: Config, cf: Cloudflare, zoneId: string, changes: DnsChange[], target: "from" | "to") {
  const records = await zoneRecords(cf, zoneId);
  const write: DnsChange[] = [];
  const foreign: string[] = [];
  for (const change of changes) {
    const row = records.find((r) => r.id === change.recordId);
    if (
      !row ||
      row.type !== "A" ||
      row.comment !== `2server:${c.name}:${change.domain}` ||
      (row.content !== change.from && row.content !== change.to)
    )
      // On the way back, one set to the old address by hand is as good as returned.
      (target === "from" && records.some((r) => r.type === "A" && r.name === change.host && r.content === change.from)) || foreign.push(change.host);
    else if (row.content !== change[target]) write.push(change);
  }
  return { write, foreign };
}

async function writeZone(cf: Cloudflare, zoneId: string, changes: DnsChange[], target: "from" | "to") {
  for (const batch of batches(changes))
    await cf.call("POST", `/zones/${zoneId}/dns_records/batch`, {
      patches: batch.map((change) => ({ id: change.recordId, content: change[target] })),
    });
}

const byZone = (plan: DnsPlan) =>
  [...new Set(plan.changes.map((c) => c.zoneId))].map(
    (zoneId) => [zoneId, plan.changes.filter((c) => c.zoneId === zoneId)] as const,
  );

// One batch per zone, which Cloudflare applies in one transaction. Every zone is
// checked before the first write; a failed write returns all records.
export async function applyOriginSwitch(c: Config, plan: DnsPlan): Promise<void> {
  if (plan.blockers.length)
    throw new CliError("E_DNS_NOT_OWNED", `DNS needs a decision first: ${plan.blockers.map((b) => `${b.host} ${b.reason}`).join("; ")}`, {
      exit: 3,
      details: { blockers: plan.blockers },
    });
  if (!plan.changes.length) return;
  const cf = switchOperations.client(c);
  const zones: [string, DnsChange[]][] = [];
  const foreign: string[] = [];
  for (const [zoneId, changes] of byZone(plan)) {
    const found = await inspectZone(c, cf, zoneId, changes, "to");
    zones.push([zoneId, found.write]);
    foreign.push(...found.foreign);
  }
  if (foreign.length)
    throw new CliError("E_DNS_NOT_OWNED", `DNS changed since the preview: ${foreign.join(", ")}; no record was changed`, {
      exit: 3,
      details: { hosts: foreign },
    });
  try {
    for (const [zoneId, changes] of zones) await writeZone(cf, zoneId, changes, "to");
  } catch (error) {
    // The failed batch may have landed with its answer lost, so revert them all.
    await revertOriginSwitch(c, plan);
    throw new CliError("E_FAILED", `DNS switch failed and the records are back: ${(error as Error).message}`, {
      retryable: true,
    });
  }
}

// Returns every record that is still ours, even when another cannot be.
export async function revertOriginSwitch(c: Config, plan: DnsPlan): Promise<void> {
  if (!plan.changes.length) return;
  const cf = switchOperations.client(c);
  const failed: string[] = [];
  for (const [zoneId, changes] of byZone(plan)) {
    try {
      const { write, foreign } = await inspectZone(c, cf, zoneId, changes, "from");
      failed.push(...foreign);
      await writeZone(cf, zoneId, write, "from");
    } catch {
      failed.push(...changes.map((change) => change.host));
    }
  }
  if (failed.length)
    throw new CliError("E_PARTIAL", `These DNS records were not returned: ${failed.join(", ")}`, {
      exit: 5,
      retryable: true,
      hint: `Set them to ${plan.changes[0]!.from} in Cloudflare, or run the command again`,
      details: { hosts: failed },
    });
}

// Proxied records resolve to Cloudflare before and after a switch, so only the
// response can tell which origin answered.
export async function waitForMarker(c: Config, hosts: string[], marker: string, seconds = 180): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  let pending = [...new Set(hosts)];
  for (;;) {
    const answers = await Promise.all(
      pending.map((host) => switchOperations.probe(`https://${host.replace(/^\*\./, "2server-check.")}/`)),
    );
    pending = pending.filter((_, i) => answers[i]!.marker !== marker);
    if (!pending.length) return;
    if (Date.now() >= deadline) break;
    await switchOperations.sleep(2000);
  }
  throw new CliError("E_DNS_VERIFY", `public HTTPS for ${pending.join(", ")} still answers from another origin`, {
    retryable: true,
    details: { hosts: pending, server: c.name },
  });
}
