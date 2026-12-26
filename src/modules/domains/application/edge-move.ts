// What a master move carries for an existing edge, read from `docker inspect` of
// its containers: the Compose project around `edge.container`. Caddy itself
// starts before the switch, to show the maintenance page on the new VM; the
// project's other services start once the move opens.
import type { Config } from '../../config/application/config';
import type { MoveBlocker,MoveUnit } from '../../extensions/domain/move';
import { composeStartScript,overrideFile,resumeScript,stopScript,verifyScript,type ComposeGroup,type EdgeMember } from '../infrastructure/edge-move';

export interface VmContainer {
  name: string; running: boolean; labels: Record<string, string>;
  mounts: {name: string; path: string}[];          // named volumes
  binds?: {source: string; path: string}[];
  image?: string; restart?: string; networks?: string[]; health?: string;
}
export interface EdgeFacts {
  sites?: string[];                                // Domains published in the managed release
  override?: string;
  networks?: {name: string; driver: string; project: string; app?: string}[];  // `app`: an isolated App's own
  composeChecks?: {dir: string; envFiles?: string[]; unreadable?: boolean; outside?: boolean}[];
  stale?: string[];                                // containers whose image tag has since moved
  logFiles?: string[];                             // files Caddy writes its logs to
}

export const inside = (path: string | undefined, root: string) => path === root || !!path?.startsWith(`${root}/`);
export const unique = <T>(items: T[]) => [...new Set(items)];
export const anonymous = (volume: string) => /^[0-9a-f]{64}$/.test(volume);
const builtin = ['bridge', 'host', 'none'];
// Present on every VM; nothing of the server is in them.
const system = ['/var/run/docker.sock', '/run/docker.sock', '/etc/localtime', '/etc/timezone', '/proc', '/sys', '/dev'];
const labelled = (c: VmContainer, name: string) => c.labels[`com.docker.compose.${name}`];
const list = (value: string | undefined) => (value ?? '').split(',').filter(Boolean);

