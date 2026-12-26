# Read-only access on the VM: the user, its keys, the sudo rule and the program.
# Run as root by `2srv server access`, with ARG set by the caller. It prints one
# JSON object. Python 3.10+, standard library only.
import base64
import contextlib
import fcntl
import fnmatch
import grp
import hashlib
import json
import os
import pwd
import re
import shutil
import signal
import subprocess
import sys
import time
from datetime import datetime, timezone

USER = 'two-read'
ACCESS = '/opt/2server/access'
KEYS = ACCESS + '/keys'
HOME = '/var/lib/2server-read'
SUDOERS = '/etc/sudoers.d/2server-access'
LIMITS = '/etc/security/limits.d/2server-access.conf'
COMMAND = '/usr/bin/python3 -I ' + ACCESS + '/read.py '
NAME = re.compile(r'[a-z][a-z0-9-]{0,31}')
KEY = re.compile(r'(ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) [A-Za-z0-9+/]{16,8192}={0,2}')


class Failed(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def run(argv, ok=True):
    done = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
    if ok and done.returncode:
        raise Failed('failed', '%s failed: %s' % (argv[0], done.stderr.strip()[-300:]))
    return done


def account():
    try:
        return pwd.getpwnam(USER)
    except KeyError:
        return None


def write(path, text, mode):
    temporary = os.path.join(os.path.dirname(path), '.' + os.path.basename(path).replace('.', '-') + '-new')
    with contextlib.suppress(FileNotFoundError):
        os.unlink(temporary)
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as handle:
        handle.write(text)
        os.fchmod(handle.fileno(), mode)
    os.replace(temporary, path)


def directory(path, mode):
    with contextlib.suppress(FileExistsError):
        os.mkdir(path, mode)
    info = os.lstat(path)
    if not os.path.isdir(path) or os.path.islink(path) or info.st_uid != 0:
        raise Failed('failed', '%s is not a directory of root; inspect the VM' % path)
    os.chmod(path, mode)


def foreign(found):
    return found is not None and (found.pw_uid == 0 or found.pw_dir != HOME)


def own_account():
    found = account()
    if foreign(found):
        raise Failed('refused', 'a user %s that 2server did not create exists on the VM' % USER)
    return found


def ensure_user():
    if own_account() is None:
        run(['useradd', '--system', '--user-group', '--no-create-home', '--home-dir', HOME, '--shell', '/bin/sh', USER])
    # No password can match; unlike a locked account, sshd still takes a key.
    run(['usermod', '-p', '*', '-s', '/bin/sh', USER])
    if len(os.getgrouplist(USER, account().pw_gid)) != 1:
        raise Failed('refused', '%s is in extra groups; remove it from them (gpasswd -d) and try again' % USER)


def keys():
    found = {}
    with contextlib.suppress(FileNotFoundError):
        for file in sorted(os.listdir(KEYS)):
            if file.endswith('.pub') and NAME.fullmatch(file[:-4]):
                with open(os.path.join(KEYS, file)) as handle:
                    line = handle.read().strip()
                if KEY.fullmatch(line):
                    found[file[:-4]] = line
    return found


def admitted():
    """sshd must let this user in with a key, and run nothing but our command."""
    os.makedirs('/run/sshd', mode=0o755, exist_ok=True)
    done = run(['/usr/sbin/sshd', '-T', '-C', 'user=%s,host=client.invalid,addr=203.0.113.1' % USER], ok=False)
    if done.returncode:
        raise Failed('failed', 'the SSH configuration could not be read (sshd -T)')
    config = {}
    for line in done.stdout.splitlines():
        key, _, value = line.partition(' ')
        config.setdefault(key, []).append(value)
    one = lambda key, default='': (config.get(key) or [default])[0]
    words = lambda key: [w for value in config.get(key, []) for w in value.split()]
    # Before the user exists, its only group will be its own.
    groups = [grp.getgrgid(g).gr_name for g in os.getgrouplist(USER, account().pw_gid)] if account() else [USER]
    matches = lambda patterns, names: any(fnmatch.fnmatchcase(n, p.split('@')[0]) for p in patterns for n in names)

    def refuse(reason):
        raise Failed('refused', 'sshd would not let %s in: %s. Change the SSH configuration, then run this again' % (USER, reason))

    if one('forcecommand', 'none') != 'none':
        refuse('ForceCommand replaces the command of the key')
    if one('pubkeyauthentication', 'yes') != 'yes':
        refuse('PubkeyAuthentication is off')
    methods = words('authenticationmethods')
    if methods and 'any' not in methods and 'publickey' not in methods:
        refuse('AuthenticationMethods asks for more than a key')
    if not {'.ssh/authorized_keys', '%h/.ssh/authorized_keys'} & set(words('authorizedkeysfile')):
        refuse('AuthorizedKeysFile does not read ~/.ssh/authorized_keys')
    if one('chrootdirectory', 'none') != 'none':
        refuse('ChrootDirectory applies to it')
    allow_users, allow_groups = words('allowusers'), words('allowgroups')
    if allow_users and not matches(allow_users, [USER]):
        refuse('AllowUsers does not list it (add "AllowUsers %s")' % USER)
    if allow_groups and not matches(allow_groups, groups):
        refuse('AllowGroups does not list its group (add "AllowGroups %s")' % USER)
    if matches(words('denyusers'), [USER]) or matches(words('denygroups'), groups):
        refuse('DenyUsers or DenyGroups matches it')


def fingerprint(line):
    digest = hashlib.sha256(base64.b64decode(line.split()[1])).digest()
    return 'SHA256:' + base64.b64encode(digest).decode().rstrip('=')


def full_login(line):
    """A key that already opens a shell must not be handed to an agent."""
    blob = line.split()[1]
    for user in pwd.getpwall():
        if user.pw_name == USER:
            continue
        for name in ('authorized_keys', 'authorized_keys2'):
            path = os.path.join(user.pw_dir, '.ssh', name)
            # Only a regular file: a user's pipe or device would stall root here.
            if os.path.isfile(path):
                with contextlib.suppress(OSError):
                    with open(path, errors='replace') as handle:
                        if blob in handle.read(1 << 20):
                            return user.pw_name
    return None


def install_program():
    write(ACCESS + '/read.py', ARG['program'], 0o600)
    write(ACCESS + '/doctor.py', ARG['doctor'], 0o600)
    write(ACCESS + '/digest', ARG['digest'] + '\n', 0o600)
    with contextlib.suppress(FileNotFoundError):
        os.unlink(ACCESS + '/doctor.json')


def render():
    """authorized_keys and sudoers are always rebuilt from the registry."""
    found = keys()
    lines = ''.join('restrict,command="/usr/bin/sudo -n %s%s" %s 2srv-access:%s\n' % (COMMAND, name, key, name)
                    for name, key in found.items())
    write(HOME + '/.ssh/authorized_keys', lines, 0o644)
    if not found:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(SUDOERS)
        return
    # One exact command line per key, no wildcard; nothing of the caller's
    # environment reaches the program.
    rules = ['# Written by 2srv server access. Do not edit.',
             'Defaults:%s env_reset, !env_keep, !env_check, !setenv, !requiretty, secure_path="/usr/sbin:/usr/bin:/sbin:/bin"' % USER]
    rules += ['%s ALL=(root) NOPASSWD: NOSETENV: %s%s' % (USER, COMMAND, name) for name in found]
    # A dot in the name: sudo ignores the file until it is renamed.
    temporary = os.path.join(os.path.dirname(SUDOERS), '.2server-access.new')
    with contextlib.suppress(FileNotFoundError):
        os.unlink(temporary)
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o440)
    with os.fdopen(fd, 'w') as handle:
        handle.write('\n'.join(rules) + '\n')
    if run(['visudo', '-c', '-q', '-f', temporary], ok=False).returncode:
        os.unlink(temporary)
        raise Failed('failed', 'visudo rejects the new sudo rule; nothing was installed')
    os.replace(temporary, SUDOERS)
    # Bounds the sessions a key holder can keep open.
    if os.path.isdir(os.path.dirname(LIMITS)):
        write(LIMITS, '# Written by 2srv server access.\n%s hard nproc 64\n' % USER, 0o644)


