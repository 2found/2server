// Every Google Cloud call of the live test. It writes only to the exact names a
// run planned before creating anything, all starting with `two-live-<run>`.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

export const PREFIX = 'two-live-';
export const PURPOSE = '2server-live-test';
export const MACHINE = 'e2-medium';
const DISK_GB = 20;
const IAP_RANGE = '35.235.240.0/20';
// Outside the 10.213.0.0/24 the cluster link uses.
const SUBNET_RANGE = '10.77.0.0/24';
export const REQUIRED_APIS = ['compute.googleapis.com', 'iap.googleapis.com', 'iam.googleapis.com'];

export const images = {
  'debian-12': ['debian-cloud', 'debian-12'],
  'debian-13': ['debian-cloud', 'debian-13'],
  'ubuntu-22.04': ['ubuntu-os-cloud', 'ubuntu-2204-lts'],
  'ubuntu-24.04': ['ubuntu-os-cloud', 'ubuntu-2404-lts-amd64'],
} as const;
export type Image = keyof typeof images;

// In the order teardown deletes them. Addresses and snapshots are only looked for.
const commands = {
  instance: ['compute', 'instances'],
  disk: ['compute', 'disks'],
  firewall: ['compute', 'firewall-rules'],
  subnet: ['compute', 'networks', 'subnets'],
  network: ['compute', 'networks'],
  'service-account': ['iam', 'service-accounts'],
  address: ['compute', 'addresses'],
  snapshot: ['compute', 'snapshots'],
};
export type Kind = keyof typeof commands;
export const kinds = Object.keys(commands) as Kind[];
export interface Resource { kind: Kind; name: string; zone?: string; region?: string }
interface Listed extends Resource { labels?: Record<string, string>; data: Record<string, any> }

const last = (path: string) => path.split('/').at(-1)!;
const labelled = (i: { labels?: Record<string, string> }) => i.labels?.purpose === PURPOSE;
const ours = (kind: Kind, i: { name: string; labels?: Record<string, string> }) =>
  i.name.startsWith(PREFIX) && (kind !== 'instance' && kind !== 'disk' || labelled(i));
const runOf = (r: Listed) => r.labels?.['two-live-run'] ?? /^two-live-([a-f0-9]{6})(?:-|@|$)/.exec(r.name)?.[1];

// Teardown knows a network, firewall rule or service account by its name alone,
// so a run never takes an id that something already carries.
export function newRun(taken: string[], random = () => randomBytes(3).toString('hex')): string {
  for (;;) { const run = random(); if (!taken.includes(run)) return run; }
}

// All names of one run, in the order they are made. A boot disk takes its VM's name.
export function planned(project: string, run: string, roles: string[], region: string, zone: string): Resource[] {
  const name = `${PREFIX}${run}`;
  return [
    { kind: 'service-account', name: `${name}@${project}.iam.gserviceaccount.com` },
    { kind: 'network', name },
    { kind: 'subnet', name, region },
    { kind: 'firewall', name: `${name}-ssh` },
    ...roles.flatMap(role => (['instance', 'disk'] as const).map(kind => ({ kind, name: `${name}-${role}`, zone }))),
  ];
}

function deleteArgs(r: Resource): string[] {
  return [...commands[r.kind], 'delete', r.name, ...(r.zone ? [`--zone=${r.zone}`] : []), ...(r.region ? [`--region=${r.region}`] : [])];
}

// What the run must leave as it was: name → state of everything that is not ours.
export type Foreign = Record<string, string>;
export interface Difference { key: string; before?: string; after?: string }
export function differences(before: Foreign, after: Foreign): Difference[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    .filter(key => before[key] !== after[key]).map(key => ({ key, before: before[key], after: after[key] }));
}

// Its own process group, so Ctrl-C never cuts a create half way: the script
// waits for it, then deletes what it made.
function exec(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn('gcloud', args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => out += d);
    p.stderr.on('data', d => err += d);
    p.on('error', reject);
    p.on('close', code => code === 0 ? resolve(out)
      : reject(new Error(`gcloud ${args.slice(0, 4).join(' ')} failed (exit ${code}): ${err.trim().slice(-800)}`)));
  });
}

export class Gcp {
  constructor(readonly project: string, private readonly log: (line: string) => void, private readonly pause = 5000) {}

  private run(args: string[]): Promise<string> {
    this.log(`gcloud ${args.join(' ')}`);
    return exec([...args, `--project=${this.project}`, '--quiet']);
  }
  private async json<T>(args: string[]): Promise<T> {
    return JSON.parse(await this.run([...args, '--format=json']) || 'null') as T;
  }

