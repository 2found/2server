// Cloudflare per-hostname Authenticated Origin Pulls. Responses may echo the
// private key: take named fields, never log a result.
import { CloudflareError,readAll,type Cloudflare } from "./cloudflare";

const root = (zoneId: string) => `/zones/${zoneId}/origin_tls_client_auth/hostnames`;
export type ClientCertificate = { id: string; certificate: string; status: string };
export type Association = { certId: string; enabled: boolean; status: string };
// `enabled: null` voids the association.
export type AssociationWrite = { hostname: string; cert_id: string; enabled: boolean | null };

export async function listClientCertificates(cf: Cloudflare, zoneId: string): Promise<ClientCertificate[]> {
  const rows = await cf.call<ClientCertificate[] | null>("GET", `${root(zoneId)}/certificates?per_page=50`);
  return (rows ?? []).map(({ id, certificate, status }) => ({ id, certificate, status }));
}
export async function uploadClientCertificate(cf: Cloudflare, zoneId: string, certificate: string, key: string) {
  const { id } = await cf.call<{ id: string }>("POST", `${root(zoneId)}/certificates`, { certificate, private_key: key });
  return id;
}
export async function deleteClientCertificate(cf: Cloudflare, zoneId: string, id: string) {
  await cf.call("DELETE", `${root(zoneId)}/certificates/${encodeURIComponent(id)}`);
}
// Undefined: Cloudflare holds no association for this hostname. What it answers
// for one that never had any is not documented, so 400 and 404 both mean that.
export async function readAssociation(cf: Cloudflare, zoneId: string, host: string): Promise<Association | undefined> {
  let row: { cert_id?: string; enabled?: boolean | null; status?: string } | null;
  try { row = await cf.call("GET", `${root(zoneId)}/${encodeURIComponent(host)}`); }
  catch (error) {
    if (error instanceof CloudflareError && [400, 404].includes(error.status)) return undefined;
    throw error;
  }
  return row?.cert_id && typeof row.enabled === "boolean"
    ? { certId: row.cert_id, enabled: row.enabled, status: row.status ?? "" }
    : undefined;
}
export async function readAssociations(cf: Cloudflare, zoneId: string, hosts: string[]) {
  const found = await readAll(hosts, (host) => readAssociation(cf, zoneId, host), 4);
  return new Map(hosts.map((host, i) => [host, found[i]]));
}
export async function writeAssociations(cf: Cloudflare, zoneId: string, config: AssociationWrite[]) {
  if (config.length) await cf.call("PUT", root(zoneId), { config });
}
export const sends = (a: Association | undefined, certId: string) =>
  !!a && a.enabled && a.certId === certId && a.status === "active";
