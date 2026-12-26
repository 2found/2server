// The VM side of host.ts. Each runs under the host lock, after the shared prelude.

export const readState = String.raw`release = dict(line.strip().split('=', 1) for line in open('/etc/os-release') if '=' in line)
field = lambda key: release.get(key, '').strip('"')
revision, snapshot = current()
found = containers()
edges = [c['State']['Running'] for c in found if is_edge(c, ARG['edge'])]
state = {'root': True, 'os': field('ID') + '-' + field('VERSION_ID'),
    'osName': field('NAME').split(' ')[0] + ' ' + field('VERSION_ID'), 'arch': os.uname().machine, 'control': 'none',
    'containers': sorted(container_name(c) for c in found if not is_edge(c, ARG['edge'])),
    'journal': read_file(CONTROL + '/move.json'), 'origin': read_file(CONTROL + '/move-origin.json')}
if edges:
    state['edge'] = 'running' if any(edges) else 'stopped'
if owner() is not None:
    state['owner'] = owner()
if os.path.lexists(ROOT + '/node.json'):
    state['worker'] = True
if os.path.isdir(ROOT + '/access/keys'):
    keys = sorted(n[:-4] for n in os.listdir(ROOT + '/access/keys') if n.endswith('.pub'))
    if keys:
        state['readKeys'] = keys
if revision:
    moved = snapshot.get('moved')
    since = datetime.fromtimestamp(os.lstat(CONTROL + '/current').st_mtime, timezone.utc)
    state.update(control='tombstone' if moved else 'live', revision=revision,
        currentSince=since.isoformat(timespec='milliseconds').replace('+00:00', 'Z'))
    if moved:
        state['movedId'] = moved['id']
done(state)`;

export const writeJournal = String.raw`with mutex():
    raw = read_file(CONTROL + '/move.json')
    old = None
    if raw is not None:
        try:
            old = json.loads(raw)
            old['id']
        except (ValueError, KeyError, TypeError):
            refuse('The move journal on the VM is unreadable')
    if ARG['create']:
        if old and not old.get('closedAt') and old['id'] != ARG['id']:
            refuse('Another move of this server is not finished', 'E_MOVE_INCOMPLETE')
    elif not old or old['id'] != ARG['id']:
        refuse('The move journal on the VM changed', 'E_MOVE_INCOMPLETE')
    write_file(CONTROL + '/move.json', ARG['text'])
done()`;

export const writeControlFile = String.raw`with mutex():
    write_file(CONTROL + '/' + ARG['file'], ARG['text'])
done()`;

export const removeControlFile = `with mutex():
    with contextlib.suppress(FileNotFoundError):
        os.unlink(CONTROL + '/' + ARG['file'])
done()`;

export const readUnits = String.raw`raw = read_file(CONTROL + '/move-units.json')
if raw is None:
    revision = json.loads(read_file(CONTROL + '/move.json') or '{}').get('originalRevision')
    # A wipe removes the moved revision first and these units last.
    if revision and not os.path.lexists(CONTROL + '/revisions/' + revision):
        done('[]')
    refuse('This VM has no saved move units')
done(raw)`;

export const measure = String.raw`result = []
for tree in ARG['trees']:
    path, exists = resolve(tree)
    size = 0
    if exists and ARG['sizes']:
        # du still prints a total when a file vanishes under it.
        out = subprocess.run(['du', '-s', '-B1', '--', path], capture_output=True, text=True).stdout
        if not out:
            refuse('Cannot measure ' + path)
        size = int(out.split()[0])
    base = path
    while not os.path.exists(base):
        base = os.path.dirname(base)
    top = base
    while not os.path.ismount(top):
        top = os.path.dirname(top)
    space = os.statvfs(base)
    result.append({'key': tree['key'], 'exists': exists, 'bytes': size, 'filesystem': top, 'freeBytes': space.f_bavail * space.f_frsize})
done(result)`;

const logins = `LOGINS = '/root/.docker/config.json'
try:
    config = json.loads(read_file(LOGINS) or '{}')
except ValueError:
    refuse(LOGINS + ' is not valid JSON')`;

export const readLogins = `${logins}
done({'auths': {h: e for h, e in (config.get('auths') or {}).items() if e.get('auth') or e.get('identitytoken')},
    'credHelpers': config.get('credHelpers') or {}})`;

export const mergeLogins = `${logins}
mine = set(config.get('auths') or {}) | set(config.get('credHelpers') or {})
added = set()
for kind in ('auths', 'credHelpers'):
    for registry, entry in ARG[kind].items():
        if registry not in mine:
            config.setdefault(kind, {})[registry] = entry
            added.add(registry)
if added:
    os.makedirs('/root/.docker', mode=0o700, exist_ok=True)
    write_file(LOGINS, json.dumps(config, indent=2))
done(sorted(added))`;

export const changed = String.raw`result = []
for unit in ARG['units']:
    seen, total = set(), 0
    for tree in unit['trees']:
        path, exists = resolve(tree)
        if not exists:
            continue
        for folder, _, names in os.walk(path):
            for name in names:
                try:
                    s = os.lstat(os.path.join(folder, name))
                except FileNotFoundError:
                    continue
                if stat.S_ISREG(s.st_mode) and s.st_ctime > ARG['since'] and (s.st_dev, s.st_ino) not in seen:
                    seen.add((s.st_dev, s.st_ino))
                    total += s.st_size
    result.append({'unit': unit['unit'], 'files': len(seen), 'bytes': total})
done(result)`;
