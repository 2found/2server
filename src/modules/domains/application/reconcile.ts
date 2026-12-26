import { configSchema,type Config } from "../../config/application/config";
import type { AuthMap } from "../../extensions/domain/types";
import { type Domain } from "../domain/schema";
import { certificate } from "../infrastructure/certificates";
import {
applyPolicies,
Cloudflare,
inspectDomains,
publishDns,
requireCloudflareToken,
type DomainPlan,
} from "../infrastructure/cloudflare";
import { installDomains,rollbackDomains,verifyOrigin } from "../infrastructure/edge";
import { resolveOrigin } from '../infrastructure/origin';
import { prepareOriginPull,refuseDnsOnly } from './origin-pull';
import { verifyPublic } from "../infrastructure/verify";
// Shared by domain reconciliation and extension deployment: the latter supplies
// only its own domain and merges the release instead of replacing other sites.
export const domainOperations = {
  certificate,
  originPull: prepareOriginPull,
  applyPolicies,
  installDomains,
  verifyOrigin,
  rollbackDomains,
  publishDns,
  verifyPublic,
};
const newRecordAttempts = 40; // 3 seconds apart
export async function reconcileDomains(
  c: Config,
  state: string,
  cf: Cloudflare,
  plans: DomainPlan[],
  auth: AuthMap = {},
  merge = false,
  ops = domainOperations,
) {
  const token = requireCloudflareToken(c.cloudflare.originTokenEnv);
  const pairs: Record<string, { cert: string; key: string }> = {};
  for (const d of c.domains)
    pairs[d.name] = await ops.certificate(new Cloudflare(token), d, state);
  await ops.applyPolicies(cf, plans);
  // Before the edge may demand a client certificate, Cloudflare already sends it.
  const pull = await ops.originPull(c, state, plans, new Cloudflare(token));
  let release: string;
  try {
    release = await ops.installDomains(c, pairs, auth, merge, pull?.files);
  } catch (error) {
    await pull?.undo();
    throw error;
  }
  try {
    await ops.verifyOrigin(c, auth);
  } catch (error) {
    await ops.rollbackDomains(c, release);
    await pull?.undo();
    throw error;
  }
  try {
    await ops.publishDns(cf, c, plans);
    // The name servers may not all answer a record made just now, for a minute or so.
    const fresh = plans.some(p => p.dns.some(d => d.change));
    await ops.verifyPublic(c, undefined, fresh ? newRecordAttempts : undefined, undefined, auth);
  } catch (error) {
    // A public failure may only be DNS still spreading, so the release normally
    // stays. Not when this run changed who may connect.
    if (pull?.changed) {
      console.warn("warning: this run changed who may connect to the origin, so it is returned to the release before");
      await ops.rollbackDomains(c, release);
      await pull.undo();
    }
    throw error;
  }
  await pull?.finish();
  return release;
}
export function cloudflareClient(c: Config) {
  return new Cloudflare(requireCloudflareToken(c.cloudflare.tokenEnv));
}
// Source plans must exercise the same DNS ownership/zone checks as publication,
// before a successful application rollout can be followed by a predictable error.
// Returns what it printed, for the plan id.
export async function planSourceDomains(c: Config, domains: Domain[]): Promise<unknown> {
  if (!domains.length) return [];
  for (const next of domains) {
    const old = c.domains.find(d => d.name === next.name);
    if (old && (old.zone !== next.zone || old.hosts.some(h => !next.hosts.includes(h))))
      throw new Error('Retire old hosts explicitly before changing zone/removing hosts');
  }
  const updated = configSchema.parse({...c, domains:[...c.domains.filter(d => !domains.some(next => next.name === d.name)), ...domains]});
  requireCloudflareToken(c.cloudflare.originTokenEnv);
  const cf = cloudflareClient(c);
  await resolveOrigin(updated);
  const plans = await inspectDomains(cf, {...updated,domains});
  const summary = plans.map(p => {
    const old = c.domains.find(d => d.name === p.domain.name);
    // The same refusal the apply would give, before an app rollout succeeds.
    if (!old?.originPull) refuseDnsOnly(p.domain, p.dns);
    return {domain:p.domain.name,zone:p.domain.zone,
      dns:p.dns.map(d=>({host:d.host,action:d.change?'upsert':'keep'})),
      ssl:p.sslChange?'set zone Full (strict)':'keep strict',cache:p.domain.cache,
      ...(p.domain.originPull || old?.originPull ? {
        originPull: !p.domain.originPull ? 'stop requiring the Cloudflare client certificate'
          : old?.originPull ? 'keep' : 'require the Cloudflare client certificate',
        tokenPermission: 'SSL and Certificates: Edit',
      } : {})};
  });
  console.log(JSON.stringify(summary,null,2));
  return summary;
}
export { inspectDomains };
