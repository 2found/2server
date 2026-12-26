// Removes old control revisions and releases on a VM. These scripts delete files
// as root, so whatever they cannot prove unused stays.
import { controlRoot } from './lock';

export const retained = { control: 20, app: 5, edge: 5, extension: 5 };
// Another session may have uploaded a directory and not made it current yet.
export const minAgeSeconds = 3600;
// A cleanup runs under a lock, so one run removes no more than this.
export const removalsPerRun = 50;

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
export const releaseName = uuid;
// A retired domain publishes a release named by mktemp.
export const edgeReleaseName = `${uuid}|retire\\.[A-Za-z0-9]{6}`;
// Work directories of an edge script that was killed. They never count as releases.
export const edgeLeftover = '\\.(?:merge|maintenance)\\.[A-Za-z0-9]{6}';

// What names a directory that must stay: a symlink to it, or a file holding its
// name. A `required` link that is missing or broken stops the whole cleanup.
export type Pin = { link: string; required?: boolean } | { file: string };
export interface Retention {
  dir: string; keep: number; pinned: Pin[]; pattern: string; minAgeSeconds: number;
  leftovers?: string;
  containers?: boolean;  // false: no container can mount one, so Docker is not asked
  lock: string;          // the file whoever publishes into `dir` holds locked
}

