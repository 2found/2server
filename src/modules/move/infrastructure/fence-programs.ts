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

// The order matters. The control revisions go first: after that no rollback can
// start half way, and missing units mean "wiped". The container list goes last,
// so a repeat still knows which containers were the move's.
export const wipe = `import glob
name, keep = ARG['name'], set(ARG['keep'])
revision, snapshot = current()
if snapshot is None or 'moved' not in snapshot or snapshot['config']['name'] != name or owner() != name + ':moved':
    refuse('Only a VM that a move of this server has locked can be wiped')

# The containers that were there at the lock; anything else is not the move's.
saved = read_file(CONTROL + '/move-restart.json')
if saved is None and os.path.lexists(CONTROL + '/move-units.json'):
    refuse('The container list saved at the lock is missing; nothing was wiped')
known = set(json.loads(saved or '{}'))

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
    for entry in os.listdir(CONTROL + '/revisions'):
        if entry != revision:
            remove(CONTROL + '/revisions/' + entry)

edge = snapshot['config']['edge'].get('container')
stays, gone = [], []
for c in containers():
    if container_name(c) in keep:
        run('docker', 'update', '--restart=no', c['Id'])
        if c['State']['Running']:
            run('docker', 'stop', c['Id'])
        stays.append(c)
    elif container_name(c) in known or is_edge(c, edge):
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
ours = ('two-server-', 'two-' + name + '-')
for volume in sorted(volume_names()):
    info = json.loads(run('docker', 'volume', 'inspect', volume))[0]
    labels = info.get('Labels') or {}
    if not (volume in listed or labels.get('io.2server.owner') == name or (labels.get('com.docker.compose.project') or '').startswith(ours)):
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
    for entry in ['broken-locks', 'lock', 'move-origin.json', 'move-units.json', 'move-restart.json']:
        remove(CONTROL + '/' + entry)
done()`;
