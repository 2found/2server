// The id of one reviewed change. `plan` prints it; `--if-plan` computes it again
// under the server lock and releases only the same one.
export interface PlanSubject {
  server: string;
  resource: string;
  // The desired documents as the server stores them, images already resolved.
  // Secrets appear as references only, never as values.
  before: unknown;
  after: unknown;
  domains: unknown;
}

// Key order must not change the id, and neither may the machine's locale.
export const canonical = (value: unknown): string => JSON.stringify(value, (_key, v) =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : v) ?? 'null';

export async function planId({server, resource, before, after, domains}: PlanSubject): Promise<string> {
  const text = canonical({server, resource, before: before ?? null, after: after ?? null, domains: domains ?? null});
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export const shortPlanId = 12;
export const isPlanId = (value: string) => /^[a-f0-9]{12,64}$/.test(value);
