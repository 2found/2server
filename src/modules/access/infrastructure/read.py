"""The one program a read-only SSH key can run, as root, through sudo.

The key holder is hostile. They control the bytes on stdin, how many sessions
they open and how fast they read the answer; nothing else. argv comes from the
root-owned authorized_keys and sudoers, SSH_ORIGINAL_COMMAND is never read.
It reads, it never changes the server, it runs no shell, and no secret value
leaves it. Installed as one file after redact.py. Python 3.10+, standard library.
"""
import fcntl
import json
import os
import re
import select
import signal
import stat
import subprocess
import sys
import time

ROOT = '/opt/2server'
TRUSTED_UID = 0
PATH = '/usr/sbin:/usr/bin:/sbin:/bin'
PROTOCOL = '2srv-read/1'

REQUEST_BYTES = 4096
REQUEST_SECONDS = 10
RESPONSE_BYTES = 2 * 1024 * 1024
LOG_BYTES = 2 * 1024 * 1024        # raw docker output kept, newest first
LOG_TEXT_BYTES = 1536 * 1024       # of it, what an answer carries after redaction
STATE_FILE_BYTES = 8 * 1024 * 1024
MAX_TAIL = 2000
SLOTS = 2
# Seconds from the request to the last byte of the answer.
SECONDS = {'state': 40, 'pods': 40, 'logs': 60, 'doctor': 400}
DOCTOR_SECONDS = 360
DOCTOR_CACHE_SECONDS = 60

# Matched with fullmatch only: `$` would let a trailing newline through.
KEY_NAME = re.compile(r'[a-z][a-z0-9-]{0,31}')
APP_NAME = re.compile(r'[a-z][a-z0-9-]{0,47}')
CONTAINER_NAME = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}')
SINCE = re.compile(r'([1-9][0-9]{0,5})([smhd])')
REVISION = re.compile(r'revisions/([a-f0-9-]{36})')
CONTAINER_ID = re.compile(r'[a-f0-9]{64}')

CHILDREN = set()


