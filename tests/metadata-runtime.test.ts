// The metadata firewall on a real systemd host with Docker: the product's own
// install over a server that has only the older rule, IPv4 and IPv6, a daemon
// restart, and Docker's ip6tables switched off. A network namespace on the host
// stands for the cloud. DOCKER_TESTS=1 runs it.
import { describe, expect, test } from 'bun:test';
import { parseAudit, securityAuditScript } from '../src/modules/server/infrastructure/hardening';
import { installMetadataPolicy } from '../src/modules/server/infrastructure/security';
import type { Config } from '../src/modules/config/application/config';
import { remote } from '../src/shared/infrastructure/process';
import { afterAllWithin, beforeAllWithin } from './fixtures/host/hooks';
import { type TestHost, TestHosts } from './fixtures/host/hosts';

const integration = process.env.DOCKER_TESTS === '1' && process.env.HOST_TESTS !== '0' ? describe : describe.skip;

const v4 = ['169.254.169.254:80', '169.254.169.254:443', '168.63.129.16:80', '168.63.129.16:32526',
  '100.100.100.200:80', '100.100.100.200:443', '169.254.170.2:80', '169.254.170.23:80'];
const v6 = ['[fd00:ec2::254]:80', '[fd00:ec2::254]:443', '[fd20:ce::254]:80', '[fd20:ce::254]:443', '[fd00:ec2::23]:80'];
const dns = ['169.254.169.254:53', '168.63.129.16:53'];
const hostOf = (target: string) => target.replace(/:\d+$/, '').replace(/[[\]]/g, '');