const program = String.raw`import fcntl, json, os, re, shutil, stat, subprocess, sys, time

class Unsure(Exception):
    pass

def warn(text):
    sys.stderr.write('warning: cleanup of %s: %s\n' % (ARG['dir'], text))

def moving():
    path = ARG['journal']
    if not os.path.lexists(path):
        return False
    try:
        with open(path) as handle:
            return not json.load(handle).get('closedAt')
    except (OSError, ValueError, AttributeError):
        raise Unsure('the move journal is unreadable') from None

def docker(*args):
    try:
        done = subprocess.run(['docker', *args], capture_output=True, text=True, timeout=20)
    except subprocess.TimeoutExpired:
        raise Unsure('Docker did not answer') from None
    return done.stdout if done.returncode == 0 else None

def container_paths():
    """Every host path a container, running or stopped, mounts or was started from."""
    if not shutil.which('docker'):
        return []
    for attempt in range(3):
        ids = docker('ps', '-aq', '--no-trunc')
        if ids is None:
            break
        if not ids.split():
            return []
        # One that is removed between the two calls fails the second: ask again.
        rows = docker('inspect', '--format', '{{json .Mounts}}\t{{json .HostConfig.Binds}}\t{{json .Config.Labels}}', *ids.split())
        if rows is None:
            continue
        paths, volumes = [], set()
        for row in rows.splitlines():
            mounts, binds, labels = (json.loads(part) for part in row.split('\t'))
            for mount in mounts or []:
                paths.append(mount.get('Source') or '')
                if mount.get('Type') == 'volume' and mount.get('Name'):
                    volumes.add(mount['Name'])
            paths += [bind.split(':')[0] for bind in binds or []]
            labels = labels or {}
            directory = labels.get('com.docker.compose.project.working_dir') or ''
            paths.append(directory)
            for key in ('config_files', 'environment_file'):
                for value in (labels.get('com.docker.compose.project.' + key) or '').split(','):
                    if value:
                        paths.append(os.path.join(directory, value))
        if volumes:
            # A local volume may be a bind of a host directory.
            options = docker('volume', 'inspect', '--format', '{{json .Options}}', *sorted(volumes))
            if options is None:
                continue
            paths += [(json.loads(line) or {}).get('device') or '' for line in options.splitlines()]
        return [path for path in paths if path.startswith('/')]
    raise Unsure('the containers could not be listed')

def mount_points():
    try:
        with open('/proc/self/mountinfo') as handle:
            return [re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), line.split()[4]) for line in handle]
    except FileNotFoundError:
        return []

def size_of(path):
    total = 0
    for folder, _, names in os.walk(path):
        for name in names:
            total += os.lstat(os.path.join(folder, name)).st_blocks * 512
    return total

def clean():
    """What was removed, or with 'dry' would be: (entries, bytes, those still in use)."""
    base = ARG['dir']
    try:
        top = os.lstat(base)
    except FileNotFoundError:
        return 0, 0, 0
    if not stat.S_ISDIR(top.st_mode) or top.st_uid != os.geteuid():
        raise Unsure('it is not a plain directory of its own')
    if moving():
        if ARG.get('report'):
            raise Unsure('a server move is open')
        return 0, 0, 0
    found = []
    for name in os.listdir(base):
        leftover = bool(ARG.get('leftovers') and re.fullmatch(ARG['leftovers'], name))
        if not leftover and not re.fullmatch(ARG['pattern'], name):
            continue
        s = os.lstat(os.path.join(base, name))
        if stat.S_ISDIR(s.st_mode) and s.st_uid == os.geteuid() and s.st_dev == top.st_dev:
            # ctime: a copy keeps the mtime of the directory it was copied from.
            found.append((s.st_ctime_ns, name, leftover, s.st_ino))
    kept = {entry[1] for entry in sorted((e for e in found if not e[2]), reverse=True)[:ARG['keep']]}
    old = [e for e in found if e[1] not in kept and time.time() - e[0] / 1e9 >= ARG['minAgeSeconds']]
    real = os.path.realpath(base)
    for pin in ARG['pinned']:
        if 'link' in pin:
            path = pin['link']
            if not os.path.lexists(path):
                if pin.get('required'):
                    raise Unsure(path + ' is missing')
                continue
            if not os.path.islink(path):
                raise Unsure(path + ' is not a link')
            target = os.path.realpath(path)
            if pin.get('required') and (os.path.dirname(target) != real or not os.path.isdir(target)):
                raise Unsure(path + ' does not name a directory here')
            kept.add(os.path.basename(target))
            kept.add(os.path.basename(os.readlink(path).rstrip('/')))
        else:
            try:
                with open(pin['file'], 'rb') as handle:
                    data = handle.read(4097)
            except FileNotFoundError:
                continue
            if len(data) > 4096:
                raise Unsure(pin['file'] + ' is too long')
            kept.add(os.path.basename(data.decode('utf-8', 'replace').strip().rstrip('/')))
    old = sorted(e for e in old if e[1] not in kept)
    if not old:
        return 0, 0, 0
    used = set()
    for path in (container_paths() if ARG['containers'] else []) + mount_points():
        used.add(os.path.normpath(path))
        used.add(os.path.realpath(path))
    removed, freed, busy, failed = 0, 0, 0, []
    for _, name, _, inode in old:
        if removed == ARG['batch']:
            break
        mine = (os.path.join(base, name), os.path.join(real, name))
        if any(path == own or path.startswith(own + '/') for path in used for own in mine):
            busy += 1
            continue
        try:
            s = os.lstat(mine[0])
            if s.st_ino == inode and stat.S_ISDIR(s.st_mode):
                size = size_of(mine[0]) if ARG.get('report') else 0
                if not ARG.get('dry'):
                    shutil.rmtree(mine[0])
                removed += 1
                freed += size
        except OSError as error:
            failed.append('%s (%s)' % (name, error.strerror))
    if failed:
        warn('%d could not be removed, such as %s' % (len(failed), failed[0]))
    return removed, freed, busy

def attempt():
    try:
        return clean()
    except Unsure as error:
        warn('skipped, %s' % error)
    except Exception as error:
        warn('failed (%s)' % type(error).__name__)
`;

// A bash step that always succeeds. Run it after the commit point, inside the
// lock that guards \`dir\`: the pins are read on the VM, at that moment.
export function retentionScript(o: Retention): string {
  const input = { containers: true, ...o, batch: removalsPerRun, journal: `${controlRoot}/move.json` };
  return `python3 -I - <<'PY_RETENTION' || echo 'warning: old files were not cleaned up' >&2
import json
ARG = json.loads(${JSON.stringify(JSON.stringify(input))})
${program}
attempt()
PY_RETENTION`;
}