  async version(): Promise<string> {
    return (JSON.parse(await exec(['version', '--format=json'])) as Record<string, string>)['Google Cloud SDK']!;
  }
  // Who Compute's operation log will name for this run's calls.
  async account(): Promise<string> {
    return await this.json<string | null>(['config', 'get-value', 'auth/impersonate_service_account'])
      || await this.json<string>(['config', 'get-value', 'account']);
  }
  async missingApis(): Promise<string[]> {
    const on = (await this.json<{ config: { name: string } }[]>(['services', 'list', '--enabled'])).map(s => s.config.name);
    return REQUIRED_APIS.filter(api => !on.includes(api));
  }

  // An image family that Google renamed or retired would fail after the first VMs exist.
  async missingImages(wanted: Image[]): Promise<string[]> {
    const found = await Promise.all([...new Set(wanted)].map(async image => {
      const [project, family] = images[image];
      this.log(`gcloud compute images describe-from-family ${family} --project=${project}`);
      return exec(['compute', 'images', 'describe-from-family', family, `--project=${project}`, '--format=value(name)', '--quiet'])
        .then(() => '', error => `${image} (${family} in ${project}): ${(error as Error).message.split('\n').at(-1)}`);
    }));
    return found.filter(Boolean);
  }

  async hasMachineType(zone: string): Promise<boolean> {
    return this.run(['compute', 'machine-types', 'describe', MACHINE, `--zone=${zone}`, '--format=value(name)']).then(() => true, () => false);
  }

  private async list(kind: Kind): Promise<Listed[]> {
    return (await this.json<Record<string, any>[]>([...commands[kind], 'list'])).map(data => ({
      kind, name: (data.email ?? data.name) as string, labels: data.labels, data,
      ...(data.zone ? { zone: last(data.zone) } : {}), ...(kind === 'subnet' ? { region: last(data.region) } : {}),
    }));
  }
  private async all(): Promise<Listed[]> {
    return (await Promise.all(kinds.map(kind => this.list(kind)))).flat();
  }

  // VMs, disks, networks and firewall rules that are not ours, and the project
  // metadata, where `gcloud compute ssh` would otherwise add its key.
  async foreign(): Promise<Foreign> {
    const found: Foreign = {};
    const state: Partial<Record<Kind, (d: Record<string, any>) => unknown>> = {
      instance: d => [d.status, d.id, d.labelFingerprint, d.metadata?.fingerprint, d.tags?.fingerprint, d.deletionProtection].join(' ').trim(),
      disk: d => `${d.status} ${d.sizeGb}GB ${(d.users ?? []).map(last).join(',')}`,
      network: d => (d.peerings ?? []).map((p: any) => p.name).join(','),
      firewall: d => JSON.stringify([!!d.disabled, d.direction, d.allowed, d.denied, d.sourceRanges, d.targetTags]),
    };
    const lists = await Promise.all((Object.keys(state) as Kind[]).map(kind => this.list(kind)));
    for (const r of lists.flat())
      if (!ours(r.kind, r)) found[`${r.kind} ${r.zone ? `${r.zone}/` : ''}${r.name}`] = String(state[r.kind]!(r.data) ?? '');
    const info = await this.json<{ commonInstanceMetadata?: { fingerprint?: string } }>(['compute', 'project-info', 'describe']);
    found['project metadata'] = info.commonInstanceMetadata?.fingerprint ?? '';
    return found;
  }

  // Which differences this run's account may have made, by Compute's own log of
  // operations since the run began. The others changed on their own.
  async caused(changed: Difference[], since: string, account: string): Promise<Difference[]> {
    const operations = await this.json<{ targetLink?: string; user?: string; insertTime: string }[]>(['compute', 'operations', 'list']);
    const mine = operations.filter(o => o.user === account && Date.parse(o.insertTime) >= Date.parse(since)).map(o => o.targetLink ?? '');
    return changed.filter(({ key }) => mine.some(target => key === 'project metadata'
      ? target.endsWith(`/projects/${this.project}`) : target.endsWith(`/${key.split(/[ /]/).at(-1)}`)));
  }

  // Quota that `count` more VMs would exceed, one line each.
  async quotaShortfall(region: string, count: number): Promise<string[]> {
    type Quotas = { quotas: { metric: string; limit: number; usage: number }[] };
    const regional = await this.json<Quotas>(['compute', 'regions', 'describe', region]);
    const global = await this.json<Quotas>(['compute', 'project-info', 'describe']);
    const need: [Quotas, Record<string, number>][] = [
      [regional, { CPUS: 2 * count, E2_CPUS: 2 * count, INSTANCES: count, IN_USE_ADDRESSES: count, SSD_TOTAL_GB: DISK_GB * count }],
      [global, { CPUS_ALL_REGIONS: 2 * count, NETWORKS: 1, FIREWALLS: 1, SUBNETWORKS: 1 }],
    ];
    return need.flatMap(([{ quotas }, wanted]) => quotas.filter(q => q.limit - q.usage < (wanted[q.metric] ?? 0))
      .map(q => `${q.metric}: ${q.usage} of ${q.limit} used, ${wanted[q.metric]} needed`));
  }

