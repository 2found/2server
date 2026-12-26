// `2srv server maintenance on|off|status`. Takes the whole argv and resolves its
// own connection and `domains` reservation; its only control state is the history.
import { connectionOptions, options } from "../../../shared/cli/control-options";
import type { CommandResult } from "../../../shared/cli/result";
import { CliError } from "../../../shared/domain/errors";
import { markChanging, settle, tracked } from "../../../shared/infrastructure/interrupt";
import { setSshTransport } from "../../../shared/infrastructure/process";
import type { Config } from "../../config/application/config";
import { readConfig } from "../../config/infrastructure/file";
import { appendHistory, failureCode, historyRecord } from "../../control/application/history";
import { recordLocked } from "../../control/application/history-aside";
import { acquire, fetchSnapshot, lockGuard, lockWaitMs, release } from "../../control/application/snapshot";
import { connection } from "../../control/infrastructure/connection";
import { findConnection } from "../../control/infrastructure/files";
import { withExtensionDomains } from "../../extensions/application/registry";
import { clearMaintenance, maxPageBytes, readMaintenance, requireDomainNames, setMaintenance } from "../application/maintenance";
import type { MaintenanceState } from "../domain/switch";
import { probePublic } from "../infrastructure/verify";
import { probePath } from '../domain/schema';

export const maintenanceCliOperations = {
  findConnection,
  connection,
  fetchSnapshot,
  readConfig,
  acquire,
  release,
  record: appendHistory,
  set: setMaintenance,
  clear: clearMaintenance,
  read: readMaintenance,
  probe: probePublic,
  sleep: (ms: number) => Bun.sleep(ms),
};

const help = "Use server maintenance on [--domains a,b] [--retry-after 300] [--page FILE] [--apply] | off [--domains a,b] [--apply] | status";
const usage = (message: string) => new CliError("E_USAGE", message, { exit: 2 });
const listed = (items: string[]) =>
  items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items.join("");

function parse(args: string[]) {
  const tail = args.slice(2).filter((a) => a !== "--json");
  try {
    const { opts, rest } = connectionOptions(tail);
    const [action, ...flags] = rest;
    if (action !== "on" && action !== "off" && action !== "status") throw usage(help);
    const extra = { on: ["--domains", "--retry-after", "--page", "--apply"], off: ["--domains", "--apply"], status: [] };
    return { action, conn: opts, o: options(flags, ["-f", ...extra[action]]) };
  } catch (e) {
    // The connection and option readers explain their own grammar; say this command's.
    throw e instanceof CliError && e.code !== 'E_USAGE' ? e : usage(help);
  }
}

async function settings(o: Record<string, string>) {
  const retry = o["--retry-after"] ?? "300";
  const retryAfterSeconds = Number(retry);
  if (!/^\d+$/.test(retry) || retryAfterSeconds < 1 || retryAfterSeconds > 86400)
    throw usage("--retry-after takes 1 to 86400 seconds");
  if (o["--page"] === undefined) return { retryAfterSeconds };
  const file = Bun.file(o["--page"]);
  if (!(await file.exists()) || !file.size || file.size > maxPageBytes)
    throw usage("--page takes one HTML file of at most 64 KiB");
  return { retryAfterSeconds, page: await file.text() };
}

