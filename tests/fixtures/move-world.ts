import { afterAll,afterEach,beforeAll,beforeEach,describe,expect,spyOn,test } from 'bun:test';
import { mkdir,mkdtemp,rm } from 'node:fs/promises';
import { readFileSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { configSchema,type Config } from '../../src/modules/config/application/config';
import { tombstoneSchema,validateSnapshot,type Snapshot } from '../../src/modules/control/application/snapshot';
import type { HistoryEntryFile } from '../../src/modules/control/domain/history';
import type { MoveUnit } from '../../src/modules/extensions/domain/move';
import { moveOperations } from '../../src/modules/move/application/operations';
import { moveCommand } from '../../src/modules/move/cli/command';
import { treeKey,type HostState,type Tree,type Uncopied } from '../../src/modules/move/domain/host';
import { journalSchema,moveSteps,type MoveJournal } from '../../src/modules/move/domain/journal';
import { estimateDowntime,formatBytes,formatDuration } from '../../src/modules/move/domain/steps';
import { unitTrees } from '../../src/modules/move/domain/trees';
import { emit,emitError,setJson,setServer } from '../../src/shared/cli/output';
import { CliError } from '../../src/shared/domain/errors';
import { CommandError } from '../../src/shared/infrastructure/process';

export const SECRET = 'super-secret-value';
export const OLD = '203.0.113.10', NEW = '198.51.100.20';
export const UPLOADS = 'two-prod-api-uploads-blue';
export const image = `ghcr.io/example/api@sha256:${'a'.repeat(64)}`;
export const config: Config = configSchema.parse({
  version: 1, name: 'prod', ssh: {kind: 'ssh', host: 'old.example', user: 'deploy'}, originIp: OLD, edge: {mode: 'managed'},
  domains: [{name: 'web', zone: 'example.com', hosts: ['example.com', 'www.example.com'], upstream: {kind: 'import', name: 'up_two_api'}}],
  apps: [{name: 'api', image, port: 8080, memoryMb: 256, cpus: 1, replicas: 2, stopTimeoutSeconds: 45,
    volumeMounts: [{name: 'uploads', mountPath: '/uploads'}], secrets: {DATABASE_URL: {provider: 'env', key: 'APP_DATABASE_URL'}}}],
  extensionApps: {links: {template: 'url-shortener', spec: {accountId: '0'.repeat(32), worker: 'go', hostname: 'go.example.com', zone: 'example.com', database: 'go-links'}}},
});

export function unit(name: string, kind: MoveUnit['kind'], start: MoveUnit['start'], extra: Partial<MoveUnit> = {}, verbs: string[] = []): MoveUnit {
  const text = (verb: string) => `SCRIPTBODY ${verb} ${name}`;
  return {name, kind, start, paths: [`/opt/2server/data/${name}`], volumes: [], timers: [], images: [{ref: `img-${name}`, local: false}],
    scripts: {stop: text('stop'), resume: text('resume'), start: text('start'), verify: text('verify'), ...Object.fromEntries(verbs.map(v => [v, text(v)]))}, ...extra};
}
export const units = (): MoveUnit[] => [
  unit('postgres', 'template', 'before-open', {timers: ['two-prod-postgres-backup.timer'], images: [{ref: 'img-postgres', local: true}]}, ['settle', 'open', 'facts']),
  unit('redis', 'template', 'before-open'),
  unit('monitoring', 'template', 'after-open', {timers: ['two-prod-metrics.timer']}),
  unit('api', 'app', 'after-open', {paths: ['/opt/2server/apps/api'], volumes: [UPLOADS], images: [{ref: image, local: false}]}),
];
export const afterOpenNames = ['monitoring', 'api'], allNames = ['api', 'monitoring', 'postgres', 'redis'];

export type Files = Record<string, Record<string, string>>;
export interface Host {
  ip: string; os: string; osName: string; arch: string;
  control: HostState['control']; revision?: string; currentSince?: string; owner?: string; movedId?: string;
  snapshots: Record<string, Snapshot>; journal?: string; units?: string; origin?: HostState['origin'];
  lock?: string; lease: boolean; noSudo?: boolean;
  running: Set<string>; timers: Set<string>; policies: boolean; foreign: string[];
  files: Files; volumes: Set<string>; images: Set<string>;
  key?: string; edgeStopped?: boolean; moveHistory?: {id: string; entries: HistoryEntryFile[]}; uncopied?: Uncopied[]; stays?: Uncopied[]; accepted?: string[];
  maintenance?: {marker?: string}; link?: string; source: boolean; promoted: boolean; readKeys?: string[];
  sshRefuses?: string; fullLogins?: string[];
}
export interface World {
  clock: number; old: Host; new: Host; dns: Record<string, string>;
  blockers: MoveUnit[] | {code: string; subject: string; reason: string; fix: string}[]; dnsBlockers: {host: string; reason: string}[];
  dnsKept: string[]; dnsLost?: boolean; dnsStuck: boolean; lateBlocker: boolean; planted: number; factsDiffer: boolean; discardConfirmed: boolean;
  violations: string[];
}

export const originalRevision = '11111111-1111-4111-8111-111111111111';
export const host = (ip: string, os: string, osName: string): Host => ({ip, os, osName, arch: 'x86_64', control: 'none', snapshots: {}, lease: false,
  running: new Set(), timers: new Set(), policies: true, foreign: [], files: {}, volumes: new Set(), images: new Set(), source: false, promoted: false});
export function freshWorld(): World {
  const old = host(OLD, 'debian-12', 'Debian 12');
  Object.assign(old, {control: 'live', revision: originalRevision, owner: 'prod', running: new Set(allNames),
    timers: new Set(['two-prod-postgres-backup.timer', 'two-prod-metrics.timer']), volumes: new Set([UPLOADS])});
  old.snapshots[originalRevision] = {version: 1, revision: originalRevision, config, state: {},
    env: {CLOUDFLARE_API_TOKEN: SECRET, APP_DATABASE_URL: SECRET}};
  old.files = {
    'path:/opt/2server/apps': {release: 'r1'}, 'path:/opt/2server/edge': {cert: 'c1'},
    'path:/opt/2server/data/postgres': {id: 'cluster-1', wal: '0'}, 'path:/opt/2server/data/redis': {dump: 'd1'},
    'path:/opt/2server/data/monitoring': {series: 'm1'}, [`volume:${UPLOADS}`]: {photo: '0'},
  };
  return {clock: Date.parse('2027-01-14T03:00:00Z'), old, new: host(NEW, 'debian-13', 'Debian 13'),
    dns: {'example.com': OLD, 'www.example.com': OLD}, blockers: [], dnsBlockers: [], dnsKept: [], dnsStuck: false, lateBlocker: false,
    planted: 1, factsDiffer: false, discardConfirmed: false, violations: []};
}

export let world: World;
export const newWorld = () => { world = freshWorld(); };
export const log: string[] = [];
// One fault per process: the call at `at` fails, before or after its effect.
// `kill` also fails everything that follows, as a dead process does nothing more.
export let fault: {at: number; kill: boolean; after: boolean} | undefined;
export let calls = 0, dead = false;
export const lost = () => new CommandError('ssh failed (exit 255); inspect the operation on the target, no secret output logged', 'ssh', 255);

export const at = (c: Config): Host => {
  const name = c.ssh.kind === 'ssh' ? c.ssh.host : c.ssh.instance;
  if (name === 'old.example') return world.old;
  if (name === 'new.example') return world.new;
  throw lost();
};
export const tick = () => new Date(world.clock += 1000).toISOString();
export const violate = (when: boolean, text: string) => { if (when) world.violations.push(text); };
export const afterOpenRunning = (h: Host) => afterOpenNames.some(n => h.running.has(n));
// Apps that run keep writing, so any copy taken before the stop is stale.
export function appWrites() {
  for (const h of [world.old, world.new]) if (h.running.has('api')) {
    h.files[`volume:${UPLOADS}`] = {photo: String(Number(h.files[`volume:${UPLOADS}`]?.photo ?? 0) + 1)};
  }
}
export const dataKeys = () => Object.keys(world.old.files).filter(k => k !== 'path:/opt/2server/edge');
export const sameData = () => dataKeys().every(k => JSON.stringify(world.old.files[k]) === JSON.stringify(world.new.files[k]));

export function script(h: Host, text: string): string {
  const [tag, verb, name] = text.split(' ') as [string, string, string];
  if (tag !== 'SCRIPTBODY') throw new Error('not a unit script');
  const onNew = h === world.new, running = () => { if (!h.running.has(name)) throw new CommandError('unit script failed', 'ssh', 1); };
  if (verb === 'start' || verb === 'resume') {
    violate(onNew && afterOpenNames.includes(name) && world.new.control !== 'live', `${name} started on the new VM before the publish`);
    violate(!onNew && world.new.control === 'live' && !world.discardConfirmed, `${name} started on the old VM while the new one is open`);
    violate(!onNew && verb === 'resume' && afterOpenRunning(world.new) && !world.discardConfirmed, `${name} resumed on the old VM while Apps run on the new one`);
    violate(!onNew && verb === 'resume' && !h.policies, 'resumed before the unfence');
    h.running.add(name);
  }
  if (verb === 'open') { violate(world.new.control !== 'live', 'open script before the publish'); running(); h.promoted = true; }
  if (verb === 'stop') h.running.delete(name);
  if (verb === 'settle' || verb === 'verify') running();
  if (verb === 'facts') {
    running();
    return `system ${onNew && world.factsDiffer ? 'other' : h.files[`path:/opt/2server/data/${name}`]!.id}\n`;
  }
  return '';
}

export const readHost = (h: Host): HostState => h.noSudo ? {root: false, os: h.os, osName: h.osName, arch: h.arch, control: 'none', containers: []} : ({root: true, os: h.os, osName: h.osName, arch: h.arch, owner: h.owner, control: h.control, ...(h.readKeys ? {readKeys: h.readKeys} : {}),
  revision: h.revision, currentSince: h.currentSince, movedId: h.movedId,
  journal: h.journal ? journalSchema.parse(JSON.parse(h.journal)) : undefined, origin: h.origin && {...h.origin}, edge: h.edgeStopped ? 'stopped' : 'running',
  containers: [...h.foreign, ...[...h.running].map(n => `two-prod-${n}`)]});

export const publicKey = (name: string) => `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5-${name}`;
const refusedKeys = (h: Host, keys: {name: string}[]) => {
  if (h.sshRefuses) throw new CliError('E_FAILED', h.sshRefuses);
  return keys.filter(k => h.fullLogins?.includes(k.name)).map(k => ({name: k.name, reason: 'its public key already logs in as root with a shell'}));
};

export const fakes: Partial<Record<keyof typeof moveOperations, (...args: any[]) => any>> = {
  exportReadKeys: (c: Config) => (at(c).readKeys ?? []).map(name => ({name, key: publicKey(name), addedAt: 1})),
  checkReadKeys: (c: Config, keys: {name: string}[]) => refusedKeys(at(c), keys),
  installReadKeys: (c: Config, owner: string, keys: {name: string}[]) => {
    const h = at(c);
    violate(h !== world.new || h.control !== 'live' || h.owner !== owner, 'read keys installed before the new VM had its own state');
    const refused = refusedKeys(h, keys);
    h.readKeys = keys.map(k => k.name).filter(name => !refused.some(r => r.name === name));
    return refused;
  },
  forgetReadKeys: (c: Config, names: string[]) => {
    const h = at(c);
    violate(h !== world.old, 'read keys revoked on the new VM');
    h.readKeys = h.readKeys?.filter(name => !names.includes(name));
  },
  removeReadKeys: (c: Config) => { const h = at(c); violate(h === world.old || h.control === 'live', 'removed the read keys of a serving VM'); delete h.readKeys; },
  moveInventory: (from: Config) => {
    violate(world.old.running.size < allNames.length, 'inventory read from stopped units');
    violate(process.env.APP_DATABASE_URL !== SECRET, 'inventory without the snapshot secrets');
    const blockers = [...world.blockers as any[]];
    if (world.lateBlocker && world.old.lock) blockers.push({code: 'late', subject: 'redis', reason: 'changed while copying', fix: 'undo it'});
    return {units: units(), blockers, notes: []};
  },
  planOriginSwitch: (_c: Config, from: string, to: string) => ({
    changes: Object.entries(world.dns).filter(([, ip]) => ip === from).map(([h]) => ({domain: 'web', zone: 'example.com', zoneId: 'z', host: h, recordId: h, from, to})),
    kept: world.dnsKept, blockers: world.dnsBlockers,
  }),
  applyOriginSwitch: (_c: Config, plan: any) => {
    violate(world.old.control !== 'tombstone', 'DNS switched before the old VM was fenced');
    for (const c of plan.changes) world.dns[c.host] = c.to;
  },
  revertOriginSwitch: (_c: Config, plan: any) => { if (world.dnsLost) throw new CliError('E_PARTIAL', 'These DNS records were not returned: example.com', {exit: 5, retryable: true, hint: 'Set them back in Cloudflare'}); for (const c of plan.changes) world.dns[c.host] = c.from; },
  waitForMarker: (_c: Config, hosts: string[], marker: string) => {
    if (world.dnsStuck || hosts.some(h => world.dns[h] !== NEW) || world.new.maintenance?.marker !== marker)
      throw new CliError('E_DNS_VERIFY', 'public HTTPS for example.com still answers from another origin');
  },
  setMaintenance: (c: Config, o: {marker?: string}) => {
    if (at(c).owner?.endsWith(':moved')) throw new Error('edge owner is another server');
    at(c).maintenance = {marker: o.marker};
    return {on: true, domains: ['web']};
  },
  clearMaintenance: (c: Config) => { at(c).maintenance = undefined; return {on: false, domains: []}; },
  readMaintenance: (c: Config) => ({on: !!at(c).maintenance, domains: at(c).maintenance ? ['web'] : []}),
  readHost: (c: Config) => { if (c.ssh.kind === 'ssh' && at(c).key && c.ssh.identityFile !== at(c).key) throw lost(); return readHost(at(c)); },
  writeJournal: (c: Config, journal: MoveJournal, create = false) => {
    const h = at(c);
    if (create && h.journal && !JSON.parse(h.journal).closedAt) throw new CliError('E_MOVE_INCOMPLETE', 'another move is open', {exit: 3});
    const text = JSON.stringify(journal);
    journalSchema.parse(JSON.parse(text));
    violate(text.includes(SECRET) || text.includes('SCRIPTBODY') || text.includes('identityFile'), 'the journal holds a secret, a script or a key path');
    h.journal = text;
  },
  writeUnits: (c: Config, value: MoveUnit[]) => { at(c).units = JSON.stringify(value); },
  readUnits: (c: Config) => JSON.parse(at(c).units ?? '[]'),
  writeOrigin: (c: Config, origin: HostState['origin']) => { at(c).origin = origin; },
  removeOrigin: (c: Config) => { at(c).origin = undefined; },
  takeLease: (c: Config) => {
    const h = at(c);
    if (h.lease) throw new CliError('E_LOCKED', 'another server move is running', {exit: 3, retryable: true});
    h.lease = true;
    return {alive: () => !dead, end: async () => { h.lease = false; }};
  },
  measureTrees: (c: Config, trees: Tree[]) => trees.map(t => {
    const h = at(c), files = h.files[treeKey(t)];
    return {key: treeKey(t), exists: !!files || (t.kind === 'volume' && h.volumes.has(t.name)), bytes: files ? Object.keys(files).length * 1e8 : 0, filesystem: '/', freeBytes: 1e12};
  }),
  missingMounts: () => [],
  installPackages: () => {},
  copyRegistryLogins: () => [],
  runUnitScript: (c: Config, _what: string, text: string) => script(at(c), text),
  setTimers: (c: Config, timers: string[], on: boolean) => {
    violate(on && at(c) === world.new && world.new.control !== 'live', 'timers on the new VM before the publish');
    violate(on && at(c) === world.old && world.new.timers.size > 0 && !world.discardConfirmed, 'timers on both VMs');
    for (const t of timers) on ? at(c).timers.add(t) : at(c).timers.delete(t);
  },
  changedSince: () => [{unit: 'postgres', files: 12, bytes: 184e6}, {unit: 'api', files: 41, bytes: 5e6}, {unit: 'redis', files: 0, bytes: 0}],
  edgeAnswersMarker: (c: Config, _hosts: string[], marker: string) => { if (at(c).maintenance?.marker !== marker) throw new Error('no marker'); },
  startSource: (c: Config, address: string, trees: Tree[]) => {
    violate(at(c).source, 'a copy source was already running');
    at(c).source = true;
    return {address, password: 'pw', trees};
  },
  stopSource: (c: Config) => { at(c).source = false; },
  ensureVolumes: (old: Config, to: Config, names: string[]) => {
    for (const name of names) { if (!at(old).volumes.has(name)) throw new Error('no such volume'); at(to).volumes.add(name); }
  },
  copyPass: (old: Config, to: Config, source: {trees: Tree[]}, since?: string) => {
    if (!at(old).source || !at(old).link || !at(to).link) throw new Error('no copy path');
    violate(!!world.new.control && world.new.control === 'live', 'copied over an open VM');
    let changed = 0;
    for (const tree of source.trees) {
      const key = treeKey(tree);
      if (tree.kind === 'volume' && !at(to).volumes.has(tree.name)) throw new Error('volume not created');
      if (JSON.stringify(at(to).files[key]) !== JSON.stringify(at(old).files[key])) changed++;
      at(to).files[key] = structuredClone(at(old).files[key]!);
    }
    // One same-size edit that only the checksum comparison finds, once, after the stop.
    const fixed = since && at(old).running.size === 0 ? world.planted-- > 0 ? 1 : 0 : 0;
    log.push(`pass since=${since ? 'yes' : 'no'} running=${at(old).running.size} fixed=${fixed}`);
    return {startedAt: tick(), bytes: changed * 1e8, seconds: 2, checked: since ? 3 : 0, fixed};
  },
  missingImages: (to: Config, refs: string[]) => refs.filter(r => !at(to).images.has(r)),
  pullImage: (to: Config, ref: string) => { at(to).images.add(ref); },
  sendImage: (_old: Config, to: Config, _address: string, ref: string) => { at(to).images.add(ref); log.push(`send ${ref}`); },
  fence: (c: Config, tombstone: any, keep: string[]) => {
    const h = at(c);
    tombstoneSchema.parse(tombstone);
    violate(allNames.some(n => h.running.has(n)), 'fenced with units running');
    Object.assign(h, {control: 'tombstone', owner: 'prod:moved', movedId: tombstone.moved.id, revision: tombstone.revision, policies: false, foreign: h.foreign.filter(n => keep.includes(n))});
  },
  unfence: (c: Config, name: string, revision: string) => {
    violate(world.new.control === 'live' && !world.discardConfirmed, 'old VM unfenced while the new one is open');
    Object.assign(at(c), {control: 'live', owner: name, revision, policies: true, movedId: undefined});
  },
  updateTombstone: (c: Config, tombstone: any) => {
    tombstoneSchema.parse(tombstone);
    violate(at(c).control !== 'tombstone' || tombstone.revision !== at(c).revision, 'rewrote something that is not the tombstone');
  },
  closeDoor: (c: Config, token?: string) => {
    const h = at(c);
    if (h.control === 'live') return 'open';
    if (h.lock === token) h.lock = undefined;
    return 'closed';
  },
  withdrawControl: (c: Config) => { violate(!world.discardConfirmed, 'discarded without confirmation'); Object.assign(at(c), {control: 'none', revision: undefined}); },
  removeContainers: (c: Config) => { const h = at(c); violate(h === world.old || (h.control === 'live'), 'removed containers of a live server'); h.running.clear(); h.foreign = []; },
  resetFinished: (c: Config, name: string) => { Object.assign(at(c), {control: 'none', owner: name, revision: undefined, journal: undefined}); },
  uncopied: (c: Config) => ({left: (at(c).units ? at(c).uncopied ?? [] : []).filter(i => !at(c).accepted?.includes(i.item)), stays: at(c).stays ?? []}),
  wipe: (c: Config, _name: string, {trees, discard}: {trees: Tree[]; discard: string[]}) => {
    const h = at(c), left = h.units ? h.uncopied ?? [] : [];
    violate(left.some(i => !discard.includes(i.item) && !h.accepted?.includes(i.item)), 'wiped data nobody named');
    const unknown = discard.filter(i => !left.some(l => l.item === i) && !h.accepted?.includes(i));
    if (h.units && unknown.length) throw new CliError('E_CONFIRM', `--discard names what is not in the list: ${unknown}`, {exit: 3});
    h.accepted = [...h.accepted ?? [], ...left.map(i => i.item)];
    delete h.uncopied;
    violate(h !== world.old || world.new.control !== 'live' || !sameData() && !afterOpenRunning(world.new), 'wiped without a serving copy');
    for (const t of trees) { delete h.files[treeKey(t)]; if (t.kind === 'volume') h.volumes.delete(t.name); }
    delete h.snapshots[originalRevision]; h.units = undefined; h.lock = undefined;
  },
  acquire: (c: Config, _op: string, _resources: string[], _wait: number, token: string) => {
    const h = at(c);
    if (h.lock && h.lock !== token) throw new CliError('E_LOCKED', 'VM control lock conflict for server', {exit: 3, retryable: true});
    h.lock = token;
    return token;
  },
  release: (c: Config, token: string) => { if (at(c).lock !== token) throw new Error('Lock ownership changed'); at(c).lock = undefined; },
  fetchSnapshot: (c: Config) => {
    const h = at(c);
    if (h.control === 'tombstone') throw new CliError('E_SERVER_MOVED', 'prod moved; this VM is locked', {exit: 3});
    if (h.control !== 'live') throw new Error('Cannot read VM control config');
    return structuredClone(h.snapshots[h.revision!]!);
  },
  fetchRevision: (c: Config, revision: string) => {
    const s = at(c).snapshots[revision];
    if (!s) throw new Error('Cannot read VM control config');
    return structuredClone(s);
  },
  storeSnapshot: (c: Config, s: Snapshot, token: string) => {
    const h = at(c);
    validateSnapshot(JSON.stringify(s));
    if (h.lock !== token || h.control === 'live') throw new Error('publish refused');
    violate(world.old.control !== 'tombstone' || world.old.running.size > 0, 'published while the old VM could still write');
    violate(!sameData(), 'published before the data was equal');
    violate(Object.values(world.dns).some(ip => ip !== NEW), 'published before the DNS switch');
    h.snapshots[s.revision] = structuredClone(s);
    Object.assign(h, {control: 'live', revision: s.revision, currentSince: tick()});
    return true;
  },
  moveHistory: (c: Config, id: string, entry?: HistoryEntryFile) => {
    const h = at(c);
    const rows = h.moveHistory?.id === id ? h.moveHistory.entries : [];
    if (!entry) return structuredClone(rows);
    violate(JSON.stringify(entry).includes(SECRET), 'a history record holds a secret');
    h.moveHistory = {id, entries: [...rows.filter(r => r[0] !== entry[0]), entry]};
    return structuredClone(h.moveHistory.entries);
  },
  commitSnapshot: (c: Config, _base: Snapshot, next: Snapshot, token: string) => {
    const h = at(c);
    if (h.lock !== token || h.control !== 'live') throw new Error('commit refused');
    validateSnapshot(JSON.stringify(next));
    violate(JSON.stringify(next.state).includes(SECRET), 'a history record holds a secret');
    const revision = crypto.randomUUID();
    h.snapshots[revision] = structuredClone({...next, revision});
    Object.assign(h, {revision, currentSince: tick()});
  },
  setup: (c: Config) => { at(c).owner = c.name; },
  resolveOrigin: (c: Config) => { c.originIp ??= at(c).ip; },
  verifyPublic: (c: Config) => {
    if (c.domains.some(d => d.hosts.some(h => world.dns[h] !== NEW)) || world.new.maintenance) throw new Error('public HTTPS verification failed');
  },
  extensionAuth: () => ({}),
  ensureLinkHost: (c: Config, self: {address: string}) => { at(c).link = self.address; return {publicKey: `key-${self.address}`}; },
  setLinkPeers: () => {},
  waitForHandshake: (c: Config) => { if (!at(c).link) throw new CliError('E_LINK_DOWN', 'no answer'); },
  removeLink: (c: Config) => { at(c).link = undefined; },
  saveConnection: (ssh: {host: string}, folder = join(process.cwd(), '.2server')) => writeFileSync(join(folder, 'connection.yaml'), Bun.YAML.stringify(ssh)),
};

export const real = {...moveOperations};
export function install() {
  const ops = moveOperations as unknown as Record<string, unknown>;
  for (const name of Object.keys(real) as (keyof typeof real)[]) {
    if (name === 'now') { ops[name] = tick; continue; }
    const effect = fakes[name];
    ops[name] = async (...args: unknown[]) => {
      if (dead) throw lost();
      if (!effect) throw new Error(`no fake for ${name}`);
      const index = calls++, hit = fault?.at === index ? fault : undefined;
      appWrites();
      log.push(name);
      const fail = () => { if (hit!.kill) dead = true; return lost(); };
      if (hit && !hit.after) throw fail();
      const result = await (effect as (...a: unknown[]) => unknown)(...args);
      violate(afterOpenRunning(world.old) && afterOpenRunning(world.new) && !world.discardConfirmed, `both VMs serve after ${name}`);
      if (hit) throw fail();
      return result;
    };
  }
}

export let dir: string, toFile: string;
export const cwd = process.cwd();
export const printed: string[] = [];
export const spies: {mockRestore(): void}[] = [];
export const connectionFile = () => join(dir, '.2server', 'connection.yaml');
export const connectedTo = () => (Bun.YAML.parse(readFileSync(connectionFile(), 'utf8')) as {host: string}).host;
export const connectionTo = (name: string) => writeFileSync(connectionFile(), Bun.YAML.stringify({kind: 'ssh', host: name, user: 'deploy', port: 22}));

// Hooks belong to the file that calls this, so each test file gets its own world.
export function useMoveWorld(): void {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'two-move-'));
    await mkdir(join(dir, '.2server'));
    toFile = join(dir, 'new.json');
    writeFileSync(toFile, JSON.stringify({version: 1, name: 'ignored', ssh: {kind: 'ssh', host: 'new.example', user: 'deploy'}, originIp: NEW, disks: []}));
    process.chdir(dir);
    install();
    for (const stream of ['log', 'error'] as const) spies.push(spyOn(console, stream).mockImplementation((...line: unknown[]) => { printed.push(line.join(' ')); }));
  });
  afterAll(async () => {
    Object.assign(moveOperations, real);
    for (const spy of spies) spy.mockRestore();
    process.chdir(cwd);
    await rm(dir, {recursive: true, force: true});
  });
  beforeEach(() => { world = freshWorld(); connectionTo('old.example'); printed.length = 0; log.length = 0; fault = undefined; dead = false; calls = 0; });
  afterEach(() => { setJson(false); setServer(); expect(world.violations).toEqual([]); });
}

