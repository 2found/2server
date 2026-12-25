import { isIPv4 } from 'node:net';
import type { Config } from '../../config/application/config';
import { CliError } from '../../../shared/domain/errors';
import { quote, remote } from '../../../shared/infrastructure/process';
import { wireguardKey } from '../domain/schema';

// The WireGuard link `two0` between nodes. Each host makes its own private key,
// which never leaves it and never appears in output or argv: only public keys
// travel. `wg show dump` prints the private key, so no script here uses it.

export interface LinkPeer { publicKey: string; address: string; endpoint: string; port: number }
export const linkOperations = { remote };

const conf = '/etc/wireguard/two0.conf';
const key = '/etc/wireguard/two0.key';
const guard = '/opt/2server/security/link-guard.sh';
const sysctlFile = '/etc/sysctl.d/61-2server-link.conf';
const dropIn = '/etc/systemd/system/wg-quick@two0.service.d';
const marker = '# managed by 2server';

// Stays in place of a reboot: Docker publishes on the cluster address as soon as
// it starts, so wg-quick (and with it this guard) is ordered before Docker.
const guardScript = `#!/bin/sh
# Managed by 2server. Cluster addresses may only arrive through the tunnel,
# loopback or a Docker bridge: a neighbour on the provider network could
# otherwise route to ports published on them.
set -eu
t() { iptables -w 10 -t raw "$@"; }
case "$1" in
  up)
    if ! t -C TWO-LINK-GUARD -j DROP 2>/dev/null; then
      t -N TWO-LINK-GUARD 2>/dev/null || t -F TWO-LINK-GUARD
      for i in two0 lo docker0 br-+; do t -A TWO-LINK-GUARD -i "$i" -j RETURN; done
      t -A TWO-LINK-GUARD -j DROP
    fi
    for side in -d -s; do
      t -C PREROUTING $side "$2" -j TWO-LINK-GUARD 2>/dev/null || t -I PREROUTING $side "$2" -j TWO-LINK-GUARD
    done ;;
  down)
    t -S PREROUTING | grep -- '-j TWO-LINK-GUARD' | sed 's/^-A/-D/' | while read -r rule; do t $rule; done
    if t -S TWO-LINK-GUARD >/dev/null 2>&1; then t -F TWO-LINK-GUARD; t -X TWO-LINK-GUARD; fi ;;
  *) echo 'usage: link-guard.sh up|down CIDR' >&2; exit 2 ;;
esac
`;

// Grouped so bash has read the whole script before a command can eat the rest of stdin.
const inspect = (host: Config, body: string) =>
  linkOperations.remote(host, `set -euo pipefail\n{\n${body}\n} </dev/null\n`);
// One change at a time, so a script left by a killed CLI ends before the next starts.
const change = (host: Config, body: string) => inspect(host, `exec 8>/var/lock/2server-link.lock
flock -w 600 8
if [ -e ${conf} ] && ! head -n 1 ${conf} | grep -qxF ${quote(marker)}; then echo foreign; exit 0; fi
${body}`);

// Scripts report a refusal as their last line, so it reaches the operator as text.
function answer(output: string): string {
  const line = output.trim().split('\n').at(-1) ?? '';
  const refusal = ({
    foreign: `${conf} was not written by 2server; move it away first`,
    'in-use': 'The cluster network is already in use on this VM',
    'no-link': 'The WireGuard link is not set up on this VM',
    'no-peer': 'This VM has no WireGuard peer at that address',
  } as Record<string, string>)[line];
  if (refusal) throw new CliError('E_FAILED', refusal);
  return line;
}

// The message names the field only: a rejected "key" may be a pasted private key.
const invalid = (what: string) => new CliError('E_INVALID_FILE', `Invalid WireGuard ${what}`, { exit: 2 });
const checkAddress = (address: string) => { if (!isIPv4(address)) throw invalid('address'); };
const checkPort = (port: number) => { if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid('port'); };
function checkPeer(p: LinkPeer) {
  if (!wireguardKey.safeParse(p.publicKey).success) throw invalid('public key');
  checkAddress(p.address);
  const hostname = /^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(p.endpoint) && !/^[0-9.]+$/.test(p.endpoint);
  if (!isIPv4(p.endpoint) && !hostname) throw invalid('endpoint');
  checkPort(p.port);
}