// `server cleanup`: the same rules with no limit on how many go, one JSON line
// per directory that has something to say. It waits for the lock of each directory,
// because a script of a killed command may still be publishing there.
export function cleanupScript(rules: Retention[], apply: boolean, waitSeconds = 30): string {
  const input = rules.map(rule => ({ containers: true, ...rule, batch: -1, report: true, dry: !apply, journal: `${controlRoot}/move.json` }));
  return `python3 -I - <<'PY_CLEANUP'
import json
RULES = json.loads(${JSON.stringify(JSON.stringify(input))})
${program}
def warn(text):
    problems.append(text)

def locked():
    fd = os.open(ARG['lock'], os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    until = time.monotonic() + ${waitSeconds}
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
        except BlockingIOError:
            if time.monotonic() > until:
                os.close(fd)
                return None
            time.sleep(0.5)

for ARG in RULES:
    problems = []
    if not os.path.isdir(ARG['dir']):
        continue
    fd = None if ARG['dry'] else locked()
    if fd is None and not ARG['dry']:
        warn('skipped, another command is using it')
        result = None
    else:
        result = attempt()
    if fd is not None:
        os.close(fd)
    entries, size, busy = result or (0, 0, 0)
    if entries or busy or problems:
        print(json.dumps({'dir': ARG['dir'], 'entries': entries, 'bytes': size, 'inUse': busy, 'problems': problems}), flush=True)
PY_CLEANUP`;
}

// Runs on every save, under the control mutex.
export const controlRule: Retention = {
  containers: false, lock: `${controlRoot}/mutex`,
  dir: `${controlRoot}/revisions`, keep: retained.control, pattern: releaseName, minAgeSeconds,
  pinned: [{ link: `${controlRoot}/current`, required: true }],
};
// Compose Apps write no .release file: their containers name the releases.
export const appRule = (name: string): Retention => ({
  dir: `/opt/2server/apps/${name}/releases`, keep: retained.app, pattern: releaseName, minAgeSeconds,
  pinned: ['blue', 'green'].map(color => ({ file: `/opt/2server/apps/${name}/${color}.release` })),
  lock: `/var/lock/2server-app-${name}.lock`,
});
const edge = '/opt/2server/edge';
export const edgeRule: Retention = {
  dir: `${edge}/releases`, keep: retained.edge, pattern: edgeReleaseName, leftovers: edgeLeftover, minAgeSeconds,
  pinned: [{ link: `${edge}/current`, required: true }, { file: `${edge}/previous` },
    ...['next', 'restore', 'rollback'].map(suffix => ({ link: `${edge}/current.${suffix}` }))],
  lock: '/var/lock/2server-edge.lock',
};
const extensionLock = (name: string) => `/var/lock/2server-extension-${name}.lock`;
export const extensionRule = (name: string, root = `/opt/2server/extensions/${name}`): Retention => ({
  dir: `${root}/releases`, keep: retained.extension, pattern: releaseName, minAgeSeconds,
  pinned: [{ link: `${root}/current`, required: true }, { link: `${root}/current.next` }], lock: extensionLock(name),
});
// Monitoring runs from a copy beside its releases, so nothing points at one.
export const copiedReleaseRule = (name: string, root: string): Retention => ({
  dir: `${root}/releases`, keep: retained.extension, pattern: releaseName, minAgeSeconds, pinned: [], lock: extensionLock(name),
});
// The files before a monitoring deploy, with their secrets: a failed deploy leaves
// them to be inspected, and only the newest one stays.
export const rollbackCopyRule = (name: string, root: string): Retention => ({
  dir: root, keep: 1, pattern: 'rollback\\.[A-Za-z0-9]{6}', minAgeSeconds, pinned: [], lock: extensionLock(name),
});
export const controlRetention = () => retentionScript(controlRule);
export const appRetention = (name: string) => retentionScript(appRule(name));
export const edgeRetention = () => retentionScript(edgeRule);
export const extensionRetention = (name: string, root?: string) => retentionScript(extensionRule(name, root));
