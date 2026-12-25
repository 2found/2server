// What every VM program of a move shares. Python, so file names with spaces or
// newlines and values from the CLI never pass through shell quoting.
export const prelude = String.raw`import base64, contextlib, fcntl, json, os, re, shutil, stat, subprocess, sys, uuid
from datetime import datetime, timezone
ARG = json.loads(base64.b64decode(INPUT))
ROOT = '/opt/2server'
CONTROL = ROOT + '/control'
warnings = []

def refuse(message, code='E_FAILED'):
    print(json.dumps({'refused': message, 'code': code}))
    sys.exit(0)
def done(value=None):
    print(json.dumps({'ok': value, 'warnings': warnings}))
    sys.exit(0)
def run(*args):
    return subprocess.run(list(args), check=True, capture_output=True, text=True).stdout

def read_file(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, encoding='utf-8') as f:
        return f.read()
def write_file(path, data, mode=0o600):
    temp = path + '.tmp-' + uuid.uuid4().hex
    with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode), 'w') as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp, path)

# The same kernel lock as every other writer of control state.
@contextlib.contextmanager
def mutex():
    os.makedirs(CONTROL, mode=0o700, exist_ok=True)
    fd = os.open(CONTROL + '/mutex', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)

def revision_snapshot(revision):
    text = read_file(CONTROL + '/revisions/' + revision + '/snapshot.json')
    if text is None:
        refuse('Control revision ' + revision + ' is missing')
    return json.loads(text)
def current():
    link = CONTROL + '/current'
    if not os.path.lexists(link):
        return None, None
    found = re.fullmatch(r'revisions/([a-f0-9-]{36})', os.readlink(link))
    if not found:
        refuse('control/current does not name a revision')
    return found[1], revision_snapshot(found[1])
def is_live():
    revision, snapshot = current()
    return revision is not None and 'moved' not in snapshot
def point(revision):
    temp = CONTROL + '/next-' + revision
    if os.path.lexists(temp):
        os.unlink(temp)
    os.symlink('revisions/' + revision, temp)
    os.replace(temp, CONTROL + '/current')

def owner():
    text = read_file(ROOT + '/edge/owner')
    return None if text is None else text.strip()
def set_owner(name):
    os.makedirs(ROOT + '/edge', exist_ok=True)
    write_file(ROOT + '/edge/owner', name + '\n', 0o644)

def have_docker():
    return shutil.which('docker') is not None
def containers():
    ids = run('docker', 'ps', '-aq').split() if have_docker() else []
    return json.loads(run('docker', 'inspect', *ids)) if ids else []
def container_name(c):
    return c['Name'].lstrip('/')
def is_edge(c, edge):
    return container_name(c) == edge or (c['Config'].get('Labels') or {}).get('com.docker.compose.project') == 'two-server-edge'

def mounts():
    decode = lambda s: re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), s)
    with open('/proc/self/mountinfo', errors='surrogateescape') as f:
        return {decode(line.split(' ')[4]) for line in f}

def volume_names():
    return set(run('docker', 'volume', 'ls', '-q').split()) if have_docker() else set()
def inspect_volume(name):
    found = json.loads(run('docker', 'volume', 'inspect', name))[0]
    # A bind or network volume keeps its data elsewhere and is empty until used.
    if found['Driver'] != 'local' or found.get('Options'):
        refuse('Volume ' + name + ' uses a driver or mount options that a move does not handle')
    return found

# Where a tree is on this VM, and whether it is there. A symlink on the way would
# put a copy, or a deletion, somewhere the tree does not name.
def resolve(tree):
    name = tree['name']
    if tree['kind'] == 'volume':
        if name not in volume_names():
            root = run('docker', 'info', '-f', '{{.DockerRootDir}}').strip() if have_docker() else '/var/lib/docker'
            return root + '/volumes/' + name + '/_data', False
        path = inspect_volume(name)['Mountpoint']
    else:
        path = name
    if os.path.realpath(path) != path:
        refuse(path + ' is or passes through a symlink')
    if not os.path.lexists(path):
        return path, False
    if not os.path.isdir(path):
        refuse(path + ' is not a directory')
    return path, True
`;
