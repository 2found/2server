// Authenticated Origin Pulls: what is kept per server and zone, and its rules.
// One client certificate serves every protected host of a zone, because
// Cloudflare allows ten per zone.
import { z } from 'zod';

const material = z.object({
  ca: z.string(), cert: z.string(), key: z.string(),
  // Cloudflare's id, once uploaded.
  id: z.string().optional(),
}).strict();
export type PullMaterial = z.infer<typeof material>;
export const pullStateSchema = z.object({
  version: z.literal(1),
  zone: z.string(),
  // The certificate Cloudflare was last confirmed to send.
  current: material,
  // A renewal that is not yet confirmed at Cloudflare.
  next: material.optional(),
  switchedAt: z.string().optional(),
  // Ids at Cloudflare that were replaced and are not yet deleted.
  retired: z.array(z.string()).default([]),
}).strict();
export type PullState = z.infer<typeof pullStateSchema>;

export const renewBeforeDays = 60;
// The replaced CA stays trusted this long after the switch: nothing documents
// that "active" means every Cloudflare location already sends the new one.
export const oldTrustMs = 3600_000;
export const inZone = (host: string, zone: string) => host === zone || host.endsWith(`.${zone}`);
export const trustsOnlyCurrent = (state: PullState, now: number) =>
  !state.next && !!state.switchedAt && now - Date.parse(state.switchedAt) >= oldTrustMs;

// What the edge release holds for one protected domain: the CAs the origin
// trusts and the certificate Cloudflare is sending, which probes present too.
export interface PullFiles {
  ca: string; cert: string; key: string;
  // A renewal proven at the origin before Cloudflare is told to send it.
  next?: { cert: string; key: string };
}