  // A network with one way in (SSH from IAP) and an identity without any role.
  async createNetwork(run: string, region: string): Promise<void> {
    const name = `${PREFIX}${run}`;
    await this.run(['iam', 'service-accounts', 'create', name, `--display-name=${PURPOSE} ${run}`]);
    await this.run(['compute', 'networks', 'create', name, '--subnet-mode=custom']);
    await this.run(['compute', 'networks', 'subnets', 'create', name, `--network=${name}`, `--region=${region}`, `--range=${SUBNET_RANGE}`]);
    await this.run(['compute', 'firewall-rules', 'create', `${name}-ssh`, `--network=${name}`, '--direction=INGRESS', '--allow=tcp:22', `--source-ranges=${IAP_RANGE}`]);
  }

  // `keys` is a file for the instance's `ssh-keys`. Project keys and OS Login
  // are off on the instance, so `gcloud compute ssh` writes nowhere else.
  async createVm(o: { run: string; role: string; image: Image; zone: string; hours: number; keys: string }): Promise<{ name: string; originIp: string }> {
    const name = `${PREFIX}${o.run}-${o.role}`, [imageProject, family] = images[o.image];
    const labels = `--labels=purpose=${PURPOSE},two-live-run=${o.run}`;
    const create = () => this.json<{ networkInterfaces: { accessConfigs: { natIP?: string }[] }[] }[]>([
      'compute', 'instances', 'create', name, `--zone=${o.zone}`, `--machine-type=${MACHINE}`, `--subnet=${PREFIX}${o.run}`,
      `--image-family=${family}`, `--image-project=${imageProject}`, `--boot-disk-size=${DISK_GB}GB`, '--boot-disk-type=pd-balanced', labels,
      `--service-account=${PREFIX}${o.run}@${this.project}.iam.gserviceaccount.com`, '--no-scopes',
      `--max-run-duration=${Math.round(o.hours * 3600)}s`, '--instance-termination-action=DELETE',
      '--metadata=enable-oslogin=FALSE,block-project-ssh-keys=TRUE', `--metadata-from-file=ssh-keys=${o.keys}`,
    ]);
    let created;
    for (let attempt = 1; ; attempt++) {
      try { created = await create(); break; }
      catch (error) {
        // A new service account takes a few seconds to be known to Compute.
        if (attempt === 6 || !/service.?account/i.test((error as Error).message)) throw error;
        await Bun.sleep(this.pause);
      }
    }
    const originIp = created[0]?.networkInterfaces[0]?.accessConfigs[0]?.natIP;
    if (!originIp) throw new Error(`${name} has no external address`);
    await this.run(['compute', 'disks', 'add-labels', name, `--zone=${o.zone}`, labels]);
    return { name, originIp };
  }

  // Deletes recorded names only. A VM or disk must first be listed with the
  // label; the other kinds carry none, and are tried even when a list fails or
  // lags behind a create. Then returns what still carries the run's name or
  // label, and each kind it could not list.
  async teardown(run: string, recorded: Resource[]): Promise<string[]> {
    const same = (a: Resource, b: Resource) => a.kind === b.kind && a.name === b.name && a.zone === b.zone;
    const look = async () => {
      const lists = await Promise.allSettled(kinds.map(kind => this.list(kind)));
      return { found: lists.flatMap(l => l.status === 'fulfilled' ? l.value : []).filter(r => runOf(r) === run),
        unlisted: kinds.filter((_, i) => lists[i]!.status === 'rejected') };
    };
    let { found, unlisted } = await look();
    for (let attempt = 0; attempt < 3; attempt++) {
      const pending = recorded.filter(p => {
        const seen = found.find(r => same(p, r));
        if (p.kind === 'instance' || p.kind === 'disk') return !!seen && ours(p.kind, seen);
        return !attempt || !!seen || unlisted.includes(p.kind);
      });
      if (!pending.length && !unlisted.length) break;
      if (attempt) await Bun.sleep(this.pause);
      for (const kind of kinds)
        await Promise.all(pending.filter(p => p.kind === kind).map(p =>
          // Never made, or a boot disk that went with its VM: not found is fine.
          this.run(deleteArgs(p)).catch(error => this.log((error as Error).message))));
      ({ found, unlisted } = await look());
    }
    return [...found.map(r => `${r.kind} ${r.name}`), ...unlisted.map(kind => `${kind}: could not be listed`)];
  }

  // What earlier runs left, each with the command that removes it. Nothing here deletes it.
  async old(skip: string[]): Promise<{ run: string; resource: string; remove: string }[]> {
    return (await this.all()).flatMap(r => {
      const run = runOf(r);
      return run && ours(r.kind, r) && !skip.includes(run)
        ? [{ run, resource: `${r.kind} ${r.name}`, remove: `gcloud ${deleteArgs(r).join(' ')} --project=${this.project}` }] : [];
    });
  }
}