export async function ensureLinkHost(host: Config, self: { address: string; port: number; cidr: string }): Promise<{ publicKey: string }> {
  const network = /^((?:\d{1,3}\.){3})0\/24$/.exec(self.cidr)?.[1];
  if (!network || !isIPv4(`${network}0`)) throw invalid('network (an IPv4 /24 is required)');
  checkAddress(self.address);
  if (!self.address.startsWith(network) || /\.(0|255)$/.test(self.address)) throw invalid('address (outside the network)');
  checkPort(self.port);
  const settings = `${marker}
[Interface]
Address = ${self.address}/24
ListenPort = ${self.port}
PostUp = wg set %i private-key ${key}
PostUp = ${guard} up ${self.cidr}`;
  // No PreDown: containers can still publish on the cluster address while the
  // tunnel is down, so the guard stays until removeLink.
  // An overlapping provider network would have the guard drop the operator's SSH.
  const publicKey = answer(await change(host, `if ip -4 route show table all to root ${quote(self.cidr)} | grep -v ' dev two0 ' | grep -q .; then echo in-use; exit 0; fi
if ! command -v wg >/dev/null || ! command -v iptables >/dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get -o DPkg::Lock::Timeout=120 update -qq >&2
  apt-get -o DPkg::Lock::Timeout=120 install -y -qq --no-install-recommends --no-upgrade wireguard-tools iptables >&2
fi
mkdir -p /etc/wireguard /opt/2server/security ${dropIn}
chmod 0700 /etc/wireguard
umask 077
[ -s ${key} ] || { wg genkey > ${key}.new; mv ${key}.new ${key}; }
cat > ${guard}.new <<'GUARD'
${guardScript}GUARD
chmod 0755 ${guard}.new
mv ${guard}.new ${guard}
printf 'net.ipv4.ip_nonlocal_bind = 1\\n' > ${sysctlFile}
printf '[Unit]\\nBefore=docker.service\\n' > ${dropIn}/10-2server.conf
chmod 0644 ${sysctlFile} ${dropIn}/10-2server.conf
sysctl -q -w net.ipv4.ip_nonlocal_bind=1
{ cat <<'CONF'
${settings}
CONF
  [ ! -f ${conf} ] || sed -n '/^\\[Peer\\]/,$p' ${conf}; } > ${conf}.new
if cmp -s ${conf}.new ${conf}; then
  rm ${conf}.new
else
  ! systemctl is-active -q wg-quick@two0 || systemctl stop wg-quick@two0
  ${guard} down - # rules of a previous network; the current ones return below
  mv ${conf}.new ${conf}
fi
systemctl daemon-reload
systemctl enable -q wg-quick@two0
if ! systemctl is-active -q wg-quick@two0 || [ "$(wg show two0 public-key)" != "$(wg pubkey < ${key})" ]; then
  systemctl restart wg-quick@two0
fi
${guard} up ${quote(self.cidr)}
wg pubkey < ${key}`));
  if (!wireguardKey.safeParse(publicKey).success) throw new CliError('E_FAILED', 'The VM returned no WireGuard public key');
  return { publicKey };
}

export async function setLinkPeers(host: Config, peers: LinkPeer[]): Promise<void> {
  peers.forEach(checkPeer);
  if (new Set(peers.map((p) => p.publicKey)).size !== peers.length || new Set(peers.map((p) => p.address)).size !== peers.length)
    throw invalid('peers (a key or address repeats)');
  const lines = peers.flatMap((p) => ['[Peer]', `PublicKey = ${p.publicKey}`, `AllowedIPs = ${p.address}/32`,
    `Endpoint = ${p.endpoint}:${p.port}`, 'PersistentKeepalive = 25']);
  // `wg-quick strip` drops the PostUp that loads the key, and syncconf removes a
  // key its input lacks. awk adds it back from the file, through a pipe only, so
  // the running tunnel sees the same key and keeps its sessions.
  answer(await change(host, `[ -f ${conf} ] || { echo no-link; exit 0; }
umask 077
{ sed '/^\\[Peer\\]/,$d' ${conf}
${lines.length ? `printf '%s\\n' ${lines.map(quote).join(' ')}` : ':'}; } > ${conf}.new
mv ${conf}.new ${conf}
if systemctl is-active -q wg-quick@two0; then
  wg syncconf two0 <(wg-quick strip two0 | awk -v file=${key} '{print} $0 == "[Interface]" {getline k < file; print "PrivateKey = " k}')
else
  systemctl restart wg-quick@two0
fi
[ "$(wg show two0 public-key)" = "$(wg pubkey < ${key})" ]`));
}

