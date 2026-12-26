import { describe, expect, test } from 'bun:test';
import { ensureLinkHost, linkOperations, linkStatus, removeLink, setLinkPeers, waitForHandshake, type LinkPeer } from '../src/modules/cluster/infrastructure/link';
import type { Config } from '../src/modules/config/application/config';
import { afterAllWithin, beforeAllWithin } from './fixtures/host/hooks';
import { type TestHost, TestHosts } from './fixtures/host/hosts';

const integration = process.env.DOCKER_TESTS === '1' && process.env.HOST_TESTS !== '0' ? describe : describe.skip;
const publicKey = `${'A'.repeat(43)}=`;
const peer: LinkPeer = { publicKey, address: '10.213.0.2', endpoint: '198.51.100.31', port: 51820 };
const self = { address: '10.213.0.1', port: 51820, cidr: '10.213.0.0/24' };
const host = { ssh: { kind: 'ssh', host: 'unused.example', user: 'ops', port: 22 } } as Config;

async function withRemote<T>(remote: typeof linkOperations.remote, fn: () => Promise<T>): Promise<T> {
  const previous = linkOperations.remote;
  linkOperations.remote = remote;
  try { return await fn(); } finally { linkOperations.remote = previous; }
}

test('unsafe link values are refused before anything reaches a host', async () => {
  let calls = 0;
  await withRemote(async () => { calls++; return ''; }, async () => {
    const refused = [
      ...[{ publicKey: 'short' }, { publicKey: `${publicKey}'; reboot` }, { address: '10.213.0.2/32' },
        { address: '$(id)' }, { endpoint: 'a b' }, { endpoint: '999.0.0.1' }, { endpoint: 'x\n[Interface]' },
        { port: 0 }, { port: 70000 }, { port: 1.5 }].map((bad) => () => setLinkPeers(host, [{ ...peer, ...bad }])),
      () => setLinkPeers(host, [peer, { ...peer, address: '10.213.0.3' }]),
      ...[{ cidr: '10.213.0.0/16' }, { cidr: '10.213.0.1/24' }, { cidr: '10.999.0.0/24' }, { cidr: '10.213.0.0/24; id' },
        { address: '10.214.0.1' }, { address: '10.213.0.255' }, { port: -1 }].map((bad) => () => ensureLinkHost(host, { ...self, ...bad })),
      () => waitForHandshake(host, "10.213.0.2'; id"),
      () => waitForHandshake(host, peer.address, 0),
    ];
    for (const attempt of refused) await expect(attempt()).rejects.toMatchObject({ code: 'E_INVALID_FILE', options: { exit: 2 } });
  });
  expect(calls).toBe(0);
});

test('a missing handshake is E_LINK_DOWN naming both addresses and the rule to add', async () => {
  await withRemote(async () => 'down 198.51.100.31:51820 203.0.113.10\n', async () => {
    await expect(waitForHandshake(host, peer.address)).rejects.toMatchObject({
      code: 'E_LINK_DOWN',
      message: 'no answer between 203.0.113.10 and 198.51.100.31 on UDP 51820 after 30s',
      options: { exit: 1, hint: 'Allow outbound UDP 51820 on both VMs. If the provider blocks replies, allow inbound UDP 51820 from the other address.' },
    });
  });
  // No route and no known address of its own: name only the side that is certain.
  await withRemote(async () => 'down 198.51.100.31:51820 \n', async () => {
    await expect(waitForHandshake(host, peer.address, 5)).rejects.toThrow('no answer from 198.51.100.31 on UDP 51820 after 5s');
  });
});

test('a configuration that 2server did not write is refused', async () => {
  await withRemote(async () => 'foreign\n', async () => {
    for (const attempt of [() => ensureLinkHost(host, self), () => setLinkPeers(host, [peer]), () => removeLink(host)])
      await expect(attempt()).rejects.toThrow('was not written by 2server');
  });
});

