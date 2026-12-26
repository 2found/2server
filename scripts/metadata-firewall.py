#!/usr/bin/env python3
"""Keep Docker workloads away from the VM identity unless explicitly allowed.

Matches the host veth as well as source IP so recycled container IPs never inherit
an earlier workload's metadata access. No credentials are read or requested.
"""
import fcntl
import functools
import ipaddress
import json
import pathlib
import re
import subprocess
import sys

CHAIN = 'TWO-METADATA'
# Where a cloud hands out the VM's identity and secrets, by TCP port only: the
# first two also answer DNS on 53. The first entry's rule must stay as it is, so
# that an upgraded server keeps the jump it has.
ADDRESSES = [
    ('169.254.169.254', '80,443'),
    ('168.63.129.16', '80,32526'),  # Azure WireServer and its HostGAPlugin
    ('100.100.100.200', '80,443'),  # Alibaba
    ('169.254.170.2', '80'),  # AWS ECS task credentials
    ('169.254.170.23', '80'),  # AWS EKS Pod Identity
    ('fd00:ec2::254', '80,443'),  # AWS
    ('fd20:ce::254', '80,443'),  # GCP
    ('fd00:ec2::23', '80'),  # AWS EKS Pod Identity
]
ALLOW_FILE = pathlib.Path('/opt/2server/security/metadata-allow.json')
IPV6 = pathlib.Path('/proc/net/if_inet6')  # absent on a kernel booted without IPv6

def run(args, **kwargs):
    return subprocess.run(args, check=True, capture_output=True, text=True, timeout=30, **kwargs).stdout

def rules(containers, peers, legacy_names, version=4):
    result = []
    for c in containers:
        name = c['Name'].lstrip('/')
        labels = c['Config'].get('Labels') or {}
        permission = labels.get('io.2server.cloud-metadata', labels.get('cloud-metadata'))
        allowed = permission == 'allow' or (permission is None and name in legacy_names)
        if not c['State']['Running'] or not allowed or c['HostConfig']['NetworkMode'] == 'host':
            continue
        for address, interface in peers(c):
            ip = ipaddress.ip_address(address)
            if ip.version != version:
                continue
            if not re.fullmatch(r'veth[a-zA-Z0-9]{1,15}', interface):
                raise ValueError('Unexpected host veth name')
            result.append(f'-A {CHAIN} -s {ip}/{ip.max_prefixlen} -m physdev --physdev-in {interface} -j ACCEPT')
    unreachable = 'icmp-port-unreachable' if version == 4 else 'icmp6-port-unreachable'
    return sorted(set(result)) + [f'-A {CHAIN} -j REJECT --reject-with {unreachable}']

def jumps(version):
    return [['-d', f'{address}/{ip.max_prefixlen}', '-p', 'tcp', '-m', 'multiport', '--dports', ports, '-j', CHAIN]
            for address, ports in ADDRESSES for ip in [ipaddress.ip_address(address)] if ip.version == version]

def install(version, desired, initialize):
    tool = 'iptables' if version == 4 else 'ip6tables'
    def look(*args):
        return subprocess.run([tool, '-w', '10', *args], capture_output=True, text=True, timeout=15)
    # Docker preserves this user-owned chain; install the default deny before its
    # daemon can start containers after a reboot/restart. It makes the IPv6 one
    # only while its ip6tables option is on.
    if (initialize or version == 6) and look('-S', 'DOCKER-USER').returncode:
        run([tool, '-w', '10', '-N', 'DOCKER-USER'])
    missing = [f'-I DOCKER-USER 1 {" ".join(jump)}' for jump in jumps(version) if look('-C', 'DOCKER-USER', *jump).returncode]
    # With that option off nothing leads to the chain either.
    if version == 6 and look('-C', 'FORWARD', '-j', 'DOCKER-USER').returncode:
        missing.append('-I FORWARD 1 -j DOCKER-USER')
    existing = look('-S', CHAIN)
    if missing or existing.returncode or existing.stdout.splitlines()[1:] != desired:
        # One atomic table transaction, preserving every other firewall rule.
        table = '\n'.join(['*filter', f':{CHAIN} - [0:0]', f'-F {CHAIN}', *desired, *missing, 'COMMIT', ''])
        run([f'{tool}-restore', '-w', '10', '--noflush'], input=table)

def has_ipv6():
    # False without IPv6, without ip6tables, or without an IPv6 filter table.
    if not IPV6.exists():
        return False
    try:
        return not subprocess.run(['ip6tables', '-w', '10', '-S'], capture_output=True, timeout=15).returncode
    except FileNotFoundError:
        return False

def main():
    with open('/run/lock/2server-metadata.lock', 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        initialize = sys.argv[1:] == ['--initialize']
        if sys.argv[1:] and not initialize:
            raise ValueError('Only --initialize is supported')
        ids = [] if initialize else run(['docker', 'ps', '-q']).split()
        containers = json.loads(run(['docker', 'inspect', *ids])) if ids else []
        legacy = json.loads(ALLOW_FILE.read_text()) if ALLOW_FILE.exists() else []
        if not isinstance(legacy, list) or any(not isinstance(n, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]*', n) for n in legacy):
            raise ValueError('Invalid metadata allow list')
        interfaces = {int(p.read_text()): p.parent.name for p in pathlib.Path('/sys/class/net').glob('veth*/ifindex')}
        @functools.cache
        def links_of(pid):
            links = json.loads(run(['nsenter', '-t', str(pid), '-n', 'ip', '-j', 'link', 'show']))
            addresses = json.loads(run(['nsenter', '-t', str(pid), '-n', 'ip', '-j', 'address', 'show']))
            by_name = {link['ifname']: interfaces.get(link.get('link_index')) for link in links}
            # A link-local address is never forwarded.
            return [(a['local'], by_name[d['ifname']]) for d in addresses if by_name.get(d['ifname'])
                    for a in d.get('addr_info', []) if a['family'] in ('inet', 'inet6') and a.get('scope') != 'link']
        def peers(c):
            return links_of(c['State']['Pid'])
        install(4, rules(containers, peers, set(legacy)), initialize)
        # After IPv4, and never a reason for Docker not to start.
        try:
            if has_ipv6():
                install(6, rules(containers, peers, set(legacy), 6), initialize)
        except (OSError, subprocess.SubprocessError) as error:
            if not initialize:
                raise
            print(f'IPv6 metadata rules not installed ({type(error).__name__})', file=sys.stderr)

if __name__ == '__main__':
    main()