class Refused(Exception):
    """Answered to the key holder: the message is fixed text and names they sent."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def clip(value, limit=512):
    return CONTROLS.sub('', value.replace('\n', ' ').replace('\t', ' '))[:limit] if isinstance(value, str) else None


# ---------------------------------------------------------------- the server's records

def open_trusted(path, private, directory=False, dir_fd=None):
    """Opens without following a link; refuses what someone else could have written."""
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | (os.O_DIRECTORY if directory else 0)
    fd = os.open(path, flags, dir_fd=dir_fd)
    info = os.fstat(fd)
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    if not kind(info.st_mode) or info.st_uid != TRUSTED_UID or info.st_mode & (0o077 if private else 0o022):
        os.close(fd)
        raise Refused('refused', 'a server record is not a root-only file; inspect it with an operator connection')
    return fd


def read_fd(fd, limit=STATE_FILE_BYTES):
    with os.fdopen(fd, 'rb') as handle:
        data = handle.read(limit + 1)
    if len(data) > limit:
        raise Refused('failed', 'a server record is too large')
    return data.decode('utf-8', 'replace')


def record(*parts, limit=STATE_FILE_BYTES):
    """A small file under ROOT, or None when it is not there."""
    try:
        return read_fd(open_trusted(os.path.join(ROOT, *parts), False), limit)
    except FileNotFoundError:
        return None
    except OSError:
        raise Refused('refused', 'a server record could not be opened safely')


class Server:
    """The current control snapshot, read the way the operator's CLI reads it."""

    def __init__(self):
        opened = []
        try:
            opened.append(open_trusted(ROOT, False, True))
            opened.append(open_trusted('control', True, True, opened[-1]))
            control = opened[-1]
            target = REVISION.fullmatch(os.readlink('current', dir_fd=control))
            if not target:
                raise Refused('refused', 'the current control revision is not valid')
            opened.append(open_trusted('revisions', True, True, control))
            opened.append(open_trusted(target[1], True, True, opened[-1]))
            text = read_fd(open_trusted('snapshot.json', True, dir_fd=opened[-1]))
        except OSError:
            raise Refused('refused', 'the control state could not be opened safely (missing, or a link)')
        finally:
            for fd in opened:
                os.close(fd)
        try:
            self.snapshot = json.loads(text)
            self.config = self.snapshot['config']
            self.name = self.config['name']
            if not APP_NAME.fullmatch(self.name):
                raise ValueError(self.name)
        except (ValueError, KeyError, TypeError, RecursionError):
            raise Refused('failed', 'the control snapshot could not be read')
        self.revision = target[1]
        owner = (record('edge', 'owner', limit=256) or '').strip()
        moved = self.snapshot.get('moved')
        if moved is not None or owner == self.name + ':moved':
            to = (moved or {}).get('to') or {}
            where = to.get('address') or (to.get('ssh') or {}).get('host') or (to.get('ssh') or {}).get('instance')
            raise Refused('moved', 'this server moved' + (' to ' + clip(where, 253) if where else '')
                          + '; this VM answers no more reads. Ask the operator for a key on the new one')
        if owner != self.name:
            raise Refused('refused', 'this VM belongs to another server')

    def redactor(self, containers):
        redact = Redactor()
        for value in (self.snapshot.get('env') or {}).values():
            redact.add(value)
        # An adopted Compose App's secret namespace holds its whole environment.
        composed = {a.get('name') for a in self.config.get('apps') or [] if a.get('compose')}
        for app, values in (self.snapshot.get('appSecrets') or {}).items():
            for name, value in values.items():
                redact.add_env(name, value) if app in composed else redact.add(value)

        def walk(node, depth=0):
            if depth > 24:
                return
            if isinstance(node, list):
                for item in node:
                    walk(item, depth + 1)
            elif isinstance(node, dict):
                for key, value in node.items():
                    if key == 'secrets':
                        continue  # names of server secrets, not their values
                    if key in ('env', 'environment', 'instanceEnv'):
                        for name, item in environment(value):
                            redact.add_env(name, item)
                    elif isinstance(value, str):
                        if names_secret(key) or 'PRIVATE KEY' in value or CREDENTIAL_URL.search(value):
                            redact.add(value)
                    else:
                        walk(value, depth + 1)

        walk(self.config)
        for text in (self.snapshot.get('state') or {}).values():
            try:
                walk(json.loads(text))
            except (ValueError, RecursionError):
                if 'PRIVATE KEY' in text:
                    redact.add(text)
        # What processes really see, including values bindings made on the VM.
        for container in containers:
            for name, value in environment(container['env']):
                redact.add_env(name, value)
        return redact


def names_secret(key):
    """A field whose value is a secret; `…Env`, `…File` and `…Path` say where one is."""
    return bool(SECRET_NAME.search(key)) and not key.endswith(('Env', 'File', 'Path'))


def environment(value):
    if isinstance(value, dict):
        return [(str(k), v if isinstance(v, str) else json.dumps(v)) for k, v in value.items()]
    if isinstance(value, list):
        return [tuple(item.split('=', 1)) for item in value if isinstance(item, str) and '=' in item]
    return []


# ---------------------------------------------------------------- Docker

def kill_children():
    for child in list(CHILDREN):
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except (OSError, AttributeError):
            pass