def sudo_allows(name):
    return run(['sudo', '-n', '-l', '-U', USER, *(COMMAND + name).split()], ok=False).returncode == 0


def end_sessions():
    """Open connections authenticated with a removed key end too."""
    uid = account().pw_uid if account() else None
    for _ in range(3):
        for entry in os.listdir('/proc'):
            if not entry.isdigit() or uid is None:
                continue
            with contextlib.suppress(OSError, ValueError, IndexError):
                with open('/proc/%s/status' % entry) as handle:
                    real = next(int(l.split()[1]) for l in handle if l.startswith('Uid:'))
                if real == uid:
                    os.kill(int(entry), signal.SIGKILL)
        time.sleep(0.1)


def listing():
    rows = []
    for name, key in keys().items():
        added = datetime.fromtimestamp(os.stat(os.path.join(KEYS, name + '.pub')).st_mtime, timezone.utc)
        rows.append({'name': name, 'type': key.split()[0], 'fingerprint': fingerprint(key),
                     'addedAt': added.isoformat(timespec='seconds').replace('+00:00', 'Z')})
    installed = None
    with contextlib.suppress(OSError):
        with open(ACCESS + '/digest') as handle:
            installed = handle.read().strip()
    return {'keys': rows, 'digest': installed, 'hostKey': host_key()}


