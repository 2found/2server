#!/usr/bin/env python3
"""Keeps the networks of isolated Apps (`isolated: true`) as their records say.

Run by the rollout of such an App, after the edge or a service is recreated, by
the container-start hook of the metadata firewall and by its timer. It creates
an App's network, attaches the edge and the bound services, detaches what no
running generation needs, removes a network nothing uses, and keeps these
networks away from ports that other containers publish. It reads no secret.

Usage: app-networks.py [--app NAME | --initialize]
With --app only that App's problems make it exit 1.
"""
import fcntl
import hashlib
import ipaddress
import json
import os
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path('/opt/2server')
LOCK = pathlib.Path('/run/lock/2server-networks.lock')
APP_LOCKS = pathlib.Path('/var/lock')
CHAIN = 'TWO-ISOLATE'
# Every App bridge starts with this, so one rule can name all of them.
BRIDGES = 'twi'
NAME = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9_.-]*')

def run(args, input=None, check=True):
    done = subprocess.run(args, capture_output=True, text=True, timeout=60, input=input)
    if check and done.returncode:
        raise Failed(done.stderr.strip().split('\n')[-1][:200])
    return done

def docker(*args):
    return run(['docker', *args]).stdout

class Failed(Exception):
    pass

def text(path):
    try:
        return path.read_text().strip()
    except OSError:
        return ''

