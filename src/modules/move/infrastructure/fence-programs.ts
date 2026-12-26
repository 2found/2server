// The VM side of fence.ts, after the shared prelude. Each step checks what it
// finds first and can be run again after a crash.

const tombstoneWriter = `def write_tombstone(tombstone):
    folder = CONTROL + '/revisions/' + tombstone['revision']
    text = read_file(folder + '/snapshot.json')
    if text is not None and 'moved' not in json.loads(text):
        refuse('A tombstone may not replace a control revision')
    os.makedirs(folder, mode=0o700, exist_ok=True)
    write_file(folder + '/snapshot.json', json.dumps(tombstone))
    write_file(folder + '/server.json', json.dumps(tombstone['config'], indent=2) + '\\n')
RESTARTS = CONTROL + '/move-restart.json'`;

export const fence = `${tombstoneWriter}
name, tombstone, keep = ARG['name'], ARG['tombstone'], set(ARG['keep'])
edge = tombstone['config']['edge'].get('container')
revision, snapshot = current()
if snapshot is None:
    refuse('This VM has no control state to lock')
moved = snapshot.get('moved')
if moved['id'] != tombstone['moved']['id'] if moved else snapshot['config']['name'] != name:
    refuse('This VM serves something else; it was not locked')
if owner() not in (name, name + ':moved'):
    refuse('The edge of this VM belongs to another server; it was not locked')
found = containers()
saved = json.loads(read_file(RESTARTS) or '{}')
for c in found:
    saved.setdefault(container_name(c), c['HostConfig']['RestartPolicy'])
# Written before the first policy is cleared; a repeat only adds what is new.
write_file(RESTARTS, json.dumps(saved))
for c in found:
    if c['HostConfig']['RestartPolicy']['Name'] not in ('', 'no'):
        run('docker', 'update', '--restart=no', c['Id'])
stays = lambda c: container_name(c) in keep or is_edge(c, edge)
running = [c['Id'] for c in found if c['State']['Running'] and not stays(c)]
if running:
    run('docker', 'stop', *running)
left = [container_name(c) for c in containers() if c['State']['Running'] and not stays(c)]
if left:
    refuse('Containers still run after the stop: ' + ', '.join(left))
with mutex():
    write_tombstone(tombstone)
    point(tombstone['revision'])
set_owner(name + ':moved')
done()`;

export const unfence = `${tombstoneWriter}
name, wanted = ARG['name'], ARG['revision']
original = revision_snapshot(wanted)
if 'moved' in original or original['config']['name'] != name:
    refuse('The saved revision is not a configuration of this server')
revision, snapshot = current()
if snapshot is not None and 'moved' not in snapshot and revision != wanted:
    refuse('The server changed since it was locked; it was left as it is')
if owner() not in (None, name, name + ':moved'):
    refuse('The edge of this VM belongs to another server')
present = {container_name(c) for c in containers()}
for container, policy in json.loads(read_file(RESTARTS) or '{}').items():
    if container not in present:
        continue
    value = policy['Name'] or 'no'
    if value == 'on-failure' and policy.get('MaximumRetryCount'):
        value += ':%d' % policy['MaximumRetryCount']
    run('docker', 'update', '--restart=' + value, container)
with mutex():
    point(wanted)
set_owner(name)
# A reboot while locked left the edge stopped, and nothing else starts it. It still
# shows the maintenance page. RESTARTS goes last: a repeat must find it again.
for c in containers():
    if is_edge(c, original['config']['edge'].get('container')) and not c['State']['Running']:
        run('docker', 'start', c['Id'])
if os.path.exists(RESTARTS):
    os.unlink(RESTARTS)
done()`;

export const updateTombstone = `${tombstoneWriter}
tombstone = ARG['tombstone']
with mutex():
    revision, snapshot = current()
    if snapshot is None or snapshot.get('moved', {}).get('id') != tombstone['moved']['id']:
        refuse('This VM is not locked by this move')
    write_tombstone({**tombstone, 'revision': revision})
done()`;

export const closeDoor = `with mutex():
    if is_live():
        done('open')
    token = ARG['token']
    if token:
        gate = CONTROL + '/lock'
        for folder in (gate, gate + '/' + token):
            if read_file(folder + '/token') == token:
                shutil.rmtree(folder)
                break
        if os.path.isdir(gate) and os.listdir(gate) == ['scoped']:
            shutil.rmtree(gate)
done('closed')`;

export const withdrawControl = `with mutex():
    revision, snapshot = current()
    if snapshot is not None:
        if 'moved' in snapshot:
            refuse('This VM has moved on; its lock stays')
        os.unlink(CONTROL + '/current')
done()`;