integration('WireGuard link between two hosts', () => {
  const web = 'caddy:2.10.2-alpine', cidr = self.cidr;
  let hosts: TestHosts, a: TestHost, b: TestHost, neighbour: { container: string };
  let keyA = '', keyB = '';
  const sent: string[] = [];
  const previous = linkOperations.remote;

  const toB = () => ({ publicKey: keyB, address: '10.213.0.2', endpoint: b.address, port: 51820 });
  const toA = () => ({ publicKey: keyA, address: '10.213.0.1', endpoint: a.address, port: 51820 });
  const get = (from: { container: string }, url: string) =>
    hosts.exec(from, `curl -s -o /dev/null -m 3 -w '%{http_code}' ${url} || true`);
  const getFromContainer = (from: TestHost, url: string) =>
    hosts.exec(from, `docker run --rm --network edge ${web} wget -q -T 4 -O /dev/null ${url} && echo ok`);
  const publish = (on: TestHost, address: string) => hosts.exec(on,
    `docker network create edge >/dev/null; docker run -d --restart unless-stopped --network edge --name web -p ${address}:5432:80 ${web} >/dev/null`);
  // Everything a second run could disturb: files, the interface, the rules and the session.
  const state = (on: TestHost) => hosts.exec(on, `sha256sum /etc/wireguard/two0.* /opt/2server/security/link-guard.sh /etc/sysctl.d/61-2server-link.conf
cat /sys/class/net/two0/ifindex; iptables -t raw -S | grep -F TWO-LINK; wg show two0 public-key; wg show two0 latest-handshakes; wg show two0 allowed-ips`);

  beforeAllWithin(async () => {
    hosts = await TestHosts.create();
    [a, b] = await Promise.all([hosts.start('a', 'debian-12'), hosts.start('b', 'debian-13')]);
    neighbour = await hosts.neighbour('x', 'debian-12');
    await Promise.all([hosts.loadImage(a, web), hosts.loadImage(b, web)]);
    // No inbound rule on either side, as a provider firewall leaves it; SSH only.
    for (const h of [a, b]) await hosts.exec(h, `iptables -A INPUT -i eth0 -p tcp --dport 22 -j ACCEPT
iptables -A INPUT -i eth0 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -A INPUT -i eth0 -j DROP`);
    linkOperations.remote = async (c, script) => {
      const output = await previous(c, script);
      sent.push(script, output);
      return output;
    };
  }, 600_000);
  afterAllWithin(async () => {
    linkOperations.remote = previous;
    await hosts?.remove();
  }, 90_000);

  test('setup returns only the public key and keeps the private key on the host', async () => {
    await removeLink(hosts.config(a));
    ({ publicKey: keyA } = await ensureLinkHost(hosts.config(a), self));
    ({ publicKey: keyB } = await ensureLinkHost(hosts.config(b), { ...self, address: '10.213.0.2' }));
    expect(keyA).not.toBe(keyB);
    for (const h of [a, b]) {
      expect((await hosts.exec(h, 'stat -c %a /etc/wireguard/two0.key /etc/wireguard/two0.conf')).trim()).toBe('600\n600');
      const secret = (await hosts.exec(h, 'cat /etc/wireguard/two0.key')).trim();
      expect(sent.some((text) => text.includes(secret))).toBe(false);
    }
    expect(await linkStatus(hosts.config(a))).toEqual([]);
  });

  test('a wrong endpoint is E_LINK_DOWN after the timeout', async () => {
    await setLinkPeers(hosts.config(a), [{ ...toB(), endpoint: hosts.unusedAddress() }]);
    await expect(waitForHandshake(hosts.config(a), '10.213.0.2', 3)).rejects.toMatchObject({
      code: 'E_LINK_DOWN', message: `no answer between ${a.address} and ${hosts.unusedAddress()} on UDP 51820 after 3s`,
    });
    await expect(waitForHandshake(hosts.config(a), '10.213.0.9', 3)).rejects.toThrow('no WireGuard peer');
  });

  test('both sides reach each other, Docker bridges work and a neighbour does not', async () => {
    await setLinkPeers(hosts.config(a), [toB()]);
    await setLinkPeers(hosts.config(b), [toA()]);
    await waitForHandshake(hosts.config(a), '10.213.0.2');
    await waitForHandshake(hosts.config(b), '10.213.0.1');
    expect(await linkStatus(hosts.config(a))).toEqual([{ address: '10.213.0.2', publicKey: keyB, secondsAgo: expect.any(Number) }]);
    await publish(a, '10.213.0.1');
    await publish(b, '10.213.0.2');
    expect(await get(b, 'http://10.213.0.1:5432/')).toBe('200');
    expect(await get(a, 'http://10.213.0.2:5432/')).toBe('200');
    // Bridge → two0 → bridge, and bridge → this host's own cluster address.
    expect((await getFromContainer(b, 'http://10.213.0.1:5432/')).trim()).toBe('ok');
    expect((await getFromContainer(a, 'http://10.213.0.1:5432/')).trim()).toBe('ok');
    await hosts.exec(neighbour, `ip route add ${cidr} via ${a.address}`);
    expect(await get(neighbour, 'http://10.213.0.1:5432/')).toBe('000');
    // The guard is what stops it: without the rules the same request gets in.
    await hosts.exec(a, '/opt/2server/security/link-guard.sh down -');
    expect(await get(neighbour, 'http://10.213.0.1:5432/')).toBe('200');
    await hosts.exec(a, `/opt/2server/security/link-guard.sh up ${cidr}; /opt/2server/security/link-guard.sh up ${cidr}`);
    expect(await get(neighbour, 'http://10.213.0.1:5432/')).toBe('000');
    // It also holds while the tunnel is stopped and the port is still published.
    await hosts.exec(a, 'systemctl stop wg-quick@two0');
    expect(await get(neighbour, 'http://10.213.0.1:5432/')).toBe('000');
    await hosts.exec(a, 'systemctl start wg-quick@two0');
    await waitForHandshake(hosts.config(a), '10.213.0.2');
  });

  test('a second peer keeps the first session, and a rerun changes nothing', async () => {
    const session = () => hosts.exec(a, `wg show two0 public-key; wg show two0 latest-handshakes | grep -F ${keyB}`);
    const before = await session();
    const third = (await hosts.exec(b, 'wg genkey | wg pubkey')).trim();
    const peers = [toB(), { publicKey: third, address: '10.213.0.3', endpoint: hosts.unusedAddress(), port: 51820 }];
    await setLinkPeers(hosts.config(a), peers);
    expect(await get(b, 'http://10.213.0.1:5432/')).toBe('200');
    // Still the same handshake after traffic: the key never left the interface.
    expect(await session()).toBe(before);
    expect((await linkStatus(hosts.config(a))).map((p) => p.address).sort()).toEqual(['10.213.0.2', '10.213.0.3']);
    const applied = await state(a);
    expect((await ensureLinkHost(hosts.config(a), self)).publicKey).toBe(keyA);
    await setLinkPeers(hosts.config(a), peers);
    expect(await state(a)).toBe(applied);
  });

  test('a reboot brings back the tunnel, the key, the guard and the published port', async () => {
    await hosts.restart(a);
    await waitForHandshake(hosts.config(b), '10.213.0.1');
    expect((await hosts.exec(a, 'wg show two0 public-key; sysctl -n net.ipv4.ip_nonlocal_bind')).trim()).toBe(`${keyA}\n1`);
    expect(await get(b, 'http://10.213.0.1:5432/')).toBe('200');
    expect(await get(neighbour, 'http://10.213.0.1:5432/')).toBe('000');
  });

  test('removal leaves nothing, twice, and never touches a foreign configuration', async () => {
    const left = (h: TestHost) => hosts.exec(h, `ls -d /sys/class/net/two0 /etc/wireguard/two0* /opt/2server/security/link-guard.sh /etc/sysctl.d/61-2server-link.conf /etc/systemd/system/wg-quick@two0.service.d 2>/dev/null || true
iptables -t raw -S | grep -F TWO-LINK || true
systemctl is-enabled wg-quick@two0 2>/dev/null | grep -x enabled || true
systemctl is-active wg-quick@two0 | grep -x active || true
sysctl -n net.ipv4.ip_nonlocal_bind`);
    for (const h of [a, b]) {
      await removeLink(hosts.config(h));
      await removeLink(hosts.config(h));
      expect((await left(h)).trim()).toBe('0');
    }
    await hosts.exec(b, "mkdir -p /etc/wireguard; printf '[Interface]\\nListenPort = 1\\n' > /etc/wireguard/two0.conf");
    for (const attempt of [() => ensureLinkHost(hosts.config(b), self), () => removeLink(hosts.config(b))])
      await expect(attempt()).rejects.toThrow('was not written by 2server');
    expect(await hosts.exec(b, 'cat /etc/wireguard/two0.conf; ls /etc/wireguard')).toBe('[Interface]\nListenPort = 1\ntwo0.conf\n');
  });
});