def read_json(path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None

def bridge(network):
    return BRIDGES + hashlib.sha256(network.encode()).hexdigest()[:12]

def pending_colour(root, running_on):
    """The colour of the rollout under way. A killed one leaves its mark: it is
    removed once no rollout holds the App lock and nothing it started still runs.
    `running_on(colour)` says whether such a container runs."""
    colour = text(root / 'pending')
    if colour not in ('blue', 'green'):
        return None
    with open(APP_LOCKS / ('2server-app-%s.lock' % root.name), 'a') as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            return colour
        if running_on(colour):
            return colour
        (root / 'pending').unlink()  # under the lock, so no rollout is writing it
    return None

def checked(record):
    names = [record['server'], record['network'], *record['services'], *([record['edge']] if record['edge'] else [])]
    if not all(isinstance(n, str) and NAME.fullmatch(n) for n in names):
        raise ValueError('name')
    for item in record['allow']:
        ipaddress.IPv4Address(item['host'])
        if not 0 < int(item['port']) < 65536:
            raise ValueError('port')
    return record

def desired(containers, problems, broken):
    """{network: what it should hold}, from the records of what serves or is parked.

    `containers` maps (server, app, colour) to the (networks, is running, name) of each.
    A stale record holds nothing: a colour counts while a rollout of it is under
    way, or while its saved App is isolated and it has containers on its network.
    Services stay attached only for the serving colour and containers that run.
    An App with a file that cannot be read goes into `broken`: nothing of it is
    taken away, because what serves may need it.
    """
    result = {}
    for root in sorted((ROOT / 'apps').glob('*/')):
        app = root.name
        records = {}
        for colour in ('blue', 'green'):
            path = root / (colour + '.net.json')
            if not path.exists():
                continue
            try:
                records[colour] = checked(json.loads(path.read_text()))
            except (OSError, ValueError, KeyError, TypeError):
                problems.append((app, 'unreadable network record %s' % path))
                broken.add(app)
        # Containers of another release of the same colour are not on this network.
        states = {colour: [running for networks, running, _ in containers.get((record['server'], app, colour), [])
                           if record['network'] in networks] for colour, record in records.items()}
        pending, current = pending_colour(root, lambda colour: any(states.get(colour, []))), text(root / 'current')
        for colour, record in records.items():
            if colour == pending:
                live = True
            else:
                saved = read_json(root / (colour + '.json'))
                if saved is None and (root / (colour + '.json')).exists():
                    problems.append((app, 'unreadable saved App %s' % (root / (colour + '.json'))))
                    broken.add(app)
                if not isinstance(saved, dict) or saved.get('isolated') is not True or not states[colour]:
                    continue
                live = colour == current or any(states[colour])
            entry = result.setdefault(record['network'], {'app': app, 'server': record['server'], 'bridge': bridge(record['network']),
                                                          'containers': [], 'allow': [], 'required': []})
            if not live:
                continue
            for name in [*([record['edge']] if record['edge'] else []), *record['services']]:
                if name not in entry['containers']:
                    entry['containers'].append(name)
                if colour in (pending, current) and name not in entry['required']:
                    entry['required'].append(name)
            entry['allow'] += [item for item in record['allow'] if item not in entry['allow']]
    return result

def app_containers():
    found = {}
    rows = docker('ps', '-a', '--filter', 'label=io.2server.app', '--format',
                  '{{.Label "io.2server.owner"}}\t{{.Label "io.2server.app"}}\t{{.Label "io.2server.generation"}}\t{{.State}}\t{{.Networks}}\t{{.Names}}')
    for row in rows.splitlines():
        owner, app, colour, state, networks, name = row.split('\t')
        found.setdefault((owner, app, colour), []).append((networks.split(','), state in ('running', 'restarting', 'paused'), name))
    return found

def labels(name):
    return json.loads(docker('inspect', '--format', '{{json .Config.Labels}}', name)) or {}

def attached(network):
    # Stopped containers too: `network inspect` lists only the running ones.
    return docker('ps', '-a', '--filter', 'network=' + network, '--format', '{{.Names}}').split()

def own(name, app):
    found = labels(name)
    return found.get('io.2server.app') == app and 'io.2server.extension' not in found

def no_forwarding(network, name):
    """A container on two networks would otherwise route between them: Docker
    hosts forward, and a new network namespace inherits that."""
    pid, _, joined = docker('inspect', '--format', '{{.State.Pid}} {{json .NetworkSettings.Networks}}', name).strip().partition(' ')
    if int(pid) and network in json.loads(joined):  # never a host-network container
        run(['nsenter', '-t', pid, '-n', 'sh', '-c', 'echo 0 > /proc/sys/net/ipv4/ip_forward'])

def create(network, want):
    """Makes the network unless it is there; True when it made it."""
    found = run(['docker', 'network', 'inspect', '--format', '{{json .Labels}}', network], check=False)
    if not found.returncode:
        current = json.loads(found.stdout) or {}
        if current.get('io.2server.owner') != want['server'] or current.get('io.2server.app-network') != want['app']:
            raise Failed('the Docker network %s exists and is not the network of this App' % network)
        return False
    try:
        docker('network', 'create', '--label', 'io.2server.owner=' + want['server'], '--label', 'io.2server.app-network=' + want['app'],
               '-o', 'com.docker.network.bridge.name=' + want['bridge'], network)
    except Failed as error:
        if re.search('address pool|fully subnetted|non-overlapping', str(error)):
            raise Failed('Docker has no free address range for the network %s; add default-address-pools to '
                         '/etc/docker/daemon.json, or remove networks of your own that nothing uses' % network) from None
        raise Failed('the network %s could not be created: %s' % (network, error)) from None
    return True

def connect(network, name):
    present = run(['docker', 'inspect', '--format', '{{json .NetworkSettings.Networks}}', name], check=False)
    if present.returncode:
        raise Failed('the container %s does not exist, so it cannot join %s' % (name, network))
    if network in json.loads(present.stdout):
        return
    # The new network must not take over the container's default route.
    priority = ['--gw-priority', '-1'] if '--gw-priority' in run(['docker', 'network', 'connect', '--help']).stdout else []
    try:
        docker('network', 'connect', *priority, network, name)
    except Failed as error:
        raise Failed('%s could not be attached to %s: %s' % (name, network, error)) from None

def apply(wanted, containers, previous, problems, broken):
    existing = {}
    for row in docker('network', 'ls', '--filter', 'label=io.2server.app-network', '--format', '{{.Name}}\t{{.Label "io.2server.app-network"}}').splitlines():
        network, _, app = row.partition('\t')
        existing[network] = app
    for network, want in wanted.items():
        app = want['app']
        try:
            if create(network, want):
                # A container made before the network was removed, for example by
                # `docker network prune`, cannot start until it joins the new one.
                for name in [name for (owner, of, _), rows in containers.items() if (owner, of) == (want['server'], app)
                             for networks, _, name in rows if network in networks]:
                    docker('network', 'disconnect', network, name)
                    docker('network', 'connect', network, name)
        except (Failed, subprocess.TimeoutExpired) as error:
            problems.append((app, str(error)))
            continue
        for name in want['containers']:
            try:
                connect(network, name)
            except (Failed, subprocess.TimeoutExpired) as error:
                # A parked or draining generation may name what was removed since.
                if name in want['required']:
                    problems.append((app, str(error)))
                continue
            try:
                no_forwarding(network, name)
            except (Failed, subprocess.TimeoutExpired) as error:
                problems.append((app, 'routing through %s could not be turned off: %s' % (name, error)))
        for name in attached(network) if app not in broken else []:
            try:
                if name in want['containers'] or own(name, app):
                    continue
                if name in (previous.get(network) or {}).get('containers', []) or labels(name).get('io.2server.owner'):
                    docker('network', 'disconnect', network, name)
            except (Failed, subprocess.TimeoutExpired) as error:
                problems.append((app, '%s could not be detached from %s: %s' % (name, network, error)))
    for network, app in existing.items():
        if network in wanted or app in broken:
            continue
        try:
            for name in attached(network):
                if not own(name, app):
                    docker('network', 'disconnect', network, name)
            if not attached(network):
                docker('network', 'rm', network)
        except (Failed, subprocess.TimeoutExpired) as error:
            problems.append((app, 'the unused network %s could not be removed: %s' % (network, error)))

def cluster_cidr():
    try:
        return str(ipaddress.IPv4Network(json.loads((ROOT / 'control/current/server.json').read_text())['cluster']['cidr']))
    except (OSError, ValueError, KeyError, TypeError):
        return None

def rules(state, cidr):
    """Docker already keeps bridges apart. This closes the two other ways from an
    App network to a container: a port published on the host, and the tunnel."""
    published = '-A %s -i %s+ -p tcp -m conntrack --ctstate DNAT --ctdir ORIGINAL --ctorigdstport %d -j RETURN'
    result = [published % (CHAIN, BRIDGES, port) for port in (80, 443)]  # the edge
    result.append('-A %s -i %s+ -m conntrack --ctstate DNAT --ctdir ORIGINAL -j DROP' % (CHAIN, BRIDGES))
    for want in state.values():
        for item in want['allow']:  # a bound copy on another node
            result.append('-A %s -i %s -d %s/32 -p tcp -m tcp --dport %d -j RETURN' % (CHAIN, want['bridge'], item['host'], int(item['port'])))
    if cidr:
        result.append('-A %s -i %s+ -d %s -j DROP' % (CHAIN, BRIDGES, cidr))
    return result

def firewall(state):
    present = not run(['iptables', '-w', '10', '-S', CHAIN], check=False).returncode
    if not state and not present:
        return
    if run(['iptables', '-w', '10', '-S', 'DOCKER-USER'], check=False).returncode:
        run(['iptables', '-w', '10', '-N', 'DOCKER-USER'])
    table = '\n'.join(['*filter', ':%s - [0:0]' % CHAIN, '-F ' + CHAIN, *rules(state, cluster_cidr()), 'COMMIT', ''])
    run(['iptables-restore', '-w', '10', '--noflush'], input=table)
    jump = ['-i', BRIDGES + '+', '-j', CHAIN]
    if run(['iptables', '-w', '10', '-C', 'DOCKER-USER', *jump], check=False).returncode:
        run(['iptables', '-w', '10', '-I', 'DOCKER-USER', '1', *jump])

def write(path, value):
    temporary = path.with_name(path.name + '.tmp')
    temporary.write_text(json.dumps(value, indent=1, sort_keys=True) + '\n')
    os.chmod(temporary, 0o644)
    os.replace(temporary, path)

def main(argv):
    app = None
    if len(argv) == 2 and argv[0] == '--app':
        app = argv[1]
    elif argv and argv != ['--initialize']:
        raise SystemExit('usage: app-networks.py [--app NAME | --initialize]')
    problems = []
    state_file = ROOT / 'security/networks.json'
    with open(LOCK, 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        previous = read_json(state_file) or {}
        if argv == ['--initialize']:
            # Before Docker starts containers: from the saved state, without Docker.
            if previous:
                firewall(previous)
            return 0
        records = any((ROOT / 'apps').glob('*/*.net.json'))
        if not records and not previous and not docker('network', 'ls', '-q', '--filter', 'label=io.2server.app-network').strip():
            return 0  # a server without isolated Apps
        containers = app_containers()
        broken = set()
        wanted = desired(containers, problems, broken)
        state = {network: {key: want[key] for key in ('app', 'bridge', 'containers', 'allow')} for network, want in wanted.items()}
        state.update({network: entry for network, entry in previous.items() if entry['app'] in broken})
        write(state_file, state)
        try:
            firewall(state)  # before anything joins an App network
        except (Failed, OSError, subprocess.TimeoutExpired) as error:
            problems.append((None, 'the firewall rules of App networks could not be written: %s' % error))
        apply(wanted, containers, previous, problems, broken)
    relevant = [message for name, message in problems if app is None or name in (app, None)]
    for message in relevant:
        print('app-networks: ' + message, file=sys.stderr)
    return 1 if relevant else 0

if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