export async function waitForHandshake(host: Config, address: string, seconds = 30): Promise<void> {
  checkAddress(address);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 600) throw invalid('timeout');
  // Any packet to the peer starts a handshake; bash sends one without `ping`.
  // A session older than 180 s is one WireGuard itself no longer accepts.
  const line = answer(await inspect(host, `[ -d /sys/class/net/two0 ] || { echo no-link; exit 0; }
peer=$(wg show two0 allowed-ips | awk -v a=${quote(`${address}/32`)} '$2 == a {print $1}')
[ -n "$peer" ] || { echo no-peer; exit 0; }
end=$((SECONDS + ${seconds}))
while :; do
  (echo > /dev/udp/${address}/9) 2>/dev/null || true
  at=$(wg show two0 latest-handshakes | awk -v p="$peer" '$1 == p {print $2}')
  if [ "\${at:-0}" -gt 0 ] && [ $(($(date +%s) - at)) -lt 180 ]; then echo up; exit 0; fi
  [ "$SECONDS" -lt "$end" ] || break
  sleep 1
done
endpoint=$(wg show two0 endpoints | awk -v p="$peer" '$1 == p {print $2}')
echo down "$endpoint" "$(ip -4 -o route get "\${endpoint%:*}" 2>/dev/null | sed -n 's/.* src \\([0-9.]*\\).*/\\1/p')"`));
  if (line === 'up') return;
  const [state, endpoint = '', source] = line.split(' ');
  if (state !== 'down') throw new CliError('E_FAILED', 'The VM did not report the WireGuard handshake');
  const [peer = address, port = '51820'] = endpoint.includes(':') ? endpoint.split(':') : [];
  // A second node's config can still carry the master's originIp: never name the peer twice.
  const own = host.originIp && host.originIp !== peer ? host.originIp : source;
  throw new CliError('E_LINK_DOWN',
    `no answer ${own ? `between ${own} and` : 'from'} ${peer} on UDP ${port} after ${seconds}s`,
    { exit: 1, hint: `Allow outbound UDP ${port} on both VMs. If the provider blocks replies, allow inbound UDP ${port} from the other address.` });
}

export async function linkStatus(host: Config): Promise<{ address: string; publicKey: string; secondsAgo?: number }[]> {
  const output = await inspect(host, `[ -d /sys/class/net/two0 ] || exit 0
handshakes=$(wg show two0 latest-handshakes)
wg show two0 allowed-ips | while read -r peer ip; do
  at=$(awk -v p="$peer" '$1 == p {print $2}' <<< "$handshakes")
  echo "$peer \${ip%/32} $((\${at:-0} ? $(date +%s) - at : -1))"
done`);
  return output.split('\n').filter(Boolean).map((line) => {
    const [publicKey = '', address = '', age] = line.split(' ');
    return { address, publicKey, ...(Number(age) >= 0 ? { secondsAgo: Number(age) } : {}) };
  });
}

export async function removeLink(host: Config): Promise<void> {
  answer(await change(host, `systemctl disable -q --now wg-quick@two0 2>/dev/null || true
if { [ -e ${conf} ] || [ -e ${key} ]; } && [ -d /sys/class/net/two0 ]; then ip link del two0; fi
[ ! -x ${guard} ] || ${guard} down -
[ ! -e ${sysctlFile} ] || sysctl -q -w net.ipv4.ip_nonlocal_bind=0
rm -f ${conf} ${conf}.new ${key} ${key}.new ${guard} ${guard}.new ${sysctlFile} ${dropIn}/10-2server.conf
rmdir ${dropIn} 2>/dev/null || true
systemctl daemon-reload
systemctl reset-failed wg-quick@two0 2>/dev/null || true`));
}