export const removeContainers = `if is_live():
    refuse('This VM serves as a master; its containers stay')
ids = [c['Id'] for c in containers() if not is_edge(c, ARG['edge'])]
if ids:
    run('docker', 'rm', '-f', *ids)
done()`;

export const resetFinished = `name = ARG['name']
with mutex():
    journal = json.loads(read_file(CONTROL + '/move.json') or 'null')
    revision, snapshot = current()
    if not journal or not journal.get('closedAt') or journal.get('server') != name:
        refuse('This VM holds no finished move of this server')
    if snapshot is not None and ('moved' not in snapshot or snapshot['config']['name'] != name):
        refuse('This VM is not a finished old VM of this server')
    if owner() not in (None, name, name + ':moved'):
        refuse('The edge of this VM belongs to another server')
    if snapshot is not None:
        os.unlink(CONTROL + '/current')
        shutil.rmtree(CONTROL + '/revisions/' + revision)
    if owner() is not None:
        set_owner(name)
done()`;

// What this VM holds of the server that no copied tree covers: kept data of
// removed Apps and templates, volumes nothing mounts, unnamed volumes. Shared by
// the listing and the wipe, so nothing is deleted that was not listed.
// `accepted` survives a crash: a repeat after half a wipe asks nothing again.
const uncopiedItems = String.raw`
DISCARD = CONTROL + '/move-discard.json'
accepted = set(json.loads(read_file(DISCARD) or '[]'))
known = set(json.loads(read_file(CONTROL + '/move-restart.json') or '{}'))
hashed = re.compile('[0-9a-f]{64}')
def staying(c, edge, keep):
    return container_name(c) in keep or not (container_name(c) in known or is_edge(c, edge))

# By label, compose project or, before there were labels, by name.
def ours(name, resource):
    labels = resource.get('Labels') or resource.get('Config', {}).get('Labels') or {}
    return labels.get('io.2server.owner') == name or (labels.get('com.docker.compose.project') or resource.get('Name', '').lstrip('/')).startswith(('two-server-', 'two-' + name + '-'))

# Bytes of the files below a path, None when there are none. Mounts are other disks.
def weigh(path, mounted):
    if os.path.islink(path) or not os.path.isdir(path):
        return os.lstat(path).st_size
    total, seen = 0, False
    for folder, folders, files in os.walk(path):
        folders[:] = [f for f in folders if os.path.join(folder, f) not in mounted]
        for f in files:
            if os.path.join(folder, f) not in mounted:
                seen = True
                with contextlib.suppress(FileNotFoundError):
                    total += os.lstat(os.path.join(folder, f)).st_size
    return total if seen else None

def uncopied(name, trees, keep, edge):
    # The units are deleted last: without them the wipe is over.
    if not os.path.lexists(CONTROL + '/move-units.json'):
        return []
    mounted, items = mounts(), []
    paths = [t['name'] for t in trees if t['kind'] == 'path']
    # access: public keys and the read program, which a move installs on the new VM.
    system = [ROOT + '/' + d for d in ('control', 'runtime', 'security', 'access', 'node.json', 'edge.override.json')]
    grouped = [ROOT + '/data', ROOT + '/extensions']
    def scan(folder):
        for entry in sorted(os.listdir(folder)):
            path = folder + '/' + entry
            if path in system or entry == 'lost+found' or any(path == p or path.startswith(p + '/') for p in paths):
                continue
            if os.path.isdir(path) and not os.path.islink(path) and (path in grouped or any(p.startswith(path + '/') for p in paths)):
                scan(path)
                continue
            size = weigh(path, mounted)
            if size is not None:
                items.append({'item': 'path:' + path, 'bytes': size, 'what': ''})
    journal = json.loads(read_file(CONTROL + '/move.json') or '{}')
    original = journal.get('originalRevision')
    config = read_file(CONTROL + '/revisions/' + original + '/snapshot.json') if original else None
    # A wipe that got past its check has deleted that revision; containers were settled then.
    wiping = bool(original) and config is None
    moved = json.loads(config)['config'] if config else {}
    disks = [d['mountPath'] for d in moved.get('disks', [])]
    # The listing is asked with the saved connection only, which names no edge container.
    edge = edge or moved.get('edge', {}).get('container')
    # Adopted Apps and the rest of an existing Caddy project carry no label of ours.
    adopted = {n for a in moved.get('apps', []) for n in (a.get('compose') or {}).get('containers', {}).values()}
    def project(c):
        return (c['Config'].get('Labels') or {}).get('com.docker.compose.project')
    existing = moved.get('edge', {}).get('mode') == 'existing'
    proxy = next((project(c) for c in containers() if is_edge(c, edge)), None) if existing else None
    # The move stopped it; one that was down before was never asked about.
    def carried(c):
        return c['State']['Running'] or (c['State'].get('FinishedAt') or '')[:19] >= (journal.get('frozenAt') or '')[:19]
    for folder in [ROOT] + [d for d in disks if not d.startswith(ROOT + '/')]:
        if os.path.isdir(folder):
            scan(folder)
    listed = {t['name'] for t in trees if t['kind'] == 'volume'}
    used, unnamed = set(), {}
    for c in containers():
        # Stopped before the move, so nothing asked about it.
        if not wiping and not staying(c, edge, keep) and not is_edge(c, edge) and not ours(name, c) \
                and container_name(c) not in adopted and not (proxy and project(c) == proxy and carried(c)):
            items.append({'item': 'container:' + container_name(c), 'bytes': 0, 'what': 'a stopped container 2server does not manage'})
        for m in c['Mounts']:
            if m['Type'] != 'volume':
                continue
            if staying(c, edge, keep):
                used.add(m.get('Name'))
            # Our own Caddy keeps nothing there; an operator's may.
            elif is_edge(c, edge) and not existing:
                listed.add(m.get('Name'))
            elif hashed.fullmatch(m.get('Name') or ''):
                unnamed[m['Name']] = container_name(c) + ' at ' + m['Destination']
    for volume in sorted(volume_names() - listed - used):
        info = json.loads(run('docker', 'volume', 'inspect', volume))[0]
        labels = info.get('Labels') or {}
        if labels.get('com.docker.compose.project') == 'two-server-edge':
            continue
        # A volume with options keeps its data elsewhere until it is mounted.
        size = 0 if info.get('Options') or not os.path.isdir(info['Mountpoint']) else weigh(info['Mountpoint'], mounted)
        if size is None:
            continue
        if volume in unnamed:
            what = 'unnamed volume of ' + unnamed[volume]
        else:
            what = labels.get('io.2server.app') or labels.get('com.docker.compose.project') or 'not a volume of this server'
        items.append({'item': 'volume:' + volume, 'bytes': size, 'what': what})
    return items

# Data of containers left behind by name. The wipe leaves it, the VM's end does not.
def left_behind(keep):
    if not os.path.lexists(CONTROL + '/move-units.json'):
        return []
    mounted, items = mounts(), []
    for c in containers():
        if container_name(c) not in keep:
            continue
        for m in c['Mounts']:
            source = m.get('Source') or ''
            if m['Type'] == 'volume':
                item = 'volume:' + m['Name']
            elif m['Type'] == 'bind' and not re.match('/($|(proc|sys|dev|run|var/run)(/|$))', source):
                item = 'path:' + source
            else:
                continue
            size = weigh(source, mounted) if os.path.lexists(source) else None
            if size is not None:
                items.append({'item': item, 'bytes': size, 'what': 'of container ' + container_name(c)})
    return items
`;
export const listUncopied = `${uncopiedItems}
done({'left': [i for i in uncopied(ARG['name'], ARG['trees'], set(ARG['keep']), ARG['edge']) if i['item'] not in accepted],
      'stays': left_behind(set(ARG['keep']))})`;

