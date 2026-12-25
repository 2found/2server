// A stand-in for `gcloud` over one JSON file, for run.test.ts.
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';

export interface Resource { name: string; zone?: string; status?: string; region?: string; email?: string; labels?: Record<string, string>; flags?: string[] }
export interface Cloud {
  apis: string[];
  quotas: { metric: string; limit: number; usage: number }[];
  globalQuotas: { metric: string; limit: number; usage: number }[];
  metadata: string;
  resources: Record<string, Resource[]>;   // by kind: instances, disks, networks, …
  calls: string[];
  fail: string[];                          // a command containing one of these fails
  failAfterCreate?: boolean;               // only once a VM was created
  linkDown?: boolean;
  createSeconds?: number;
  stopForeignOnCreate?: boolean;
  operations?: { targetLink: string; user: string; insertTime: string }[];
}

async function main() {
  const file = process.env.FAKE_GCLOUD!;
  const args = process.argv.slice(2);
  const flag = (name: string) => args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const words = args.filter(a => !a.startsWith('-'));
  const fail = (message: string): never => { throw new Error(message); };
  const update = <T>(work: (cloud: Cloud) => T): T => {
    for (let attempt = 0; ; attempt++) {
      try { mkdirSync(`${file}.lock`); break; }
      catch (error) { if (attempt === 1000) throw error; Bun.sleepSync(5); }
    }
    try {
      const cloud = JSON.parse(readFileSync(file, 'utf8')) as Cloud, result = work(cloud);
      writeFileSync(file, JSON.stringify(cloud));
      return result;
    } finally { rmdirSync(`${file}.lock`); }
  };
  const cloud = update(c => { c.calls.push(args.join(' ')); return c; });
  const reply = (data: unknown) => process.stdout.write(JSON.stringify(data));
  const armed = !cloud.failAfterCreate || cloud.calls.some(c => c.startsWith('compute instances create '));
  if (armed && cloud.fail.some(part => args.join(' ').includes(part))) fail('the fake was told to fail this');

  if (args[0] === 'version') return reply({ 'Google Cloud SDK': 'fake' });
  if (args[0] === 'config') return reply(words[2] === 'account' ? 'me@example.test' : null);
  if (words[1] === 'operations') return reply(cloud.operations ?? []);
  if (args[0] === 'services') return reply(cloud.apis.map(name => ({ config: { name } })));
  if (words[1] === 'project-info') return reply({ commonInstanceMetadata: { fingerprint: cloud.metadata }, quotas: cloud.globalQuotas });
  if (words[1] === 'images') // The families GCP had on 2026-12-26; only the older Ubuntu has no -amd64.
    return ['debian-12', 'debian-13', 'ubuntu-2204-lts', 'ubuntu-2404-lts-amd64'].includes(words[3]!) ? reply({}) : fail(`${words[3]} was not found`);
  if (words[1] === 'machine-types') return reply({});
  if (words[1] === 'regions') return reply({ quotas: cloud.quotas });

  if (words[1] === 'ssh') {
    const script = await Bun.stdin.text();
    if (!cloud.resources.instances!.some(i => i.name === words[2])) process.exit(255);
    const key = Buffer.from(words[2]!.padEnd(32, '.').slice(-32)).toString('base64');
    if (script.includes('/etc/os-release')) process.stdout.write('Debian GNU/Linux 13, kernel 6.12, x86_64\n');
    else if (script.includes('/dev/tcp/')) process.stdout.write('SSH-');
    else if (script.includes('echo up')) process.stdout.write(cloud.linkDown ? 'down 203.0.113.2:51820 10.77.0.2\n' : 'up\n');
    else if (script.includes('wg pubkey')) process.stdout.write(`${key}\n`);
    return;
  }

  const kinds = ['instances', 'disks', 'addresses', 'snapshots', 'firewall-rules', 'subnets', 'networks', 'service-accounts'];
  const at = words.findIndex((w, i) => kinds.includes(w) && !kinds.includes(words[i + 1]!));
  const kind = words[at]!, verb = words[at + 1]!, name = words[at + 2]!;
  if (verb === 'list') return reply(cloud.resources[kind] ?? []);
  if (kind === 'instances' && verb === 'create' && cloud.createSeconds) await Bun.sleep(cloud.createSeconds * 1000);
  const zone = `https://compute/zones/${flag('zone')}`;
  const labels = Object.fromEntries((flag('labels') ?? '').split(',').filter(Boolean).map(l => l.split('=') as [string, string]));
  const out = update(c => {
    const all = c.resources[kind] ??= [];
    if (verb === 'delete') {
      if (!all.some(r => r.name === name || r.email === name)) fail(`${name} was not found`);
      c.resources[kind] = all.filter(r => r.name !== name && r.email !== name);
      // Boot disks go with their instance.
      if (kind === 'instances') c.resources.disks = c.resources.disks!.filter(d => d.name !== name);
    } else if (verb === 'add-labels') {
      Object.assign(all.find(r => r.name === name)!.labels ??= {}, labels);
    } else if (verb === 'create') {
      if (kind === 'service-accounts') all.push({ name: `projects/x/serviceAccounts/${name}`, email: `${name}@${flag('project')}.iam.gserviceaccount.com` });
      else all.push({ name, ...(kind === 'subnets' ? { region: `https://compute/regions/${flag('region')}` } : {}),
        ...(kind === 'instances' ? { zone, status: 'RUNNING', labels, flags: args } : {}) });
      if (kind === 'instances') {
        (c.resources.disks ??= []).push({ name, zone, labels: {} });
        if (c.stopForeignOnCreate) for (const i of all) if (!i.name.startsWith('two-live-')) i.status = 'TERMINATED';
        return [{ networkInterfaces: [{ accessConfigs: [{ natIP: `203.0.113.${all.length}` }] }] }];
      }
    } else fail(`unknown command ${args.join(' ')}`);
    return [];
  });
  reply(out);
}

if (import.meta.main) await main().catch(error => {
  process.stderr.write(`ERROR: ${(error as Error).message}\n`);
  process.exit(1);
});
