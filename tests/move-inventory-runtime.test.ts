import { expect, test } from 'bun:test';
import { appSchema } from '../src/modules/apps/domain/schema';
import { deployScript } from '../src/modules/apps/infrastructure/runtime';
import { configSchema, type Config } from '../src/modules/config/application/config';
import { extensionByName, extensionFor } from '../src/modules/extensions/application/registry';
import { extensionProject, statefulFiles } from '../src/modules/extensions/application/stateful';
import type { MoveUnit } from '../src/modules/extensions/domain/move';
import { monitoringFiles } from '../src/modules/extensions/infrastructure/templates/monitoring/hooks';
import { inventoryOperations, moveInventory } from '../src/modules/move/application/inventory';
import { run } from '../src/shared/infrastructure/process';

const integration = process.env.DOCKER_TESTS === '1' ? test : test.skip;
const secrets = { L24_PG: 'pg-app-password-123456789', L24_PG_ADMIN: 'pg-admin-password-123456789', L24_PG_MIGRATION: 'pg-migration-password-123456789',
  L24_REDIS: 'redis-password-123456789012', L24_NATS: 'nats-token-1234567890123456', L24_MEILI: 'meili-master-key-1234567890123456' };

// run() hides output by design; a failing fixture script needs it.
async function output(argv: string[], input?: string): Promise<string> {
  const p = Bun.spawn(argv, { stdin: input === undefined ? 'ignore' : new Blob([input]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${argv.slice(0, 4).join(' ')} exit ${code}\n${input?.slice(0, 2000) ?? ''}\n---\n${out.slice(-2000)}\n${err.slice(-4000)}`);
  return out.trim();
}

// Both VMs are the same directory of one scratch volume, one after the other: the
// scripts see identical paths, as two real servers would. The volume's mountpoint
// is the daemon's own path, so bind mounts resolve to the same files.
integration('stop, copy and start: Postgres, Redis, NATS, Meilisearch, monitoring and a volume App', async () => {
  const name = `l24-${crypto.randomUUID().slice(0, 6)}`, network = `two-${name}`, helper = `${name}-host`, disk = `${name}-disk`, image = `two-${name}-helper`;
  Object.assign(process.env, secrets);
  const real = inventoryOperations.remote;
  let base = '';
  const mine = (kind: 'ps' | 'volume') => output(kind === 'ps' ? ['docker', 'ps', '-a', '--format', '{{.Names}}'] : ['docker', 'volume', 'ls', '-q'])
    .then(list => list.split('\n').filter(n => n.startsWith(`two-${name}`) || n.startsWith(`${name}-`)));
  const removeContainers = async () => {
    const names = (await mine('ps')).filter(n => n !== helper);
    if (names.length) await output(['docker', 'rm', '-f', '-v', ...names]);
  };
  const host = (script: string) => output(['docker', 'exec', '-i', helper, 'bash', '-se'], script);
  const rewrite = (text: string) => text.replaceAll('/opt/2server', `${base}/host/opt/2server`).replaceAll('/etc/systemd/system', `${base}/host/etc/systemd/system`);
  const sh = (script: string) => host(`set -Eeuo pipefail\n${rewrite(script)}`);
  const write = async (path: string, content: string) =>
    sh(`mkdir -p "$(dirname '${path}')"; printf %s '${Buffer.from(rewrite(content)).toString('base64')}' | base64 -d > '${path}'`);
  try {
    await output(['docker', 'build', '-q', '-t', image, '-'], 'FROM docker:28-cli\nRUN apk add --no-cache bash jq coreutils curl findutils util-linux\n');
    await output(['docker', 'volume', 'create', disk]);
    base = await output(['docker', 'volume', 'inspect', '-f', '{{.Mountpoint}}', disk]);
    await output(['docker', 'run', '-d', '--name', helper, '--network', 'host', '-v', '/var/run/docker.sock:/var/run/docker.sock', '-v', `${disk}:${base}`, image, 'sleep', '3600']);
    // No systemd or kernel settings in the helper: record what would be asked.
    await host(`printf '#!/bin/sh\\necho "$@" >> /tmp/systemctl.log\\n' > /usr/local/bin/systemctl
printf '#!/bin/sh\\nexit 0\\n' > /usr/local/bin/sysctl
chmod +x /usr/local/bin/systemctl /usr/local/bin/sysctl; mkdir -p /etc/sysctl.d`);
    await output(['docker', 'network', 'create', network]);
    await output(['docker', 'pull', '-q', 'caddy:2.10.2-alpine']);
    const digest = await output(['docker', 'image', 'inspect', '-f', '{{index .RepoDigests 0}}', 'caddy:2.10.2-alpine']);
    const api = appSchema.parse({ name: 'api', image: digest, port: 8080, healthPath: '/', memoryMb: 128, cpus: 0.5, drainSeconds: 0,
      command: ['caddy', 'respond', '--listen', ':8080', 'ok'], capabilities: ['NET_BIND_SERVICE'], volumeMounts: [{ name: 'uploads', mountPath: '/uploads' }] });
    const config = configSchema.parse({
      version: 1, name, ssh: { kind: 'ssh', host: 'old.invalid', user: 'root' },
      edge: { mode: 'managed', network, container: `${name}-caddy` }, apps: [api],
      domains: [{ name: 'web', zone: 'example.test', hosts: ['example.test'], upstream: { kind: 'import', name: 'up_two_api' } }],
      extensions: {
        postgres: { passwordEnv: 'L24_PG', adminPasswordEnv: 'L24_PG_ADMIN', migrationPasswordEnv: 'L24_PG_MIGRATION', statementStats: {} },
        redis: { passwordEnv: 'L24_REDIS' }, nats: { tokenEnv: 'L24_NATS', jetstream: true }, meilisearch: { masterKeyEnv: 'L24_MEILI', memoryMb: 512, indexingMemoryMb: 128 },
      },
      extensionApps: { mon: { template: 'monitoring', spec: { zone: 'example.test', hostname: 'monitor.example.test' } } },
    });
    const to = { ...config, ssh: { ...config.ssh, host: 'new.invalid' } as Config['ssh'] };

    // The old server, built the way a deploy leaves it.
    await write('/opt/2server/edge/owner', `${name}\n`);
    await write('/opt/2server/edge/current/sites/web.caddy', 'http://example.test {\n  import up_two_api\n}\n');
    await write('/opt/2server/runtime/Caddyfile', 'import /etc/2server/apps/*.caddy\nimport /etc/2server/current/sites/*.caddy\nhttp://hand.example.test {\n  respond hand\n}\n');
    await write('/opt/2server/edge/apps/api.caddy', '(up_two_api) {\n  respond starting\n}\n');
    const startEdge = () => sh(`docker run -d --name ${name}-caddy --network ${network} -v /opt/2server/edge:/etc/2server:ro -v /opt/2server/runtime:/etc/caddy:ro caddy:2.10.2-alpine >/dev/null
sleep 1`);
    await startEdge();
    for (const service of ['postgres', 'redis', 'nats', 'meilisearch']) {
      const ext = extensionByName(service)!, project = extensionProject(config, service);
      const root = `/opt/2server/extensions/${service}`, release = `${root}/releases/r1`, data = `/opt/2server/data/${service}`;
      for (const [file, content] of Object.entries(await statefulFiles(config, ext))) await write(`${release}/${file}`, content);
      await sh(`mkdir -p ${data}; echo ${name}:${service} > ${data}/.2server-owner
${ext.stateful!.prepareHost?.(config) ?? ''}
cd ${root}
${ext.stateful!.prepareRelease?.(config, release) ?? ''}
ln -s ${release} current
docker compose -p ${project} -f ${release}/compose.json up -d --wait --wait-timeout 180 >/dev/null`);
    }
    const metrics = `${name}-postgres-metrics`;
    await write(`/etc/systemd/system/two-${metrics}.timer`, '[Timer]\nOnBootSec=30s\n');
    await write(`/etc/systemd/system/two-${metrics}.service`, '[Service]\nType=oneshot\n');
    const bound = extensionFor(config, 'mon')!.context!(config), monitoring = `two-${name}-mon`;
    // Docker Desktop's VM does not share `/`, so node-exporter's rslave mount only works on a real Linux host.
    for (const [file, content] of Object.entries(monitoringFiles(bound))) await write(`/opt/2server/extensions/mon/${file}`, content.replace('/:/host:ro,rslave', '/:/host:ro'));
    await write(`/etc/systemd/system/${monitoring}-runtime-metrics.timer`, '[Timer]\nOnBootSec=30s\n');
    await write(`/etc/systemd/system/${monitoring}-runtime-metrics.service`, '[Service]\nType=oneshot\n');
    await sh(`mkdir -p /opt/2server/metrics
chmod 644 /opt/2server/extensions/mon/prometheus.yml /opt/2server/extensions/mon/alerts.yml
docker compose -p ${monitoring} -f /opt/2server/extensions/mon/compose.json up -d --wait --wait-timeout 180 >/dev/null`);
    await write('/opt/2server/apps/api/releases/r1/app.json', JSON.stringify(api));
    await write('/opt/2server/apps/api/releases/r1/app.env', 'A=1\n');
    await sh(deployScript(config, api, 'r1'));

    // Data each engine has to still have afterwards.
    const pg = extensionProject(config, 'postgres'), redis = extensionProject(config, 'redis');
    const psql = (query: string) => sh(`docker exec --user postgres ${pg} psql -X -U two_admin -d app -v ON_ERROR_STOP=1 -At -c "${query}"`);
    await psql('create table t(i int); insert into t select generate_series(1,1000)');
    const redisCli = (args: string) => sh(`docker exec ${redis} sh -c 'REDISCLI_AUTH=$(cat /run/secrets/redis-password) redis-cli ${args}'`);
    await redisCli('set kept value');
    const ip = (container: string) => `$(docker inspect -f '{{(index .NetworkSettings.Networks "${network}").IPAddress}}' ${container})`;
    const stream = JSON.stringify({ name: 'ORDERS', subjects: ['orders.>'], storage: 'file' });
    await sh(`exec 3<>/dev/tcp/${ip(extensionProject(config, 'nats'))}/4222
printf 'CONNECT {"auth_token":"${secrets.L24_NATS}","verbose":false}\\r\\nSUB _INBOX.x 1\\r\\nPUB $JS.API.STREAM.CREATE.ORDERS _INBOX.x ${stream.length}\\r\\n%s\\r\\n' '${stream}' >&3
reply=$(timeout 3 cat <&3 || true)
grep -q '"ORDERS"' <<<"$reply"`);
    const meili = `http://${ip(extensionProject(config, 'meilisearch'))}:7700`;
    await sh(`curl -sf -X POST "${meili}/indexes/books/documents?primaryKey=id" -H 'Authorization: Bearer ${secrets.L24_MEILI}' -H 'Content-Type: application/json' -d '[{"id":1},{"id":2}]' >/dev/null`);
    await sh('docker exec two-' + name + '-api-blue sh -c "echo uploaded > /uploads/file"');

    inventoryOperations.remote = async (_c, script) => (await host(rewrite(script))).replaceAll(`${base}/host`, '');
    const inventory = await moveInventory(config, to, []);
    const units = inventory.units, named = (n: string) => units.find(u => u.name === n)!;
    expect(units.map(u => u.name)).toEqual(['postgres', 'redis', 'meilisearch', 'nats', 'mon', 'api']);
    // Other workloads may share this machine: only what this test made counts.
    expect(inventory.blockers.filter(b => b.subject.includes(name) || b.code === 'unmanaged-host' || b.code === 'volume-driver').map(b => b.subject))
      .toEqual([`container:${helper}`, 'host:hand.example.test']); // the helper itself is unmanaged
    expect(named('mon').volumes.sort()).toEqual([`${monitoring}_metrics`]);
    expect(named('mon').timers).toEqual([`${monitoring}-runtime-metrics.timer`]);
    expect(named('postgres').timers).toEqual([`two-${metrics}.timer`]);
    expect(named('api').volumes).toEqual([`two-${name}-api-uploads-blue`]);
    expect(named('nats').images).toEqual([{ ref: 'nats:2.11-alpine', local: false }]);
    const each = async (list: MoveUnit[], script: keyof MoveUnit['scripts']) => {
      const out: Record<string, string> = {};
      for (const unit of list) if (unit.scripts[script]) out[unit.name] = await sh(unit.scripts[script]!);
      return out;
    };
    const running = async () => (await mine('ps')).length
      ? (await output(['docker', 'ps', '--format', '{{.Names}}'])).split('\n').filter(n => n.startsWith(`two-${name}`)).length : 0;

    await each(units, 'settle');
    const facts = await each(units, 'facts');
    expect(facts.postgres).toContain('database app');
    expect(facts.nats).toBe('stream $G/ORDERS');
    expect(facts.meilisearch).toBe('index books documents 2');
    const up = await running();
    // Stop twice, come back on the old server (a rollback), then stop for good.
    await each([...units].reverse(), 'stop');
    await each([...units].reverse(), 'stop');
    expect(await running()).toBe(0);
    await each(units, 'resume');
    await each(units, 'verify');
    expect(await running()).toBe(up);
    await each([...units].reverse(), 'stop');

    // The final pass: only what the inventory lists, plus the edge the engine always copies.
    const volumes = units.flatMap(u => u.volumes);
    for (const path of [...units.flatMap(u => u.paths), '/opt/2server/edge', '/opt/2server/runtime'])
      await host(`mkdir -p "$(dirname '${base}/new${path}')"; test -e '${base}/new${path}' || cp -a '${base}/host${path}' '${base}/new${path}'`);
    const labels: Record<string, string[]> = {};
    for (const volume of volumes) {
      labels[volume] = Object.entries(JSON.parse(await output(['docker', 'volume', 'inspect', '-f', '{{json .Labels}}', volume])) as Record<string, string>)
        .flatMap(([k, v]) => ['--label', `${k}=${v}`]);
      await output(['docker', 'run', '--rm', '-v', `${volume}:/from:ro`, '-v', `${disk}:${base}`, image, 'sh', '-c', `mkdir -p ${base}/volumes && cp -a /from ${base}/volumes/${volume}`]);
    }
    await removeContainers();
    const all = (await mine('volume')).filter(v => v !== disk);
    await output(['docker', 'volume', 'rm', ...all]);
    for (const volume of volumes) {
      await output(['docker', 'volume', 'create', ...labels[volume], volume]);
      await output(['docker', 'run', '--rm', '-v', `${volume}:/to`, '-v', `${disk}:${base}`, image, 'sh', '-c', `cp -a ${base}/volumes/${volume}/. /to/`]);
    }
    await host(`mv ${base}/host ${base}/old; mv ${base}/new ${base}/host; mkdir -p ${base}/host/etc/systemd/system ${base}/host/opt/2server/metrics; : > /tmp/systemctl.log`);
    await startEdge();

    const early = units.filter(u => u.start === 'before-open'), late = units.filter(u => u.start === 'after-open');
    await each(early, 'start');
    await each(early, 'start'); // a rerun must change nothing
    expect(await psql('select pg_is_in_recovery(), count(*) from t')).toBe('t|1000');
    await expect(psql('insert into t values (0)')).rejects.toThrow('read-only transaction');
    const moved = await each(early, 'facts');
    for (const unit of Object.keys(moved)) expect(moved[unit], unit).toBe(facts[unit]);
    expect(await host('cat /tmp/systemctl.log')).not.toContain('enable');

    await each(early, 'open');
    await each(early, 'open');
    await each(late, 'start');
    await each(late, 'start');
    await each(units, 'verify');
    await psql('insert into t values (2001)');
    await psql('checkpoint');
    expect(await psql('select count(*), (select timeline_id from pg_control_checkpoint()) from t')).toBe('1001|2');
    // The extra recovery settings live beside the bundle, which stays as copied.
    expect(await host(`jq -r '.services[].command | join(" ")' ${base}/host/opt/2server/extensions/postgres/releases/r1/move.json`)).toContain('recovery_target_timeline=current');
    expect(await redisCli('get kept')).toBe('value');
    expect((await each([named('nats'), named('meilisearch')], 'facts'))).toEqual({ nats: facts.nats, meilisearch: facts.meilisearch });
    expect(await sh(`docker exec two-${name}-api-blue cat /uploads/file`)).toBe('uploaded');
    expect(await sh(`curl -sf http://${ip(`two-${name}-api-blue`)}:8080/`)).toBe('ok');
    const enabled = await host('cat /tmp/systemctl.log');
    expect(enabled).toContain(`enable --now two-${metrics}.timer`);
    expect(enabled).toContain(`enable --now ${monitoring}-runtime-metrics.timer`);
  } finally {
    inventoryOperations.remote = real;
    for (const key of Object.keys(secrets)) delete process.env[key];
    await removeContainers().catch(() => {});
    await output(['docker', 'rm', '-f', '-v', helper]).catch(() => {});
    for (const volume of await mine('volume').catch(() => [])) await run(['docker', 'volume', 'rm', volume]).catch(() => {});
    for (const left of [network, `two-${name}-mon_two_monitoring`]) await run(['docker', 'network', 'rm', left]).catch(() => {});
    await run(['docker', 'rmi', image]).catch(() => {});
  }
}, 900_000);