// The order matters. The control revisions go first: after that no rollback can
// start half way, and missing units mean "wiped". The container list goes last,
// so a repeat still knows which containers were the move's.
export const wipe = `import glob
${uncopiedItems}
name, keep = ARG['name'], set(ARG['keep'])
revision, snapshot = current()
if snapshot is None or 'moved' not in snapshot or snapshot['config']['name'] != name or owner() != name + ':moved':
    refuse('Only a VM that a move of this server has locked can be wiped')

# The containers that were there at the lock; anything else is not the move's.
if not os.path.lexists(CONTROL + '/move-restart.json') and os.path.lexists(CONTROL + '/move-units.json'):
    refuse('The container list saved at the lock is missing; nothing was wiped')
edge = snapshot['config']['edge'].get('container')
extra = uncopied(name, ARG['copied'], keep, edge)
unnamed_items = [i['item'] for i in extra if i['item'] not in accepted and i['item'] not in ARG['discard']]
if unnamed_items:
    refuse('Not copied and not named: ' + ', '.join(unnamed_items) + '; nothing was wiped', 'E_CONFIRM')
unknown = set(ARG['discard']) - {i['item'] for i in extra} - accepted
# Without the units an earlier run got past this and has deleted the items.
if unknown and os.path.lexists(CONTROL + '/move-units.json'):
    refuse('--discard names what is not in the list: ' + ', '.join(sorted(unknown)) + '; nothing was wiped', 'E_CONFIRM')
accepted |= {i['item'] for i in extra}

# Every directory is checked before the first deletion.
shared = ['apps', 'edge/releases', 'edge/apps', 'runtime', 'backups', 'metrics', 'webhooks', 'extensions']
wanted = [t for t in ARG['trees'] if t['kind'] == 'path'] + [{'kind': 'path', 'name': ROOT + '/' + d} for d in shared]
folders = [path for path, exists in map(resolve, wanted) if exists]
listed = {t['name'] for t in ARG['trees'] if t['kind'] == 'volume'}
for volume in listed:
    resolve({'kind': 'volume', 'name': volume})

def remove(path):
    if os.path.isdir(path) and not os.path.islink(path):
        shutil.rmtree(path)
    elif os.path.lexists(path):
        os.unlink(path)

with mutex():
    if accepted:
        write_file(DISCARD, json.dumps(sorted(accepted)))
    for entry in os.listdir(CONTROL + '/revisions'):
        if entry != revision:
            remove(CONTROL + '/revisions/' + entry)

stays, gone = [], []
for c in containers():
    if container_name(c) in keep:
        run('docker', 'update', '--restart=no', c['Id'])
        if c['State']['Running']:
            run('docker', 'stop', c['Id'])
        stays.append(c)
    elif not staying(c, edge, keep):
        gone.append(c['Id'])
    else:
        warnings.append('Container ' + container_name(c) + ' was not there when the VM was locked; it is left alone')
        stays.append(c)
if gone:
    run('docker', 'rm', '-f', '-v', *gone)

mounted = mounts()
# Never a mount point, nor anything below one: it may hold what is not ours.
def empty(folder):
    with os.scandir(folder) as scan:
        entries = list(scan)
    for entry in entries:
        if entry.path == ROOT + '/edge/owner':
            continue
        if entry.path in mounted:
            if not entry.is_dir() or os.listdir(entry.path):
                warnings.append(entry.path + ' is a mount inside a wiped directory; its files are left there')
        elif entry.is_dir(follow_symlinks=False):
            empty(entry.path)
            if not os.listdir(entry.path):
                os.rmdir(entry.path)
        else:
            os.unlink(entry.path)

in_use = {m.get('Name') for c in stays for m in c['Mounts'] if m['Type'] == 'volume'}
for volume in sorted(volume_names()):
    info = json.loads(run('docker', 'volume', 'inspect', volume))[0]
    if not (volume in listed or ours(name, {'Labels': info.get('Labels')}) or 'volume:' + volume in accepted):
        continue
    if volume in in_use:
        warnings.append('Volume ' + volume + ' stays: a container that stays on this VM uses it')
        continue
    # Docker removes a volume with whatever is mounted inside it.
    if any(m.startswith(info['Mountpoint'] + '/') or m == info['Mountpoint'] for m in mounted):
        empty(info['Mountpoint'])
        warnings.append('Volume ' + volume + ' holds a mount; it was emptied around it and stays')
        continue
    run('docker', 'volume', 'rm', volume)

for folder in folders:
    if os.path.isdir(folder):
        empty(folder)
for path in [i[len('path:'):] for i in sorted(accepted) if i.startswith('path:')]:
    if os.path.isdir(path) and not os.path.islink(path):
        empty(path)
        if path not in mounted and not os.listdir(path):
            os.rmdir(path)
    else:
        remove(path)

conf = read_file('/etc/wireguard/two0.conf')
if conf is None or conf.startswith('# managed by 2server\\n'):
    subprocess.run(['systemctl', 'disable', '-q', '--now', 'wg-quick@two0'], capture_output=True)
    if os.path.isdir('/sys/class/net/two0'):
        run('ip', 'link', 'del', 'two0')
    for path in glob.glob('/etc/wireguard/two0.*'):
        os.unlink(path)
for path in ['/root/.docker/config.json', '/run/2server-move', '/var/tmp/2server-move', '/var/tmp/2server-move-in']:
    remove(path)

with mutex():
    for entry in os.listdir(CONTROL):
        if entry.startswith('next-') or '.tmp-' in entry:
            remove(CONTROL + '/' + entry)
    for entry in ['broken-locks', 'lock', 'move-origin.json', 'move-units.json', 'move-discard.json', 'move-restart.json']:
        remove(CONTROL + '/' + entry)
done()`;
