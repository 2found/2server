#!/usr/bin/env bun
// Temporary VMs on GCP, under a cost cap, for what only real VMs prove.
// See docs/development.md before running it: it creates billable resources.
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import type { Config } from '../../src/modules/config/application/config';
import { remote } from '../../src/shared/infrastructure/process';
import { type Difference, differences, Gcp, kinds, MACHINE, newRun, planned } from './gcp';
import { change, type Entry, live, liveRuns, pricePerVmHour, reserve, update, usd } from './ledger';
import { run as runScenario, type ScenarioName, scenarios, type Session, type Vm } from './scenarios';

const usage = `bun scripts/live/run.ts --project ID --region R --cap-usd N --hours H [--scenario smoke|move|cluster|isolated|access|all] [--shared-project ID]
bun scripts/live/run.ts --project ID --sweep`;

interface Options { project: string; region: string; capUsd: number; hours: number; scenario: ScenarioName | 'all'; shared: boolean; sweep: boolean }

function options(args: string[]): Options {
  const found: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === '--dns') throw new Error('--dns is not built: there is no test zone. DNS and public HTTPS stay unproven.');
    const isSwitch = flag === '--sweep';
    if (!isSwitch && !['--project', '--region', '--cap-usd', '--hours', '--scenario', '--shared-project'].includes(flag) || flag in found) throw new Error(usage);
    const value = isSwitch ? 'true' : args[++i];
    if (!value || value.startsWith('--')) throw new Error(usage);
    found[flag] = value;
  }
  const sweep = !!found['--sweep'], project = found['--project'] ?? '', region = found['--region'] ?? '';
  const capUsd = Number(found['--cap-usd']), hours = Number(found['--hours']), scenario = found['--scenario'] ?? 'all';
  if (!/^[a-z][a-z0-9-]{4,29}$/.test(project)) throw new Error(`--project is required\n${usage}`);
  if (!sweep && (!region || !(capUsd > 0) || !(hours >= 0.25 && hours <= 24)))
    throw new Error(`--region, --cap-usd above 0 and --hours from 0.25 to 24 are required\n${usage}`);
  if (scenario !== 'all' && !Object.hasOwn(scenarios, scenario)) throw new Error(usage);
  if (found['--shared-project'] && found['--shared-project'] !== project) throw new Error('--shared-project takes the --project id again, exactly');
  return { project, region, capUsd, hours, scenario: scenario as Options['scenario'], shared: !!found['--shared-project'], sweep };
}

// A second process with its own HOME: gcloud makes its SSH key and known hosts
// there, and the CLI keeps its connection there. Nothing of the operator's own
// is read but the gcloud login.
async function isolate(): Promise<never> {
  const state = join(homedir(), '.local/state/2server-live');
  const id = `${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${randomBytes(2).toString('hex')}`;
  const home = join(state, 'runs', id, 'home');
  await mkdir(join(home, '.ssh'), { recursive: true, mode: 0o700 });
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, TWO_LIVE_STATE: state, TWO_LIVE_ID: id,
    CLOUDSDK_CONFIG: process.env.CLOUDSDK_CONFIG ?? join(homedir(), '.config/gcloud') };
  // No run may reach a real DNS zone.
  for (const key of Object.keys(env)) if (/^(CLOUDFLARE|CF_)/.test(key)) delete env[key];
  const child = Bun.spawn([process.execPath, import.meta.path, ...process.argv.slice(2)], { stdio: ['inherit', 'inherit', 'inherit'], env });
  // Ctrl-C reaches the child by itself; this one only waits for its teardown.
  process.on('SIGINT', () => {});
  for (const signal of ['SIGTERM', 'SIGHUP'] as const) process.on(signal, () => child.kill(signal));
  process.exit(await child.exited);
}

// Lists what earlier runs left, for a person to remove.
async function sweep(gcp: Gcp, state: string, say: (line: string) => void): Promise<number> {
  const running = await liveRuns(state);
  const old = await gcp.old(running);
  say(old.length ? `Left by earlier runs. Check each, then remove it:\n${old.map(o => `  ${o.remove}`).join('\n')}` : 'Nothing is left.');
  if (running.length) say(`Not listed, still running here: ${running.join(', ')}`);
  // A run with nothing left stops counting as open.
  await change(state, all => {
    // A run that booked while this one was listing is live, and stays open.
    for (const e of all) if (!e.clean && e.project === gcp.project && !live(e) && !e.runs.some(r => old.some(o => o.run === r)))
      Object.assign(e, { clean: true, endedAt: e.endedAt ?? new Date().toISOString() });
  });
  return old.length ? 1 : 0;
}

