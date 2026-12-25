// The real CLI with stand-ins for the sibling tickets of this phase, which are
// not in this tree. Run as `bun move-cli.ts ARGS`, like src/cli.ts.
//   MOVE_DNS      JSON file host → address: the "Cloudflare zone"
//   MOVE_CLIENT   container on the hosts' network that asks them as a visitor would
//   MOVE_DNS_FAIL the switch never becomes visible while this file exists
//   MOVE_KILL     STEP:OPERATION:before|after, SIGKILL to this process there
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Config } from '../../../src/modules/config/application/config';
import type { DnsPlan, MaintenanceOptions, MaintenanceState } from '../../../src/modules/domains/domain/switch';
import { moveOperations } from '../../../src/modules/move/application/operations';
import { stepRunners } from '../../../src/modules/move/application/steps';
import type { MoveStep } from '../../../src/modules/move/domain/journal';
import { CliError } from '../../../src/shared/domain/errors';
import { remote } from '../../../src/shared/infrastructure/process';
import { testInventory } from './move-inventory';

const ops = moveOperations as unknown as Record<string, (...args: any[]) => any>;
const records = (): Record<string, string> => JSON.parse(readFileSync(process.env.MOVE_DNS!, 'utf8'));
const save = (next: Record<string, string>) => writeFileSync(process.env.MOVE_DNS!, JSON.stringify(next));
const hostsOf = (c: Config) => c.domains.flatMap(d => d.hosts.map(host => ({ host, domain: d })));

// Status line and headers of https://HOST/ at the address its record names.
async function visit(host: string): Promise<string> {
  const p = Bun.spawn(['docker', 'exec', process.env.MOVE_CLIENT!, 'curl', '-sk', '--max-time', '10', '-o', '/dev/null', '-D', '-',
    '--resolve', `${host}:443:${records()[host]}`, `https://${host}/`], { stdout: 'pipe', stderr: 'ignore' });
  const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  return out.replaceAll('\r', '').toLowerCase();
}
async function seen(hosts: string[], expected: (reply: string) => boolean, seconds: number, failure: string): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  for (const host of hosts) {
    while (!expected(await visit(host))) {
      if (Date.now() > deadline) throw new CliError('E_DNS_VERIFY', `${failure} for ${host}`);
      await Bun.sleep(300);
    }
  }
}

// STAND-IN: move-inventory's `moveInventory` replaces this import.
ops.moveInventory = async (from: Config) => testInventory(from);

// STAND-IN: edge-switch's `planOriginSwitch` (domains/infrastructure) replaces this.
ops.planOriginSwitch = async (c: Config, from: string, to: string): Promise<DnsPlan> => {
  const now = records();
  return {
    changes: hostsOf(c).filter(h => now[h.host] === from).map(h => ({ domain: h.domain.name, zone: h.domain.zone, zoneId: 'zone',
      host: h.host, recordId: h.host, from, to })),
    kept: hostsOf(c).filter(h => now[h.host] === to).map(h => h.host),
    blockers: hostsOf(c).filter(h => now[h.host] !== from && now[h.host] !== to).map(h => ({ host: h.host, reason: 'points somewhere else' })),
  };
};
// STAND-IN: edge-switch's `applyOriginSwitch` and `revertOriginSwitch` replace these two.
ops.applyOriginSwitch = async (_c: Config, plan: DnsPlan) => save({ ...records(), ...Object.fromEntries(plan.changes.map(x => [x.host, x.to])) });
ops.revertOriginSwitch = async (_c: Config, plan: DnsPlan) => save({ ...records(), ...Object.fromEntries(plan.changes.map(x => [x.host, x.from])) });
// STAND-IN: edge-switch's `waitForMarker` replaces this.
ops.waitForMarker = async (_c: Config, hosts: string[], marker: string) => {
  if (process.env.MOVE_DNS_FAIL && existsSync(process.env.MOVE_DNS_FAIL))
    throw new CliError('E_DNS_VERIFY', `public HTTPS for ${hosts[0]} still answers from another origin`);
  await seen(hosts, r => /^http\/[\d.]+ 503/.test(r) && r.includes(`x-2server-maintenance: ${marker}`), 30, 'the maintenance marker is not visible');
};
// STAND-IN: stands where `verifyPublic` (domains/infrastructure/verify) asks public DNS.
ops.verifyPublic = async (c: Config) => seen(hostsOf(c).map(h => h.host), r => /^http\/[\d.]+ 200/.test(r), 30, 'public HTTPS does not answer 200');

// STAND-IN: edge-switch's `setMaintenance` and `clearMaintenance` replace these two.
// Each live site file is parked beside a 503 site for the same hosts.
ops.setMaintenance = async (c: Config, o: MaintenanceOptions): Promise<MaintenanceState> => {
  await remote(c, `set -euo pipefail
cd /opt/2server/edge/current
${c.domains.map(d => `[ -e sites/${d.name}.live ] || cp sites/${d.name}.caddy sites/${d.name}.live
cat > sites/${d.name}.caddy <<'CADDY'
${d.hosts.join(', ')} {
  tls /etc/2server/current/tls/${d.name}/cert.pem /etc/2server/current/tls/${d.name}/key.pem
  header X-2server-Maintenance ${o.marker ?? 'on'}
  header Retry-After ${o.retryAfterSeconds}
  respond "maintenance" 503
}
CADDY`).join('\n')}
docker exec ${c.edge.container} caddy reload --config ${c.edge.configPath} >/dev/null 2>&1
`);
  return { on: true, domains: c.domains.map(d => d.name) };
};
ops.clearMaintenance = async (c: Config): Promise<MaintenanceState> => {
  await remote(c, `set -euo pipefail
cd /opt/2server/edge/current
${c.domains.map(d => `[ ! -e sites/${d.name}.live ] || mv -f sites/${d.name}.live sites/${d.name}.caddy`).join('\n')}
docker exec ${c.edge.container} caddy reload --config ${c.edge.configPath} >/dev/null 2>&1
`);
  return { on: false, domains: [] };
};

// The kill switch: as abrupt as a closed laptop, with no cleanup of any kind.
const [step, operation, when] = (process.env.MOVE_KILL ?? '').split(':');
if (step) {
  let current = '';
  for (const name of Object.keys(stepRunners) as MoveStep[]) {
    const run = stepRunners[name];
    stepRunners[name] = m => { current = name; return run(m); };
  }
  const real = ops[operation!];
  if (!real || !(step in stepRunners) || !['before', 'after'].includes(when!)) throw new Error('Unknown MOVE_KILL');
  const die = async (at: string) => {
    if (current !== step || when !== at) return;
    console.error(`killed ${process.env.MOVE_KILL}`);
    process.kill(process.pid, 'SIGKILL');
    await new Promise(() => {});
  };
  ops[operation!] = async (...args: any[]) => {
    await die('before');
    const result = await real(...args);
    await die('after');
    return result;
  };
}

await import('../../../src/cli');