def run(argv, seconds, limit=16 * 1024 * 1024, errors=False, newest=False):
    """(output, exit code, cut) of a command given as a list; no shell ever sees it.

    `newest` keeps the end of a long output, from a line break on.
    """
    child = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT if errors else subprocess.DEVNULL, start_new_session=True,
                             env={'PATH': PATH, 'LC_ALL': 'C', 'HOME': '/root'}, cwd='/')
    CHILDREN.add(child)
    kept, size, cut, deadline = [], 0, False, time.monotonic() + seconds
    try:
        fd = child.stdout.fileno()
        while True:
            wait = deadline - time.monotonic()
            if wait <= 0 or not select.select([fd], [], [], wait)[0]:
                raise Refused('failed', argv[0] + ' did not answer in time')
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            kept.append(chunk)
            size += len(chunk)
            if size > limit:
                cut = True
                if not newest:
                    raise Refused('failed', 'the answer of ' + argv[0] + ' is too large')
                while len(kept) > 1 and size - len(kept[0]) >= limit:
                    size -= len(kept.pop(0))
        code = child.wait(timeout=max(1, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        raise Refused('failed', argv[0] + ' did not answer in time')
    finally:
        if child.poll() is None:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except OSError:
                pass
            child.wait()
        child.stdout.close()
        CHILDREN.discard(child)
    data = b''.join(kept)
    if cut:
        # From a whole line on: half a line could hold half a value.
        data = data[-limit:]
        data = data[data.find(b'\n') + 1:] if b'\n' in data else b''
    return data, code, cut


INSPECT = ('{"id":{{json .Id}},"name":{{json .Name}},"image":{{json .Config.Image}},"imageId":{{json .Image}},'
           '"labels":{{json .Config.Labels}},"env":{{json .Config.Env}}}')


def containers():
    """Every container. Env is read for redaction and never leaves this process."""
    listed, code, _ = run(['docker', 'ps', '-a', '-q', '--no-trunc'], 20)
    if code:
        raise Refused('failed', 'Docker did not answer')
    ids = [i for i in listed.decode('ascii', 'replace').split() if CONTAINER_ID.fullmatch(i)]
    if not ids:
        return []
    command = ['docker', 'inspect', '--type', 'container', '--format', INSPECT, '--']
    output, code, _ = run(command + ids, 30)
    lines = output.split(b'\n')
    if code:
        # One went away meanwhile: ask one at a time.
        lines = []
        for i in ids:
            one, failed, _ = run(command + [i], 10)
            if not failed:
                lines += one.split(b'\n')
    found = []
    for line in lines:
        if line.strip():
            item = json.loads(line)
            item['name'] = item['name'].lstrip('/')
            item['labels'] = item['labels'] or {}
            found.append(item)
    return found


class Images:
    """The labels an image declares itself, which therefore prove nothing."""

    def __init__(self):
        self.seen = {}

    def declares(self, container, label):
        image = container['imageId']
        if image not in self.seen:
            output, code, _ = run(['docker', 'image', 'inspect', '--format', '{{json .Config.Labels}}', '--', image], 20)
            try:
                self.seen[image] = None if code else (json.loads(output) or {})
            except ValueError:
                self.seen[image] = None
        labels = self.seen[image]
        return labels is None or label in labels


def ours(server, images, container):
    """This server's container. The owner label counts only if 2server set it: an
    image can declare the same label, but it cannot choose a container's name."""
    if container['labels'].get('io.2server.owner') != server.name or not CONTAINER_NAME.fullmatch(container['name']):
        return False
    return container['name'].startswith('two-%s-' % server.name) or not images.declares(container, 'io.2server.owner')


# ---------------------------------------------------------------- what an answer may hold

# Kept as written: redaction of a name would make the configuration unreadable.
IDENTIFIERS = ('name', 'kind', 'template', 'image', 'zone', 'hosts', 'port', 'provider', 'node')
HIDDEN = '(hidden)'


def scrub(node, redact, key='', depth=0):
    """The configuration without environment values or file contents."""
    if depth > 24:
        return HIDDEN
    # The names of server secrets, by the variable that receives each.
    if key == 'secrets' and isinstance(node, (dict, list)):
        entries = node.items() if isinstance(node, dict) else enumerate(node)
        kept = {k: redact(v) if isinstance(v, str) else scrub(v, redact, '', depth + 1) for k, v in entries}
        return kept if isinstance(node, dict) else list(kept.values())
    if key in ('env', 'environment', 'instanceEnv'):
        if isinstance(node, dict):
            return {k: HIDDEN for k in node}
        if isinstance(node, list):
            return [item.split('=', 1)[0] + '=' + HIDDEN if isinstance(item, str) else HIDDEN for item in node]
        return HIDDEN
    if isinstance(node, dict):
        return {k: scrub(v, redact, k, depth + 1) for k, v in node.items()}
    if isinstance(node, list):
        return [scrub(item, redact, key, depth + 1) for item in node]
    if isinstance(node, str):
        if key == 'content' or names_secret(key):
            return HIDDEN
        return node if key in IDENTIFIERS else redact(node)
    return node


def history(state):
    """The same fields `2srv history` shows, newest first."""
    records = []
    for path, text in state.items():
        if path.startswith('deployments/'):
            try:
                item = json.loads(text)
            except (ValueError, RecursionError):
                continue
            if isinstance(item, dict):
                records.append(item)
    records.sort(key=lambda r: str(r.get('appliedAt') or ''), reverse=True)

    def entry(r):
        by = r.get('by') if isinstance(r.get('by'), dict) else {}
        document = r.get('document') if isinstance(r.get('document'), dict) else {}
        kind, name = clip(document.get('kind')), clip((document.get('metadata') or {}).get('name'))
        named = '%s/%s' % ('App' if kind == 'Extension' and document.get('template') else kind, name) if kind and name else None
        ok = r.get('ok') is not False
        who = None
        if clip(by.get('user')) and clip(by.get('host')):
            who = {'user': clip(by.get('user')), 'host': clip(by.get('host'))}
            if clip(by.get('agent')):
                who['agent'] = clip(by.get('agent'))
        found = {'time': clip(r.get('appliedAt')), 'action': clip(r.get('action')), 'resource': clip(r.get('resource')) or named,
                 'ok': ok, 'by': who, 'image': clip(r.get('resolvedImage') if ok else r.get('requestedImage'))}
        if clip(r.get('code')):
            found['code'] = clip(r.get('code'))
        return found

    return [entry(r) for r in records[:50]]


def locks():
    """Who holds the control lock. Never its token."""
    base = os.path.join(ROOT, 'control', 'lock')
    try:
        names = os.listdir(base)
    except (FileNotFoundError, NotADirectoryError):
        return {'locked': False}
    held = []
    for directory in [base] if 'scoped' not in names else [os.path.join(base, n) for n in sorted(names) if n != 'scoped']:
        holder = {}
        for file, keys in (('metadata.json', ('operation', 'operator', 'host', 'createdAt')), ('resources.json', ())):
            try:
                value = json.loads(read_fd(open_trusted(os.path.join(directory, file), False), 4096))
            except (OSError, ValueError, Refused):
                continue
            if keys and isinstance(value, dict):
                holder.update({k: clip(value[k], 128) for k in keys if isinstance(value.get(k), str)})
            elif isinstance(value, list):
                holder['resources'] = [clip(v, 128) for v in value[:64]]
        held.append(holder)
    return {'locked': True, 'holders': held[:32]}


def op_state(server, request):
    try:
        found = containers()
    except (Refused, OSError):
        found = []
    redact = server.redactor(found)
    return {'server': server.name, 'revision': server.revision, 'config': scrub(server.config, redact),
            'history': history(server.snapshot.get('state') or {}), 'lock': locks()}


def op_pods(server, request):
    found, images = containers(), Images()
    redact = server.redactor(found)
    listed, code, _ = run(['docker', 'ps', '-a', '--no-trunc', '--format', '{{.ID}} {{.Status}}'], 20)
    status = dict(line.split(' ', 1) for line in listed.decode('utf-8', 'replace').splitlines() if ' ' in line)
    rows = []
    for container in found:
        if ('name' in request and container['name'] != request['name']) or not ours(server, images, container):
            continue
        row = {'id': container['id'][:12], 'name': container['name'], 'image': redact(clip(container['image']) or ''),
               'status': clip(status.get(container['id'], ''))}
        app = container['labels'].get('io.2server.app')
        if isinstance(app, str) and APP_NAME.fullmatch(app) and not images.declares(container, 'io.2server.app'):
            row['app'] = app
        rows.append(row)
    return {'rows': sorted(rows, key=lambda r: r['name'])[:1000]}


def app_containers(server, name):
    """(names, note) of the containers that serve an image App on this VM, from the
    server's own records: nothing a container says about itself picks them."""
    app = next((a for a in server.config.get('apps') or [] if a.get('name') == name), None)
    if app is None:
        raise Refused('not_found', 'no App %s with an image on this server' % name)
    color = (record('apps', name, 'current', limit=64) or '').strip()
    if color not in ('blue', 'green'):
        raise Refused('not_found', 'App %s has no release that serves' % name)
    try:
        saved = json.loads(record('apps', name, color + '.json') or 'null')
        if saved.get('compose'):
            return [saved['compose']['containers'][color]], None
        count = 1 if saved.get('replicas') is None else max(0, min(int(saved['replicas']), 32))
    except (ValueError, KeyError, TypeError, AttributeError):
        raise Refused('failed', 'the release record of %s could not be read' % name)
    names = ['two-%s-%s-%s%s' % (server.name, name, color, '-%d' % (i + 1) if i else '') for i in range(count)]
    placed = [node for node in (app.get('placement') or {}) if node != 'master']
    note = 'Replicas on %s are not included: a read key reaches the master only.' % ', '.join(sorted(placed)) if placed else None
    return names, note


def op_logs(server, request):
    found, images = containers(), Images()
    by_name = {c['name']: c for c in found}
    if 'app' in request:
        names, note = app_containers(server, request['app'])
    else:
        names, note = [request['pod']], None
    picked = [by_name[n] for n in names if n in by_name and ours(server, images, by_name[n])]
    if 'app' not in request and not picked:
        raise Refused('not_found', 'no container %s of this server' % request['pod'])
    options = ['--tail', str(request['tail'])]
    if 'since' in request:
        number, unit = SINCE.fullmatch(request['since']).groups()
        options += ['--since', '%ds' % (int(number) * {'s': 1, 'm': 60, 'h': 3600, 'd': 86400}[unit])]
    redact = server.redactor(found)
    texts, cut = [], False
    for container in picked:
        output, code, trimmed = run(['docker', 'logs', *options, '--', container['id']], 30,
                                    limit=LOG_BYTES // len(picked), errors=True, newest=True)
        if code:
            raise Refused('failed', 'Docker could not read the logs of %s' % container['name'])
        texts.append(plain_text(output))
        cut = cut or trimmed
    text = redact(''.join(texts))
    if len(text.encode()) > LOG_TEXT_BYTES:
        # Cut after redaction, so the cut cannot leave half a value.
        tail = text.encode()[-LOG_TEXT_BYTES:]
        tail = tail[tail.find(b'\n') + 1:] if b'\n' in tail else b''
        text, cut = tail.decode('utf-8', 'replace'), True
    data = {'output': text, 'containers': [c['name'] for c in picked]}
    if cut:
        data['truncated'] = True
    if note:
        data['note'] = note
    return data


def op_doctor(server, request):
    """The server's own doctor probe. One at a time, and a fresh report is reused."""
    folder = os.path.join(ROOT, 'access')
    lock = os.open(os.path.join(folder, 'doctor.lock'), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise Refused('busy', 'a doctor check is already running')
    cache = os.path.join(folder, 'doctor.json')
    try:
        saved = json.loads(record('access', 'doctor.json') or 'null')
        if saved and 0 <= time.time() - saved['at'] < DOCTOR_CACHE_SECONDS and saved['digest'] == installed_digest():
            return saved['report']
    except (ValueError, KeyError, TypeError, Refused):
        pass
    output, code, _ = run([sys.executable or '/usr/bin/python3', '-I', '-B', os.path.join(folder, 'doctor.py')], DOCTOR_SECONDS)
    if code:
        raise Refused('failed', 'the doctor probe failed on the VM')
    try:
        report = json.loads(output.decode('utf-8', 'replace').strip().split('\n')[-1])
        redact = server.redactor(containers())
        for item in report['findings']:
            for key in ('subject', 'summary'):
                item[key] = redact(item[key])
        for item in report['unchecked']:
            item['reason'] = redact(item['reason'])
    except (ValueError, KeyError, TypeError, IndexError):
        raise Refused('failed', 'the doctor probe returned no readable report')
    temporary = cache + '.new'
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as handle:
        json.dump({'at': time.time(), 'digest': installed_digest(), 'report': report}, handle)
    os.replace(temporary, cache)
    return report


OPS = {'state': op_state, 'pods': op_pods, 'logs': op_logs, 'doctor': op_doctor}


# ---------------------------------------------------------------- request and answer

def unique(pairs):
    found = dict(pairs)
    if len(found) != len(pairs):
        raise ValueError('duplicate field')
    return found


def refuse_constant(_):
    raise ValueError('not a number')


def parse_request(raw):
    """Exactly the fields of one operation, each of exactly its type."""
    def wrong(what):
        raise Refused('usage', what)

    if len(raw) > REQUEST_BYTES:
        wrong('the request is larger than %d bytes' % REQUEST_BYTES)
    try:
        request = json.loads(raw.decode('utf-8'), object_pairs_hook=unique, parse_constant=refuse_constant)
    except (ValueError, UnicodeError, RecursionError):
        wrong('the request is not one line of JSON')
    if not isinstance(request, dict) or type(request.get('v')) is not int or request['v'] != 1:
        wrong('the request is not version 1')
    op = request.get('op')
    if not isinstance(op, str) or op not in OPS:
        wrong('unknown operation')
    fields = {'state': (), 'doctor': (), 'pods': ('name',), 'logs': ('app', 'pod', 'tail', 'since')}[op]
    if set(request) - {'v', 'op', *fields}:
        wrong('unknown field')

    def text(key, pattern):
        if not isinstance(request[key], str) or not pattern.fullmatch(request[key]):
            wrong('%s is not valid' % key)

    if op == 'pods' and 'name' in request:
        text('name', CONTAINER_NAME)
    if op == 'logs':
        if ('app' in request) == ('pod' in request):
            wrong('logs takes app or pod')
        text('app', APP_NAME) if 'app' in request else text('pod', CONTAINER_NAME)
        if type(request.get('tail')) is not int or not 1 <= request['tail'] <= MAX_TAIL:
            wrong('tail is a whole number from 1 to %d' % MAX_TAIL)
        if 'since' in request:
            text('since', SINCE)
    return request


def read_request(fd=0):
    """One line, at most REQUEST_BYTES, within REQUEST_SECONDS; the rest is never read."""
    data, deadline = b'', time.monotonic() + REQUEST_SECONDS
    while b'\n' not in data and len(data) <= REQUEST_BYTES:
        wait = deadline - time.monotonic()
        if wait <= 0 or not select.select([fd], [], [], wait)[0]:
            raise Refused('usage', 'no request arrived in time')
        chunk = os.read(fd, REQUEST_BYTES + 1 - len(data))
        if not chunk:
            break
        data += chunk
    return data.split(b'\n', 1)[0]


def installed_digest():
    try:
        return (record('access', 'digest', limit=128) or '').strip()
    except Refused:
        return ''


def registered(name):
    """The key still exists: a removed one gets nothing, whatever session it holds."""
    try:
        os.close(open_trusted(os.path.join(ROOT, 'access', 'keys', name + '.pub'), False))
    except (OSError, Refused):
        raise Refused('refused', 'this key has no read access any more')


def take_slot():
    folder = os.path.join(ROOT, 'access', 'slots')
    for index in range(SLOTS):
        fd = os.open(os.path.join(folder, str(index)), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
        except BlockingIOError:
            os.close(fd)
    raise Refused('busy', 'the server answers %d reads at a time; try again' % SLOTS)


def send(op, body):
    text = json.dumps(body, ensure_ascii=False, separators=(',', ':')).encode('utf-8', 'replace')
    if len(text) > RESPONSE_BYTES:
        text = json.dumps({'ok': False, 'error': {'code': 'failed', 'message': 'the answer is larger than 2 MB; ask for less'}}).encode()
    line = ('%s %s ' % (PROTOCOL, op)).encode() + text + b'\n'
    try:
        while line:
            line = line[os.write(1, line):]
    except OSError:
        pass


def expire(*_):
    # Also ends a write that a reader stopped taking.
    kill_children()
    os._exit(75)


def main(argv):
    signal.signal(signal.SIGALRM, expire)
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)
    signal.alarm(REQUEST_SECONDS + 10)
    os.chdir('/')
    os.umask(0o077)
    op = '-'
    try:
        if len(argv) != 2 or not KEY_NAME.fullmatch(argv[1]):
            raise Refused('refused', 'this key has no read access')
        registered(argv[1])
        # Before stdin: a session that sends nothing must not pile up processes.
        take_slot()
        request = parse_request(read_request())
        op = request['op']
        signal.alarm(SECONDS[op])
        answer = {'ok': True, 'data': OPS[op](Server(), request)}
    except Refused as error:
        answer = {'ok': False, 'error': {'code': error.code, 'message': str(error)}}
    except BaseException as error:
        # The class name only: a message may quote what was being read.
        answer = {'ok': False, 'error': {'code': 'failed', 'message': 'the read failed on the VM (%s)' % type(error).__name__}}
    finally:
        kill_children()
    answer['digest'] = installed_digest()
    send(op, answer)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