def host_key():
    for file in ('/etc/ssh/ssh_host_ed25519_key.pub', '/etc/ssh/ssh_host_ecdsa_key.pub', '/etc/ssh/ssh_host_rsa_key.pub'):
        with contextlib.suppress(OSError):
            with open(file) as handle:
                return ' '.join(handle.read().split()[:2])
    return None


def directories():
    for path, mode in ((ACCESS, 0o700), (KEYS, 0o700), (ACCESS + '/slots', 0o700)):
        directory(path, mode)


def home_directories():
    for path in (HOME, HOME + '/.ssh'):
        directory(path, 0o755)


# The next three are a server move's: the keys follow the server to its new VM.
def export():
    return {'keys': [{'name': name, 'key': key, 'addedAt': os.stat(os.path.join(KEYS, name + '.pub')).st_mtime}
                     for name, key in keys().items()]}


def accepted():
    wanted, refused = {}, []
    for entry in ARG['keys']:
        if not NAME.fullmatch(entry['name']) or not KEY.fullmatch(entry['key']):
            raise Failed('usage', 'not a key name and public key')
        owner = full_login(entry['key'])
        if owner:
            refused.append({'name': entry['name'], 'reason': 'its public key already logs in as %s with a shell' % owner})
        else:
            wanted[entry['name']] = entry
    return wanted, refused


def check():
    """What `sync` would refuse here, asked before anything stops."""
    own_account()
    admitted()
    return {'refused': accepted()[1]}


def forget(names):
    for name in names:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(os.path.join(KEYS, name + '.pub'))
    render()


def sync():
    """Exactly these keys: one revoked since this VM last served must not return."""
    wanted, refused = accepted()
    directories()
    ensure_user()
    home_directories()
    admitted()
    install_program()
    for name, entry in wanted.items():
        file = os.path.join(KEYS, name + '.pub')
        write(file, entry['key'] + '\n', 0o600)
        os.utime(file, (entry['addedAt'], entry['addedAt']))
    forget([name for name in keys() if name not in wanted])
    if not all(sudo_allows(name) for name in wanted):
        forget(wanted)
        raise Failed('refused', 'sudo does not apply /etc/sudoers.d; add "@includedir /etc/sudoers.d" to /etc/sudoers')
    return {'refused': refused}


def clear():
    """Takes away everything `add` creates. The rule and the login go first."""
    for path in (SUDOERS, HOME + '/.ssh/authorized_keys', LIMITS):
        with contextlib.suppress(FileNotFoundError):
            os.unlink(path)
    if account() and not foreign(account()):
        end_sessions()
        run(['userdel', USER], ok=False)
    for path in (HOME, ACCESS):
        if os.path.isdir(path) and not os.path.islink(path):
            shutil.rmtree(path)
    return {}


def change():
    action, name = ARG['action'], ARG.get('name')
    if action == 'sync':
        return sync()
    if action == 'clear':
        return clear()
    if action == 'forget':
        forget(ARG['names'])
        end_sessions()
        return {}
    if action == 'remove':
        if name not in keys():
            raise Failed('not_found', 'no read key %s on this server' % name)
        os.unlink(os.path.join(KEYS, name + '.pub'))
        render()
        end_sessions()
    directories()
    if action == 'remove':
        install_program()
        return {}
    ensure_user()
    home_directories()
    admitted()
    if action == 'refresh':
        install_program()
        render()
        return {}
    key = ARG['key']
    if not NAME.fullmatch(name) or not KEY.fullmatch(key):
        raise Failed('usage', 'not a key name and public key')
    current = keys()
    if name in current:
        raise Failed('usage', 'a read key %s exists; remove it first' % name)
    for other, line in current.items():
        if line.split()[1] == key.split()[1]:
            raise Failed('usage', 'this public key is already the read key %s' % other)
    owner = full_login(key)
    if owner:
        raise Failed('refused', 'this public key already logs in as %s with a shell; make a new key for read access' % owner)
    install_program()
    file = os.path.join(KEYS, name + '.pub')
    write(file, key + '\n', 0o600)
    try:
        render()
        if not sudo_allows(name):
            raise Failed('refused', 'sudo does not apply /etc/sudoers.d; add "@includedir /etc/sudoers.d" to /etc/sudoers')
    except BaseException:
        os.unlink(file)
        render()
        raise
    return {'hostKey': host_key()}


def main():
    try:
        reads = {'list': listing, 'export': export, 'check': check}
        if ARG['action'] in reads:
            result = reads[ARG['action']]()
        else:
            with open('/var/lock/2server-access.lock', 'w') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                result = change()
        print(json.dumps({'ok': True, **result}))
    except Failed as error:
        print(json.dumps({'ok': False, 'code': error.code, 'message': str(error)}))


if __name__ == '__main__':
    main()
