// The VM side of transfer.ts, after the shared prelude.

// Old VM: one rsync daemon on the link address with one read-only module per
// tree. `lists` holds the names a checksum pass compares.
export const serve = String.raw`import socket, time
run_dir, unit = ARG['runDir'], ARG['unit']
modules, served = [('lists', run_dir + '/lists')], []
for tree in ARG['trees']:
    path, exists = resolve(tree)
    if exists:
        modules.append((tree['module'], path))
        served.append(tree['key'])
if ARG.get('image'):
    os.makedirs(ARG['spool'], mode=0o700)
    run('docker', 'save', '-o', ARG['spool'] + '/image.tar', ARG['image'])
    modules.append(('image', ARG['spool']))
config = ['uid = 0', 'gid = 0', 'use chroot = yes', 'numeric ids = yes', 'munge symlinks = no', 'read only = yes',
    'list = no', 'auth users = move', 'secrets file = ' + run_dir + '/secrets', 'reverse lookup = no',
    'hosts allow = ' + ARG['address'] + '/24', 'address = ' + ARG['address'], 'port = %d' % ARG['port']]
for name, path in modules:
    config += ['[' + name + ']', 'path = ' + path]
write_file(run_dir + '/rsyncd.conf', '\n'.join(config) + '\n')
run('systemd-run', '--unit=' + unit, '--collect', '--quiet', 'rsync', '--daemon', '--no-detach', '--config=' + run_dir + '/rsyncd.conf')
deadline = time.monotonic() + 15
while True:
    if subprocess.run(['systemctl', 'is-active', '-q', unit]).returncode or time.monotonic() > deadline:
        refuse('The copy server did not start on ' + ARG['address'])
    try:
        socket.create_connection((ARG['address'], ARG['port']), 1).close()
        break
    except OSError:
        time.sleep(0.1)
done(served)`;

export const listChanged = String.raw`import fnmatch
if subprocess.run(['systemctl', 'is-active', '-q', ARG['unit']]).returncode:
    refuse('The copy server is not running on the old VM')
started = datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
if ARG['since'] is not None:
    for tree in ARG['trees']:
        path, exists = resolve(tree)
        if not exists:
            refuse(path + ' disappeared during the copy')
        # 2 s margin: file times come from a coarser clock than the one read before.
        found = subprocess.run(['find', '.', '-ignore_readdir_race', '-type', 'f', '-newerct', '@%.3f' % (ARG['since'] - 2), '-printf', '%P\\0'],
            cwd=path, capture_output=True, env={**os.environ, 'LC_ALL': 'C'})
        # A directory removed while Apps run is not a failure; anything else is.
        if found.returncode and any(not line.endswith(b'No such file or directory') for line in found.stderr.splitlines()):
            refuse('Cannot list the changed files of ' + path)
        skip = lambda n: b'/' not in n and any(fnmatch.fnmatch(os.fsdecode(n), p[1:]) for p in tree['exclude'])
        with open(ARG['runDir'] + '/lists/' + tree['module'], 'wb') as f:
            f.write(b''.join(n + b'\0' for n in found.stdout.split(b'\0') if n and not skip(n)))
done({'startedAt': started})`;

const pullFiles = String.raw`url = 'rsync://move@%s:%d/' % (ARG['address'], ARG['port'])
base = ['rsync', '--password-file=' + ARG['runDir'] + '/password', '--contimeout=30', '--timeout=600']
totals = {'bytes': 0, 'checked': 0, 'fixed': 0}
vanished = False
def pull(args, what):
    global vanished
    p = subprocess.run(base + args, capture_output=True, text=True, errors='replace', env={**os.environ, 'LC_ALL': 'C'})
    # 24: a file disappeared while it was read, normal while Apps run.
    if p.returncode == 24:
        vanished = True
    elif p.returncode:
        refuse('Copying %s failed (rsync exit %d)' % (what, p.returncode))
    count = lambda label: int((re.search('^' + label + r': ([\d,]+)', p.stdout, re.M) or [0, '0'])[1].replace(',', ''))
    totals['bytes'] += count('Total transferred file size')
    return count('Number of regular files transferred')`;

// New VM. Every target is checked before the first one changes: --delete empties
// whatever the source no longer has.
export const transfer = `import time
if is_live():
    refuse('The target VM already runs a server; a copy would overwrite it')
${pullFiles}
targets = []
for tree in ARG['trees']:
    path, exists = resolve(tree)
    if tree['kind'] == 'volume' and not exists:
        refuse('Volume ' + tree['name'] + ' is missing on the new VM')
    targets.append((tree, path, exists))
for tree, path, exists in targets:
    if not exists:
        os.makedirs(path, exist_ok=True)
# Nanosecond times: two writes within one second must not look alike.
flags = ['-aHAXS', '--numeric-ids', '--modify-window=-1', '--stats', '--no-human-readable']
began = time.monotonic()
for tree, path, _ in targets:
    pull(flags + ['--delete'] + ['--exclude=' + p for p in tree['exclude']] + [url + tree['module'] + '/', path + '/'], tree['name'])
if ARG['compare']:
    for tree, path, _ in targets:
        listed = ARG['runDir'] + '/' + tree['module'] + '.list'
        pull([url + 'lists/' + tree['module'], listed], 'the list of changed files')
        with open(listed, 'rb') as f:
            count = f.read().count(b'\\0')
        if not count:
            continue
        totals['checked'] += count
        totals['fixed'] += pull(flags + ['--checksum', '--ignore-missing-args', '--from0', '--files-from=' + listed,
            url + tree['module'] + '/', path + '/'], tree['name'])
done({**totals, 'fixed': totals['fixed'] + vanished, 'seconds': time.monotonic() - began})`;

export const pull = String.raw`if subprocess.run(['docker', 'pull', '-q', ARG['ref']], capture_output=True).returncode:
    refuse('The new VM cannot pull ' + ARG['ref'], 'E_IMAGE_PULL')
done()`;

export const load = `spool = ARG['spool']
${pullFiles}
shutil.rmtree(spool, ignore_errors=True)
os.makedirs(spool, mode=0o700)
try:
    pull([url + 'image/image.tar', spool + '/image.tar'], 'the image ' + ARG['ref'])
    run('docker', 'load', '-q', '-i', spool + '/image.tar')
    if subprocess.run(['docker', 'image', 'inspect', ARG['ref']], capture_output=True).returncode:
        refuse('The image ' + ARG['ref'] + ' did not arrive under that name')
finally:
    shutil.rmtree(spool, ignore_errors=True)
done()`;

export const missingImages = `done([r for r in ARG if not have_docker() or subprocess.run(['docker', 'image', 'inspect', r], capture_output=True).returncode])`;

export const readVolumes = `names = volume_names()
result = []
for name in ARG:
    if name not in names:
        refuse('Volume ' + name + ' is missing on the old VM')
    result.append({'name': name, 'labels': inspect_volume(name).get('Labels') or {}})
done(result)`;

export const createVolumes = `names = volume_names()
for volume in ARG:
    if volume['name'] in names and (inspect_volume(volume['name']).get('Labels') or {}) != volume['labels']:
        refuse('Volume ' + volume['name'] + ' on the new VM belongs to something else')
for volume in ARG:
    if volume['name'] not in names:
        labels = [a for key, value in volume['labels'].items() for a in ('--label', key + '=' + value)]
        run('docker', 'volume', 'create', *labels, volume['name'])
done()`;