async function main(o: Options): Promise<number> {
  const state = process.env.TWO_LIVE_STATE!, id = process.env.TWO_LIVE_ID!, dir = join(state, 'runs', id), home = homedir();
  // What is removed below is this run's own folder, never a home someone else set.
  if (home !== join(dir, 'home')) throw new Error('TWO_LIVE_ID and TWO_LIVE_STATE are set by the script itself; unset them');
  const log = (line: string) => appendFileSync(join(dir, 'run.log'), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  const say = (line: string) => { console.log(line); log(line); };
  const abort = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => {
    if (!abort.signal.aborted) say('Stopping. Deleting what this run made; wait for it.');
    abort.abort(new Error('interrupted'));
  });

  const denied = (process.env.LIVE_TEST_DENY_PROJECTS ?? '').split(/[,\s]+/);
  if (denied.includes(o.project)) throw new Error(`${o.project} is in LIVE_TEST_DENY_PROJECTS`);
  const gcp = new Gcp(o.project, log);
  if (o.sweep) {
    await rm(home, { recursive: true, force: true });
    return sweep(gcp, state, say);
  }

  // Every refusal comes before the first change.
  const price = pricePerVmHour[o.region];
  if (!price) throw new Error(`No VM price is known for ${o.region}; priced: ${Object.keys(pricePerVmHour).join(', ')}`);
  const groups: ScenarioName[] = o.scenario === 'all' ? ['move', 'cluster', 'isolated', 'access'] : [o.scenario];
  const missing = await gcp.missingApis();
  if (missing.length) throw new Error(`Off in ${o.project}: ${missing.join(', ')}. Enable it yourself; this script changes no project setting.`);
  const account = await gcp.account(), before = await gcp.foreign();
  const vms = Object.keys(before).filter(k => k.startsWith('instance '));
  if (vms.length && !o.shared)
    throw new Error(`${o.project} has VMs that are not live-test VMs:\n  ${vms.join('\n  ')}\nPass --shared-project ${o.project} to run beside them.`);
  const near = vms.filter(k => k.startsWith(`instance ${o.region}-`));
  if (near.length) throw new Error(`Run in a region that holds no other VM; ${o.region} has:\n  ${near.join('\n  ')}`);
  const sizes = groups.map(g => Object.keys(scenarios[g].vms).length);
  const short = await gcp.quotaShortfall(o.region, Math.max(...sizes));
  if (short.length) throw new Error(`Not enough quota in ${o.project}:\n  ${short.join('\n  ')}`);
  const images = await gcp.missingImages(groups.flatMap(g => Object.values(scenarios[g].vms)));
  if (images.length) throw new Error(`No such VM image:\n  ${images.join('\n  ')}`);
  if (!await gcp.hasMachineType(`${o.region}-a`)) throw new Error(`${MACHINE} is not offered in ${o.region}-a`);
  const running = await liveRuns(state), old = await gcp.old(running);
  if (old.length) say(`Left by earlier runs, not touched (see --sweep):\n  ${old.map(r => r.resource).join('\n  ')}`);

  // The whole plan and its worst-case cost, before anything is created.
  const zone = `${o.region}-a`, taken = [...running, ...old.map(r => r.run)], runs = groups.map(() => newRun(taken));
  const names = groups.map((g, i) => planned(o.project, runs[i]!, Object.keys(scenarios[g].vms), o.region, zone));
  const count = sizes.reduce((a, b) => a + b), reservedUsd = usd(count * o.hours * price);
  say(`Plan for ${o.project}, ${zone}:`);
  for (const [i, group] of groups.entries()) say(`  ${group}: ${names[i]!.filter(r => r.kind !== 'disk').map(r => `${r.kind} ${r.name}`).join(', ')}`);
  say(`Cost: at most ${count} VMs x ${o.hours} h x $${price} = $${reservedUsd}; GCP deletes each VM after ${o.hours} h.`);
  const entry: Entry = { id, pid: process.pid, project: o.project, region: o.region, scenario: o.scenario, startedAt: new Date().toISOString(),
    runs, reservedUsd, resources: names.flat() };
  const spentBefore = await reserve(state, entry, o.capUsd);
  say(`Against the cap: $${spentBefore} spent before + $${reservedUsd} = $${usd(spentBefore + reservedUsd)} of $${o.capUsd}. Log: ${join(dir, 'run.log')}`);

  // This process looks at VMs over a new connection each time: a shared one can
  // be left dead by a boot or reboot. The CLI keeps its own reuse.
  const cliEnv = { ...process.env };
  process.env.TWO_SERVER_SSH_MUX = '0';
  const keys = join(dir, 'ssh-keys');
  const steps: { step: string; seconds: number }[] = [];
  const session: Session = {
    root: join(home, 'work'),
    results: { machines: {}, proven: [], downtime: [] },
    check: () => abort.signal.throwIfAborted(),
    async step(label, work) {
      abort.signal.throwIfAborted();
      say(`> ${label}`);
      const began = Date.now();
      try { return await work(); }
      finally {
        const seconds = Math.round((Date.now() - began) / 100) / 10;
        steps.push({ step: label, seconds });
        say(`  ${label}: ${seconds}s`);
      }
    },
    async sh(vm, script) {
      abort.signal.throwIfAborted();
      // Grouped, so no command can eat the rest of the script from stdin.
      try { return await remote({ ssh: vm.ssh } as Config, `set -euo pipefail\n{\n${script}\n} </dev/null\n`); }
      catch (error) { throw new Error(`${vm.role}: ${(error as Error).message}`, { cause: error }); }
    },
    async cli(cwd, args, bin) {
      abort.signal.throwIfAborted();
      say(`  $ 2srv ${args.join(' ')}`);
      const p = Bun.spawn([process.execPath, resolve(import.meta.dir, '../../src/cli.ts'), ...args],
        { cwd, env: bin ? { ...cliEnv, PATH: `${bin}:${cliEnv.PATH}` } : cliEnv, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 30 * 60_000 });
      const stop = () => p.kill();
      abort.signal.addEventListener('abort', stop);
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      abort.signal.removeEventListener('abort', stop);
      log(`${out}${err}`);
      abort.signal.throwIfAborted();
      if (code !== 0) throw new Error(`2srv ${args.slice(0, 3).join(' ')} exited ${code}:\n${`${out}${err}`.slice(-2000)}`);
      let json: unknown;
      if (args.includes('--json')) json = JSON.parse(out);
      return { out, json };
    },
  };

  let failure: Error | undefined, usedUsd = 0;
  const leftover: string[] = [], finished: ScenarioName[] = [];
  try {
    await mkdir(session.root, { recursive: true, mode: 0o700 });
    const key = join(home, '.ssh/google_compute_engine'), user = process.env.USER ?? userInfo().username;
    const keygen = Bun.spawn(['ssh-keygen', '-q', '-t', 'rsa', '-b', '3072', '-N', '', '-C', user, '-f', key], { stdout: 'ignore', stderr: 'ignore' });
    if (await keygen.exited !== 0) throw new Error('ssh-keygen failed');
    await writeFile(keys, `${user}:${(await readFile(`${key}.pub`, 'utf8')).trim()}`, { mode: 0o600 });

    for (const [i, group] of groups.entries()) {
      const run = runs[i]!, scenario = scenarios[group];
      const began: number[] = [];
      try {
        await session.step(`${group}: network`, () => gcp.createNetwork(run, o.region));
        const created = await session.step(`${group}: VMs`, async () => {
          // All settle before teardown, so no create is still under way then.
          const made = await Promise.allSettled(Object.entries(scenario.vms).map(async ([role, image]): Promise<Vm> => {
            began.push(Date.now());
            const { name, originIp } = await gcp.createVm({ run, role, image, zone, hours: o.hours, keys });
            return { role, image, originIp, ssh: { kind: 'gcp', instance: name, project: o.project, zone, iap: true } };
          }));
          return Object.fromEntries(made.map(r => { if (r.status === 'rejected') throw r.reason; return [r.value.role, r.value]; }));
        });
        await runScenario(session, scenario, created);
        finished.push(group);
      } finally {
        say(`> ${group}: delete everything of run ${run}`);
        leftover.push(...await gcp.teardown(run, names[i]!).catch(error => [`run ${run}, not checked: ${(error as Error).message}`]));
        usedUsd += began.reduce((sum, at) => sum + Math.max(1 / 60, (Date.now() - at) / 3_600_000) * price, 0);
        say(`Total so far: $${usd(spentBefore + usedUsd)} of $${o.capUsd}`);
      }
    }
  } catch (error) { failure = error as Error; }

  // Only a difference this run's account may have made fails it; the rest is reported.
  let changed: Difference[] = [], caused: Difference[] = [], unchecked: string | undefined;
  try {
    changed = differences(before, await gcp.foreign());
    if (changed.length) caused = await gcp.caused(changed, entry.startedAt, account);
  } catch (error) { unchecked = (error as Error).message; }
  const passed = !failure && !leftover.length && !caused.length && !unchecked;
  // With something left, the ledger keeps counting the reservation, also after it is swept.
  await update(state, id, { endedAt: new Date().toISOString(), ...(leftover.length ? {} : { actualUsd: usd(usedUsd) }), clean: !leftover.length })
    .catch(error => say(`The ledger still counts the reservation: ${(error as Error).message}`));
  const evidence = {
    result: passed ? 'passed' : 'failed', ...(failure ? { error: failure.message } : {}),
    version: (await Bun.file(resolve(import.meta.dir, '../../package.json')).json()).version,
    gcloud: await gcp.version().catch(() => 'unknown'),
    project: o.project, region: o.region, scenario: o.scenario, finished, hours: o.hours, startedAt: entry.startedAt, endedAt: new Date().toISOString(),
    cost: { capUsd: o.capUsd, spentBeforeUsd: spentBefore, reservedUsd, usedUsd: usd(usedUsd), totalUsd: usd(spentBefore + usedUsd) },
    ...session.results, steps,
    leftover: { checked: kinds, found: leftover },
    foreign: { before, changed, causedByThisRun: caused, ...(unchecked ? { unchecked } : {}) },
    leftByEarlierRuns: old.map(r => r.resource),
    notProven: [
      'Cloudflare DNS switch and public HTTPS (no test zone)',
      'Traffic through Caddy to surviving replicas (needs a Domain)',
      'Postgres backup to and restore from cloud storage',
      ...(finished.includes('move') ? [] : ['server move on real VMs (--scenario move)']),
      ...(finished.includes('cluster') ? [] : ['worker nodes and a master move with workers on real VMs (--scenario cluster)']),
      ...(finished.includes('isolated') ? [] : ['isolated Apps on real VMs (--scenario isolated)']),
      ...(finished.includes('access') ? [] : ['read-only keys through IAP and across a move (--scenario access)']),
      'That the IAP tunnel role alone is enough for a read key: the run uses the operator\'s account',
    ],
  };
  const report = join(dir, 'evidence.json');
  await writeFile(report, JSON.stringify(evidence, null, 2), { mode: 0o600 });
  // The key, the throwaway secrets and the connections go with the VMs.
  await rm(home, { recursive: true, force: true });

  if (failure) say(`FAILED: ${failure.message}`);
  if (leftover.length) say(`LEFT BEHIND:\n  ${leftover.join('\n  ')}\nList the commands: bun scripts/live/run.ts --project ${o.project} --sweep`);
  if (unchecked) say(`FAILED: could not compare what is not ours: ${unchecked}`);
  if (caused.length) say(`FAILED: this run's account changed what it did not make:\n  ${caused.map(c => c.key).join('\n  ')}`);
  else if (changed.length) say(`Changed on their own during the run (not by this account):\n  ${changed.map(c => c.key).join('\n  ')}`);
  say(`${passed ? 'PASSED' : 'FAILED'}. Used about $${usd(usedUsd)}. Evidence: ${report}`);
  return abort.signal.aborted ? 130 : passed ? 0 : 1;
}

try {
  const o = options(process.argv.slice(2));
  if (!process.env.TWO_LIVE_ID) await isolate();
  process.exit(await main(o));
} catch (error) {
  console.error((error as Error).message);
  process.exit(2);
}
