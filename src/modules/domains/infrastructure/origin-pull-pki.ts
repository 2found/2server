// The client certificate Cloudflare presents to the origin: a private CA and one
// leaf per server and zone, made here and kept in the portable state. The CA key
// is thrown away, so a renewal makes a new CA.
import { createHash,createPrivateKey,createPublicKey,randomBytes,X509Certificate } from "node:crypto";
import { chmod,rm } from "node:fs/promises";
import { dirname,join } from "node:path";
import { coded } from "../../../shared/domain/codes";
import { stateText } from "../../../shared/infrastructure/operator-state";
import { run } from "../../../shared/infrastructure/process";
import { registerSecrets } from "../../../shared/infrastructure/redact";
import { removeTemp,tempDir } from "../../../shared/infrastructure/temp";
import { privateWrite } from "../../control/infrastructure/files";
import { pullStateSchema,renewBeforeDays,type PullMaterial,type PullState } from "../domain/origin-pull";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
// Also how a certificate of this server is recognised at Cloudflare.
export const caName = (server: string, zone: string) => `2server origin pull ${hash(`${server}\n${zone}`).slice(0, 32)}`;
export const issuedFor = (cert: string, server: string, zone: string) => {
  try { return new X509Certificate(cert).issuer.split("\n").includes(`CN=${caName(server, zone)}`); }
  catch { return false; }
};
export const sameCertificate = (a: string, b: string) => {
  try { return new X509Certificate(a).fingerprint256 === new X509Certificate(b).fingerprint256; }
  catch { return false; }
};
export const signedBy = (cert: string, ca: string) => {
  try { return new X509Certificate(cert).verify(new X509Certificate(ca).publicKey); }
  catch { return false; }
};
export const splitCertificates = (bundle: string) =>
  [...bundle.matchAll(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)].map((m) => `${m[0]}\n`);

export function usable(material: PullMaterial | undefined, now: number): material is PullMaterial {
  if (!material) return false;
  try {
    const leaf = new X509Certificate(material.cert);
    const spki = { type: "spki", format: "pem" } as const;
    return signedBy(material.cert, material.ca) &&
      Date.parse(leaf.validFrom) <= now + 3600_000 && Date.parse(leaf.validTo) > now + renewBeforeDays * 86400_000 &&
      leaf.publicKey.export(spki) === createPublicKey(createPrivateKey(material.key)).export(spki);
  } catch { return false; }
}

export async function generatePull(server: string, zone: string): Promise<PullMaterial> {
  const dir = await tempDir("2server-");
  const at = (file: string) => join(dir, file);
  const request = (name: string, subject: string) => run(["openssl", "req", "-new", "-newkey", "rsa:2048", "-nodes",
    "-keyout", at(`${name}.key`), "-out", at(`${name}.csr`), "-subj", `/CN=${subject}`]);
  try {
    await Bun.write(at("ca.ext"), "basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign\nsubjectKeyIdentifier=hash\n");
    await Bun.write(at("leaf.ext"), "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=clientAuth\nauthorityKeyIdentifier=keyid\n");
    await request("ca", caName(server, zone));
    await run(["openssl", "x509", "-req", "-sha256", "-in", at("ca.csr"), "-signkey", at("ca.key"),
      "-days", "3650", "-extfile", at("ca.ext"), "-out", at("ca.pem")]);
    await request("leaf", "2server origin pull client");
    await run(["openssl", "x509", "-req", "-sha256", "-in", at("leaf.csr"), "-CA", at("ca.pem"), "-CAkey", at("ca.key"),
      "-set_serial", `0x${randomBytes(16).toString("hex")}`, "-days", "365", "-extfile", at("leaf.ext"), "-out", at("leaf.pem")]);
    // What the origin will check, checked before anything depends on it.
    await run(["openssl", "verify", "-CAfile", at("ca.pem"), "-purpose", "sslclient", at("leaf.pem")]);
    const material = {
      ca: splitCertificates(await Bun.file(at("ca.pem")).text())[0]!,
      cert: splitCertificates(await Bun.file(at("leaf.pem")).text())[0]!,
      key: await Bun.file(at("leaf.key")).text(),
    };
    registerSecrets([material.key]);
    if (!usable(material, Date.now())) throw coded("E_FAILED", `The client certificate made for ${zone} failed validation`);
    return material;
  } finally {
    await removeTemp(dir);
  }
}

// Beside the origin certificates, in the one shape an older CLI carries along.
const stateFile = (state: string, zone: string) => join(state, "certificates", `aop-${hash(zone).slice(0, 16)}`, "pair.json");

export async function loadPull(state: string, zone: string): Promise<PullState | undefined> {
  const text = await stateText(stateFile(state, zone));
  if (text === undefined) return undefined;
  let parsed: ReturnType<typeof pullStateSchema.safeParse>;
  try { parsed = pullStateSchema.safeParse(JSON.parse(text)); }
  catch { throw coded("E_FAILED", `The origin-pull certificate state of ${zone} is unreadable`); }
  if (!parsed.success || parsed.data.zone !== zone) throw coded("E_FAILED", `The origin-pull certificate state of ${zone} is unreadable`);
  registerSecrets([parsed.data.current.key, ...(parsed.data.next ? [parsed.data.next.key] : [])]);
  return parsed.data;
}
export async function savePull(state: string, value: PullState): Promise<void> {
  const file = stateFile(state, value.zone);
  await privateWrite(file, JSON.stringify(value));
  await chmod(dirname(file), 0o700);
}
export async function dropPull(state: string, zone: string): Promise<void> {
  await rm(dirname(stateFile(state, zone)), { recursive: true, force: true });
}