// One CLI process: the kernel freed the lease of the one before it.
export async function cli(...args: string[]) {
  fault = undefined; dead = false; calls = 0;
  world.old.lease = world.new.lease = false;
  return invoke(args);
}
export async function faulted(plan: NonNullable<typeof fault>, ...args: string[]) {
  fault = plan; dead = false; calls = 0;
  world.old.lease = world.new.lease = false;
  return invoke(args);
}
export async function invoke(args: string[]) {
  try {
    const result = await moveCommand(args);
    emit(result);
    return {exit: 0, result, data: result.data as any, error: undefined};
  } catch (error) {
    return {exit: emitError('server move', error) as number, result: undefined, data: undefined, error: error as CliError};
  }
}
export const move = () => ['--to', toFile, '--apply'];
export const calledOps = () => log.filter(l => !l.includes(' '));
export const reads = /^(exportReadKeys|checkReadKeys|readHost|readMaintenance|uncopied|readUnits|measureTrees|missingMounts|missingImages|changedSince|fetchSnapshot|fetchRevision|resolveOrigin|moveInventory|planOriginSwitch|waitForMarker|edgeAnswersMarker|verifyPublic|extensionAuth|waitForHandshake)$/;
// Every call fails or kills the process before its effect, and, if it has one,
// fails after it too. A kill after call N is a kill before call N+1.
export const faults = (ops: string[]) => ops.flatMap((name, at) => [
  {name, at, kill: false, after: false}, {name, at, kill: true, after: false},
  ...(reads.test(name) ? [] : [{name, at, kill: false, after: true}]),
  ...(at === ops.length - 1 ? [{name, at, kill: true, after: true}] : []),
]);
export const journal = () => JSON.parse(world.old.journal!) as MoveJournal;
export const output = () => printed.join('\n');

