import { randomBytes } from "node:crypto";
import { chmod,mkdir,rename } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../../../../config/application/config";
import { stateText } from '../../../../../shared/infrastructure/operator-state';
import type { Domain } from "../../../../domains/domain/schema";
import { domainSchema } from "../../../../domains/domain/schema";
import { instanceSecret } from '../../../application/instance';
import { extensionProject } from '../../../application/stateful';
import type { AuthMap,Credentials } from "../../../domain/types";
export type { AuthMap,Credentials };
export const monitoringName = "two-server-monitoring";
export const monitoringNameFor=(c:Config)=>c.instance?.name??monitoringName;
export function monitoringSettings(c: Config) {
  const m = c.extensions.monitoring;
  if (!m) return undefined;
  const options = typeof m === "object" ? m : undefined;
  const zones = [
    ...new Set(
      c.domains.filter((d) => d.name !== monitoringNameFor(c)).map((d) => d.zone),
    ),
  ];
  const zone = options?.zone ?? (zones.length === 1 ? zones[0] : undefined);
  if (!zone) throw new Error("Specify extensions.monitoring.zone");
  return {
    zone,
    hostname: options?.hostname ?? `monitor.${zone}`,
    username: options?.username ?? "admin",
    passwordEnv: options?.passwordEnv,
    adoptDns: options?.adoptDns ?? false,
  };
}
export function monitoringDomain(c: Config): Domain | undefined {
  const m = monitoringSettings(c);
  if (!m) return;
  return domainSchema.parse({
    name: monitoringNameFor(c),
    zone: m.zone,
    hosts: [m.hostname],
    cache: "app",
    adoptDns: m.adoptDns,
    requireAuth: true,
    upstream: { kind: "proxy", target: `${extensionProject(c,"prometheus")}:9090` },
  });
}
export function monitoringCredentialPath(state: string,c?:Config) {
  return c?.instance ? join(state,"monitoring",c.instance.name,"credentials.json") : join(state, "monitoring-credentials.json");
}
export async function monitoringAuth(
  c: Config,
  state: string,
  create = true,
): Promise<AuthMap> {
  const m = monitoringSettings(c);
  if (!m) return {};
  const path = monitoringCredentialPath(state,c);
  let password: string, stored: string | undefined;
  if (m.passwordEnv) {
    const value = instanceSecret(c,m.passwordEnv);
    if (
      !value ||
      Buffer.byteLength(value) < 16 ||
      Buffer.byteLength(value) > 72 ||
      /[\r\n\0]/.test(value)
    )
      throw new Error(
        `Monitoring password ${m.passwordEnv} must be 16–72 bytes without newlines`,
      );
    password = value;
  } else if ((stored = await stateText(path)) !== undefined) {
    const saved = JSON.parse(stored);
    if (
      typeof saved.password !== "string" ||
      Buffer.byteLength(saved.password) < 16 ||
      Buffer.byteLength(saved.password) > 72 ||
      /[\r\n\0]/.test(saved.password)
    )
      throw new Error("Invalid saved monitoring credentials");
    if (await Bun.file(path).exists()) await chmod(path, 0o600);
    password = saved.password;
  } else {
    if (!create)
      throw new Error(
        `Monitoring credentials not found at ${path}; use the operator state from deployment`,
      );
    password = randomBytes(32).toString("base64url");
    await mkdir(join(path,".."), { recursive: true, mode: 0o700 });
    await chmod(state, 0o700);
    const temp = path + ".next";
    await Bun.write(
      temp,
      JSON.stringify({ username: m.username, password }, null, 2) + "\n",
      { mode: 0o600 },
    );
    await rename(temp, path);
  }
  return {
    [monitoringNameFor(c)]: {
      username: m.username,
      password,
      passwordHash: await Bun.password.hash(password, {
        algorithm: "bcrypt",
        cost: 12,
      }),
    },
  };
}
