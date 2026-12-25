import { CliError } from "../../../shared/domain/errors";
import { remote } from "../../../shared/infrastructure/process";
import type { Config } from "../../config/application/config";
import { withExtensionDomains } from "../../extensions/application/registry";
import type { MaintenanceOptions, MaintenanceState } from "../domain/switch";
import { edgeRoot, preflightEdge, upload } from "../infrastructure/edge";
import {
  clearMaintenanceScript,
  maintenancePage,
  maintenanceSite,
  readMaintenanceScript,
  setMaintenanceScript,
} from "../infrastructure/maintenance";

export const maintenanceOperations = {
  preflight: (c: Config) => preflightEdge(c, false),
  upload,
  execute: remote,
};
export const maxPageBytes = 64 * 1024;
const off = (): MaintenanceState => ({ on: false, domains: [] });
const usage = (message: string) => new CliError("E_USAGE", message, { exit: 2 });

function requireManaged(c: Config) {
  if (c.edge.mode === "existing")
    throw usage("The maintenance page needs edge.mode managed; this server uses an existing Caddy");
}
// Extension domains (monitoring and others) are domains of the server too.
export function requireDomainNames(c: Config, requested: string[], also: string[] = []) {
  const known = withExtensionDomains(c).domains.map((d) => d.name);
  const unknown = requested.find((n) => !known.includes(n) && !also.includes(n));
  if (unknown !== undefined)
    throw usage(`no domain named ${unknown}; this server has: ${known.join(", ") || "none"}`);
}

export async function readMaintenance(c: Config): Promise<MaintenanceState> {
  if (c.edge.mode === "existing") return off();
  return JSON.parse(await maintenanceOperations.execute(c, readMaintenanceScript(c))) as MaintenanceState;
}

// Safe to run again: held domains stay held and take the latest retry, marker
// and page. `all` means every domain that is published on the edge.
export async function setMaintenance(c: Config, options: MaintenanceOptions): Promise<MaintenanceState> {
  requireManaged(c);
  const { retryAfterSeconds, page = maintenancePage } = options;
  const marker = options.marker ?? crypto.randomUUID().slice(0, 8);
  if (!Number.isInteger(retryAfterSeconds) || retryAfterSeconds < 1 || retryAfterSeconds > 86400)
    throw usage("Retry-After must be a whole number of seconds from 1 to 86400");
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(marker)) throw usage("The maintenance marker allows letters, digits, . _ - only");
  if (!page.trim() || Buffer.byteLength(page) > maxPageBytes) throw usage("The maintenance page must be 1 byte to 64 KiB of HTML");
  const full = withExtensionDomains(c);
  const names = full.domains.map((d) => d.name);
  const all = options.domains === "all";
  const requested = options.domains === "all" ? names : [...new Set(options.domains)];
  requireDomainNames(c, requested);
  if (!requested.length) {
    if (all) return off();
    throw usage("Name at least one domain");
  }
  await maintenanceOperations.preflight(full);
  const release = crypto.randomUUID();
  await maintenanceOperations.upload(
    full,
    {
      "maintenance/index.html": page,
      ...Object.fromEntries(names.map((n) => [`maintenance/${n}.caddy`, maintenanceSite(n, retryAfterSeconds, marker)])),
    },
    `${edgeRoot}/releases/${release}`,
  );
  const result = JSON.parse(
    await maintenanceOperations.execute(full, setMaintenanceScript(full, release, requested, !all, retryAfterSeconds, marker)),
  ) as MaintenanceState & { unpublished?: string };
  if (result.unpublished) throw usage(`${result.unpublished} is not published on this server yet; deploy it first`);
  return result;
}

export async function clearMaintenance(c: Config, domains?: string[]): Promise<MaintenanceState> {
  requireManaged(c);
  if (domains) {
    // A held domain can be restored even after it left the configuration.
    const held = domains.every((n) => withExtensionDomains(c).domains.some((d) => d.name === n))
      ? []
      : (await readMaintenance(c)).domains;
    requireDomainNames(c, domains, held);
  }
  await maintenanceOperations.preflight(c);
  return JSON.parse(
    await maintenanceOperations.execute(c, clearMaintenanceScript(c, crypto.randomUUID(), domains)),
  ) as MaintenanceState;
}