export const keep = () => ({world: structuredClone(world), connection: readFileSync(connectionFile(), 'utf8')});
export function restore(saved: ReturnType<typeof keep>) {
  world = structuredClone(saved.world);
  writeFileSync(connectionFile(), saved.connection);
  printed.length = 0; log.length = 0;
}
// Everything that matters after a run, without ids and times. The page on an
// abandoned VM is only a courtesy, so a rollback comparison leaves it out.
// History adds revisions; what the server is stays.
export function servesOriginal(): boolean {
  if (world.old.control !== 'live') return false;
  const {config: now, env} = world.old.snapshots[world.old.revision!]!;
  const before = world.old.snapshots[originalRevision];
  return !before || isDeepStrictEqual({config: now, env}, {config: before.config, env: before.env});
}
export function outcome(abandoned = false) {
  const side = (h: Host) => ({control: h.control, owner: h.owner, running: [...h.running].sort(), timers: [...h.timers].sort(), policies: h.policies,
    locked: !!h.lock, link: !!h.link, source: h.source, readKeys: h.readKeys, maintenance: !(abandoned && h === world.new) && !!h.maintenance, units: !!h.units});
  const j = world.old.journal ? journal() : undefined;
  return {old: side(world.old), new: side(world.new), dns: world.dns, connection: connectedTo(), promoted: world.new.promoted,
    journal: j && {done: moveSteps.filter(s => j.done[s]), frozen: !!j.frozenAt, open: !!j.openedAt, closed: !!j.closedAt, rollingBack: !!j.rollingBackAt, failed: !!j.failed},
    oldIsOriginal: servesOriginal()};
}
export const moved = () => {
  expect(world.new.control).toBe('live');
  expect([...world.new.running].sort()).toEqual(allNames);
  expect(world.old.control).toBe('tombstone');
  expect(world.old.running.size).toBe(0);
  expect(connectedTo()).toBe('new.example');
};
export const restored = () => {
  expect(world.old).toMatchObject({control: 'live', owner: 'prod', policies: true, source: false});
  expect(servesOriginal()).toBe(true);
  expect([...world.old.running].sort()).toEqual(allNames);
  expect(world.old.timers.size).toBe(2);
  expect(world.old.lock).toBeUndefined();
  expect(world.old.maintenance).toBeUndefined();
  expect(world.old.link).toBeUndefined();
  expect(world.new.control).not.toBe('live');
  expect(world.new.running.size).toBe(0);
  expect(Object.values(world.dns)).toEqual([OLD, OLD]);
  expect(journal().closedAt).toBeDefined();
  expect(connectedTo()).toBe('old.example');
};