// `shared` is copied by every move. `apps` are the adopted App containers, which
// may belong to the same project and move with their App.
export function existingEdge(c: Config, containers: VmContainer[], facts: EdgeFacts, o: {shared: string[]; apps: string[]}) {
  const blockers: MoveBlocker[] = [], notes: string[] = [];
  const parts: {unit: MoveUnit; containers: VmContainer[]}[] = [];
  const block = (code: string, subject: string, reason: string, fix: string) => blockers.push({code, subject, reason, fix});
  const edge = containers.find(x => x.name === c.edge.container);
  const project = edge && labelled(edge, 'project');
  if (!edge || !project || !labelled(edge, 'project.working_dir') || !labelled(edge, 'project.config_files')) {
    block('edge-compose', 'edge', `the web server container ${c.edge.container} ${edge ? 'was not started by Docker Compose' : 'does not exist'}, so it cannot be started on the new VM`,
      'Run Caddy as a Docker Compose service, run 2srv setup --apply, then rerun');
    return {parts, blockers, notes, claimed: [] as string[]};
  }
  // `compose run` leaves one-off containers in the project; they are not services.
  const members = containers.filter(x => x === edge || (labelled(x, 'project') === project && labelled(x, 'oneoff') !== 'True' && !o.apps.includes(x.name)));
  const running = members.filter(x => x === edge || x.running);
  for (const x of members) if (!running.includes(x)) notes.push(`container ${x.name} of the Caddy project is stopped; it is not started on the new VM`);

  // Each service is started once by name, and checked healthy before the move goes on.
  const services = running.map(x => labelled(x, 'service') ?? x.name);
  for (const service of unique(services.filter((s, i) => services.indexOf(s) !== i)))
    block('edge-service', 'edge', `the Caddy project runs more than one ${service} container`, 'Scale the service to one, then rerun');
  for (const x of running) {
    if (x.health === 'unhealthy') block('edge-service', 'edge', `${x.name} of the Caddy project is unhealthy`, 'Repair or stop it, then rerun');
    if (facts.stale?.includes(x.name)) block('edge-image', 'edge', `the image tag of ${x.name} now names another image than the one it runs`, 'Recreate it with docker compose up -d, then rerun');
  }

  // Containers of one project may come from different files and directories.
  const groupsOf = (of: VmContainer[]): ComposeGroup[] => {
    const groups = new Map<string, ComposeGroup>();
    for (const x of of) {
      const dir = labelled(x, 'project.working_dir') ?? '', files = list(labelled(x, 'project.config_files')), envFiles = list(labelled(x, 'project.environment_file'));
      const key = JSON.stringify([dir, files, envFiles]), group = groups.get(key) ?? {project, dir, files, envFiles, services: []};
      group.services = unique([...group.services, labelled(x, 'service') ?? x.name]);
      groups.set(key, group);
    }
    return [...groups.values()];
  };
  const groups = groupsOf(running), directories = unique(groups.map(g => g.dir));
  const carried = [...directories, ...o.shared];
  const needs = (path: string, what: string) => {
    if (carried.some(root => inside(path, root))) return;
    block('edge-path', 'edge', `${what} ${path} is outside the Caddy project directory ${directories.join(', ')}, so it does not move`,
      'Move it into the project directory, recreate the containers, then rerun');
  };
  for (const dir of directories)
    if (/^\/(home\/[^/]+|root)$/.test(dir)) block('edge-path', 'edge', `its Compose project directory ${dir} is a home directory`, 'Give the Caddy project a directory of its own, then rerun');
  for (const group of groups) {
    for (const file of group.files) {
      if (file !== overrideFile) needs(file, 'the Compose file');
      else if (facts.override === undefined) block('edge-path', 'edge', `${overrideFile} is missing`, 'Run 2srv setup --apply, which writes it again, then rerun');
    }
    for (const file of group.envFiles) needs(file, 'the env file');
  }
  for (const check of facts.composeChecks ?? []) {
    if (!directories.includes(check.dir)) continue;
    if (check.unreadable) block('edge-compose', 'edge', `docker compose cannot read the project in ${check.dir}`, `Make "docker compose config" work there without variables from your shell, then rerun`);
    if (check.outside) block('edge-path', 'edge', `a Compose file in ${check.dir} includes or extends a file outside that directory`, 'Keep included files inside it, then rerun');
    for (const file of check.envFiles ?? []) needs(file, 'the env file');
  }
  for (const x of running) for (const bind of x.binds ?? [])
    if (!system.some(root => inside(bind.source, root))) needs(bind.source, `${x.name} mounts`);
  // A log that grows during the outage would never pass the checksum comparison.
  for (const file of facts.logFiles ?? [])
    if (edge.mounts.some(m => inside(file, m.path) && !anonymous(m.name)) || edge.binds?.some(b => inside(file, b.path) && carried.some(root => inside(b.source, root))))
      block('edge-logs', 'edge', `Caddy writes the log file ${file} into data that moves, which cannot be copied while visitors are served`,
        'Log to stderr (output stderr), reload Caddy, then rerun');

  const external: string[] = [];
  // The networks of isolated Apps are made again by the Apps themselves.
  const appNetworks = (facts.networks ?? []).filter(n => n.app).map(n => n.name);
  const member = (x: VmContainer): EdgeMember => ({name: x.name, restart: x.restart ?? 'no', networks: (x.networks ?? []).filter(n => !builtin.includes(n) && !appNetworks.includes(n))});
  for (const name of unique(running.flatMap(x => member(x).networks))) {
    const network = facts.networks?.find(n => n.name === name);
    if (network && network.project !== project) {
      external.push(name);
      if (network.driver !== 'bridge') block('edge-network', 'edge', `the network ${name} uses the driver ${network.driver}, which a move does not recreate`, 'Use a bridge network, then rerun');
    }
  }
  const override = groups.some(g => g.files.includes(overrideFile)) ? facts.override : undefined;
  const part = (name: string, start: MoveUnit['start'], of: VmContainer[], paths: string[], stops: boolean) => {
    const moving = of.map(member);
    const images = unique(of.map(x => x.image).filter((ref): ref is string => !!ref));
    parts.push({containers: of, unit: {
      name, kind: 'service', start, paths, volumes: [], timers: [],
      // Sent from the old VM as it is, unless a digest already names it exactly:
      // a tag may have moved since, and a built or adopted image has no registry.
      images: images.map(ref => ({ref, local: !ref.includes('@')})),
      scripts: {
        stop: stops ? stopScript(moving) : ': # keeps showing the maintenance page',
        resume: resumeScript(moving),
        start: composeStartScript({groups: groupsOf(of), members: moving, external, override}),
        verify: verifyScript(moving),
      },
    }});
  };
  part('edge', 'before-open', [edge], directories, false);
  const others = running.filter(x => x !== edge);
  if (others.length) part('edge-services', 'after-open', others, [], true);
  const volumes = unique(running.flatMap(x => x.mounts.map(m => m.name)).filter(n => !anonymous(n)));
  notes.push(`existing Caddy (Compose project ${project}) moves with ${directories.join(', ')}${volumes.length ? ` and volume ${volumes.join(', ')}` : ''}`);
  return {parts, blockers, notes, claimed: members.map(x => x.name)};
}