export async function maintenanceCommand(args: string[]): Promise<CommandResult> {
  const ops = maintenanceCliOperations;
  const { action, conn, o } = parse(args);
  const names = o["--domains"]?.split(",").map((n) => n.trim()).filter(Boolean);
  if (names && !names.length) throw usage("--domains takes a comma-separated list of domain names");
  const wanted = action === "on" ? await settings(o) : undefined;
  tracked();
  let load: () => Promise<Config>;
  if (o["-f"]) {
    if (Object.keys(conn).length) throw usage("Use an SSH connection OR -f server.json");
    load = () => ops.readConfig(o["-f"]!);
  } else {
    if (!Object.keys(conn).length) {
      const saved = await ops.findConnection();
      if (!saved) throw new CliError("E_NOT_CONNECTED", "No VM connection; use --ssh, --connection or -f server.json", { exit: 4 });
      conn["--connection"] = saved;
    }
    const ssh = await ops.connection(conn);
    load = async () => {
      const { config } = await ops.fetchSnapshot({ ssh } as Config);
      return { ...config, ssh };
    };
    setSshTransport(ssh);
  }
  try {
    let c = await load();
    const command = `server maintenance ${action}`;
    const result = (data: unknown, lines: string[], warnings: string[] = []): CommandResult => ({
      command, server: c.name, data, warnings, lines,
    });
    const hostsOf = (domains: string[]) =>
      withExtensionDomains(c).domains.filter((d) => domains.includes(d.name)).flatMap((d) => d.hosts);
    // A held domain that left the configuration still shows by its name.
    const shown = (domains: string[]) => [
      ...hostsOf(domains),
      ...domains.filter((n) => !withExtensionDomains(c).domains.some((d) => d.name === n)),
    ];

    if (action === "status") {
      const state = await ops.read(c);
      return result(state, [
        state.on
          ? `Maintenance page on since ${state.since} (503, Retry-After ${state.retryAfterSeconds}): ${shown(state.domains).join(", ")}`
          : "Maintenance page off.",
      ]);
    }

    // Only a server move uses the page on an existing Caddy: it names the hand-written sites it cannot cover.
    if (c.edge.mode === "existing") throw usage("The maintenance page needs edge.mode managed; this server uses an existing Caddy");

    if (!o["--apply"]) {
      if (action === "on") {
        if (names) requireDomainNames(c, names);
        const domains = names ?? withExtensionDomains(c).domains.map((d) => d.name);
        const hosts = hostsOf(domains);
        return result({ state: "preview", domains, hosts, retryAfterSeconds: wanted!.retryAfterSeconds }, [
          `Show the maintenance page (503, Retry-After ${wanted!.retryAfterSeconds}) on ${hosts.length} domain${hosts.length === 1 ? "" : "s"}: ${hosts.join(", ") || "none"}`,
          "Apps keep running. Nothing changed. Pass --apply to run it.",
        ]);
      }
      const state = await ops.read(c);
      if (names) requireDomainNames(c, names, state.domains);
      const domains = state.domains.filter((n) => !names || names.includes(n));
      const hosts = shown(domains);
      return result({ state: "preview", domains, hosts }, domains.length
        ? [`Turn the maintenance page off on: ${hosts.join(", ")}`, "Nothing changed. Pass --apply to run it."]
        : ["Maintenance page is already off there."]);
    }

    const asked = crypto.randomUUID();
    const entry = (code?: string) => historyRecord({ action: command, resource: "server", ok: !code, ...(code ? { code } : {}) });
    const held = lockGuard(c, asked, undefined, o["-f"] ? undefined : (code) => recordLocked(c, asked, entry(code)));
    const token = await ops.acquire(c, command, ["domains"], lockWaitMs(), asked).catch((error) => { held.drop(); throw error; });
    let before: MaintenanceState | undefined;
    let after: MaintenanceState;
    try {
      // Read again under the reservation: a deploy may have added a domain.
      c = await load();
      if (action !== "on") before = await ops.read(c);
      await markChanging();
      // A server that is only a local manifest keeps no history.
      // Saved and marked in one step, so a signal adds no second record.
      const record = (failure?: unknown) => settle(async () => {
        if (!o["-f"]) await ops.record(c, token, entry(failure ? failureCode(failure) : undefined), true);
        held.saved();
      });
      try { after = action === "on" ? await ops.set(c, { ...wanted!, domains: names ?? "all" }) : await ops.clear(c, names); }
      catch (error) { await record(error); throw error; }
      await record();
    } finally {
      try { await ops.release(c, token); }
      catch { throw new CliError("E_PARTIAL", "VM lock release failed; run server lock to inspect it", { exit: 5 }); }
      finally { held.drop(); }
    }

    if (action === "on") {
      const missing = (names ? [] : withExtensionDomains(c).domains.map((d) => d.name)).filter((n) => !after.domains.includes(n));
      return result(
        after,
        [after.on ? `Maintenance page on: ${shown(after.domains).join(", ")}` : "No published domain; the maintenance page is not shown."],
        missing.map((n) => `${n} is not published yet, so it shows no maintenance page`),
      );
    }
    const restored = before!.domains.filter((n) => !after.domains.includes(n));
    if (!restored.length) return result(after, ["Maintenance page is already off there."]);
    // Report what the public sees now; a slow upstream does not undo `off`.
    const warnings: string[] = [];
    const answers = new Map<number, string[]>();
    await Promise.all(withExtensionDomains(c).domains.filter((d) => restored.includes(d.name)).flatMap((d) => d.hosts.map(async (host) => {
      const url = `https://${host.replace(/^\*\./, "2server-check.")}${d.requireAuth ? "/-/ready" : probePath(d, c.apps)}`;
      let status = 0;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await ops.sleep(2000);
        status = (await ops.probe(url)).status;
        if (status > 0 && status < 500) break;
      }
      const ok = (status >= 200 && status < 400) || (d.requireAuth && status === 401) || (d.cache !== "app" && status === 404);
      if (ok) answers.set(status, [...(answers.get(status) ?? []), host]);
      else warnings.push(`${host}: public check ${status ? `answered ${status}` : "could not connect"}`);
    })));
    return result(after, [
      ["Maintenance page off.", ...[...answers].map(([status, hosts]) => `${listed(hosts.sort())} answer${hosts.length === 1 ? "s" : ""} ${status}.`)].join(" "),
      ...(after.on ? [`Still on: ${shown(after.domains).join(", ")}`] : []),
    ], warnings);
  } finally {
    setSshTransport();
  }
}