integration('cloud metadata firewall on a systemd host', () => {
  let hosts: TestHosts, host: TestHost, c: Config;
  const sh = (script: string) => hosts.exec(host, script);
  // Which of the targets answer a request from the container.
  const reached = async (container: string, targets: string[]) => (await sh(
    targets.map(t => `docker exec ${container} wget -q -T 2 -O /dev/null 'http://${t}/' 2>/dev/null && echo '${t}' &`).join('\n') + '\nwait'))
    .split('\n').filter(Boolean).sort();
  const audit = async () => parseAudit(await remote(c, securityAuditScript())).failing.includes('metadata:isolation');
  // The grant follows the start event.
  async function granted(targets: string[]) {
    let open: string[] = [];
    for (let attempt = 0; attempt < 20 && open.length < targets.length; attempt++) open = await reached('allowed', targets);
    expect(open).toEqual([...targets].sort());
  }

  beforeAllWithin(async () => {
    hosts = await TestHosts.create();
    host = await hosts.start('metadata', 'debian-13');
    c = hosts.config(host);
    await hosts.loadImage(host, 'busybox:1.37');
    const addresses = [...new Set([...v4, ...v6].map(hostOf))];
    await sh(`ip netns add cloud
ip link add to-cloud type veth peer name uplink netns cloud
ip addr add 10.200.0.1/24 dev to-cloud; ip -6 addr add fd99::1/64 dev to-cloud nodad; ip link set to-cloud up
ip -n cloud addr add 10.200.0.2/24 dev uplink; ip -n cloud -6 addr add fd99::2/64 dev uplink nodad
ip -n cloud link set uplink up; ip -n cloud link set lo up
${addresses.map(a => a.includes(':') ? `ip -n cloud -6 addr add ${a}/128 dev lo nodad; ip -6 route add ${a}/128 via fd99::2` : `ip -n cloud addr add ${a}/32 dev lo; ip route add ${a}/32 via 10.200.0.2`).join('\n')}
cat > /root/cloud.py <<'PY'
import http.server, socket, threading, time
class Server(http.server.ThreadingHTTPServer):
    address_family = socket.AF_INET6
for port in (53, 80, 443, 32526):
    threading.Thread(target=Server(('::', port), http.server.SimpleHTTPRequestHandler).serve_forever, daemon=True).start()
time.sleep(100000)
PY
systemd-run -q --unit=cloud ip netns exec cloud python3 /root/cloud.py
docker network create --ipv6 --subnet 10.201.0.0/24 --subnet fd00:77::/64 six >/dev/null
docker run -d --restart unless-stopped --name denied --network six busybox:1.37 sleep 100000 >/dev/null
docker run -d --restart unless-stopped --name allowed --network six --label cloud-metadata=allow busybox:1.37 sleep 100000 >/dev/null`);
  }, 600_000);
  afterAllWithin(async () => { await hosts?.remove(); }, 120_000);

  test('upgrading a server with the old rule closes the other addresses without opening the first', async () => {
    // As the older program left it: one jump to a chain that only rejects.
    const old = '-d 169.254.169.254/32 -p tcp -m multiport --dports 80,443 -j TWO-METADATA';
    await sh(`iptables -N TWO-METADATA
iptables -A TWO-METADATA -j REJECT --reject-with icmp-port-unreachable
iptables -I DOCKER-USER ${old}
iptables -A DOCKER-USER -s 192.0.2.1/32 -j DROP`);
    const all = [...v4, ...v6, ...dns];
    expect(await reached('denied', all)).toEqual([...v4.slice(2), ...v6, ...dns].sort());
    // A new request every 0.1 s all through the install, not waiting for the earlier
    // ones; one that is waiting also retries its connection.
    await sh(`docker exec -d denied sh -c 'until [ -e /tmp/stop ]; do (timeout 3 wget -q -O /dev/null http://169.254.169.254/ 2>/dev/null && echo open >> /tmp/opened) & echo . >> /tmp/done; sleep 0.1; done'`);
    const loop = async () => Number(await sh("docker exec denied sh -c 'cat /tmp/done 2>/dev/null | wc -l'"));
    while (!await loop()) await Bun.sleep(100);
    const before = await loop();
    await installMetadataPolicy(c);
    expect(await loop()).toBeGreaterThan(before);
    expect(await sh("docker exec denied sh -c 'touch /tmp/stop; sleep 4; cat /tmp/opened 2>/dev/null || true'")).toBe('');

    expect(await reached('denied', all)).toEqual([...dns].sort());
    await granted(all);
    const rules = (await sh('iptables -S DOCKER-USER')).split('\n');
    expect(rules.filter(rule => rule.endsWith(old))).toHaveLength(1);
    expect(rules).toContain('-A DOCKER-USER -s 192.0.2.1/32 -j DROP');
    expect((await sh('ip6tables -S FORWARD')).match(/-j DOCKER-USER/g)).toHaveLength(1);
    expect(await audit()).toBe(false);
    await sh('ip6tables -D DOCKER-USER -d fd20:ce::254/128 -p tcp -m multiport --dports 80,443 -j TWO-METADATA');
    expect(await audit()).toBe(true);
    await sh('systemctl start 2server-metadata.service');
    expect(await audit()).toBe(false);
  }, 600_000);

  test('after a reboot-like start the rules are there before the containers', async () => {
    // Empty tables, as after a boot; the refresh is held back so only --initialize acts.
    await sh(`systemctl stop 2server-metadata-events.service 2server-metadata.timer
systemctl stop docker.socket docker.service
for t in iptables ip6tables; do $t -F DOCKER-USER; $t -F TWO-METADATA; $t -X TWO-METADATA; done
mv /opt/2server/security/metadata-events.sh /root/events.off
systemctl start docker.service`);
    try {
      expect(await reached('denied', [...v4, ...v6, ...dns])).toEqual([...dns].sort());
      expect(await reached('allowed', [...v4, ...v6])).toEqual([]);
    } finally {
      await sh(`mv /root/events.off /opt/2server/security/metadata-events.sh
systemctl reset-failed 2server-metadata-events.service 2>/dev/null || true
systemctl restart 2server-metadata-events.service 2server-metadata.timer`);
    }
    await granted([...v4, ...v6]);
  }, 600_000);

  test('with Docker ip6tables off the IPv6 addresses are still closed', async () => {
    // No Docker rules and no NAT for IPv6 now: the cloud routes to the containers.
    await sh(`systemctl stop docker.socket docker.service
ip6tables -F; ip6tables -X; ip6tables -P FORWARD ACCEPT
python3 - <<'PY'
import json
config = json.load(open('/etc/docker/daemon.json'))
config['ip6tables'] = False
json.dump(config, open('/etc/docker/daemon.json', 'w'))
PY
systemctl start docker.service
ip -n cloud -6 route add fd00:77::/64 via fd99::1`);
    await granted([...v4, ...v6]);
    expect(await reached('denied', [...v4, ...v6, ...dns])).toEqual([...dns].sort());
    // Without the rules the path is open, so it is the firewall that closes it.
    await sh('systemctl stop 2server-metadata-events.service 2server-metadata.timer; ip6tables -F DOCKER-USER');
    expect(await reached('denied', v6)).toEqual([...v6].sort());
  }, 600_000);

  test('a host without ip6tables gets the IPv4 rules and no error', async () => {
    await sh(`for f in ip6tables ip6tables-restore; do mv "$(command -v $f)" /root/$f.off; done
iptables -F DOCKER-USER
python3 /opt/2server/security/metadata-firewall.py --initialize
python3 /opt/2server/security/metadata-firewall.py`);
    expect(await reached('denied', [...v4, ...dns])).toEqual([...dns].sort());
  }, 600_000);
});
