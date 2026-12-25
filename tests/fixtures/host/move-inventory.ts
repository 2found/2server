// The units of the test server: one App with a named volume, the postgres and
// redis template Apps. Scripts use the paths and project names the product writes.
import { instanceEnv, volumeName } from '../../../src/modules/apps/domain/workload';
import type { Config } from '../../../src/modules/config/application/config';
import type { MoveInventory, MoveUnit } from '../../../src/modules/extensions/domain/move';
import { remote } from '../../../src/shared/infrastructure/process';

// Polls until `check` passes; a unit script must not report an engine that is not ready.
const until = (check: string) => `for i in $(seq 1 300); do if ${check}; then break; fi; [ "$i" != 300 ]; sleep 0.3; done`;
const healthy = (name: string) => until(`[ "$(docker inspect -f '{{.State.Health.Status}}' ${name})" = healthy ]`);

function engine(c: Config, name: 'postgres' | 'redis', probe: string, more: Partial<MoveUnit['scripts']> = {}, before = '', after = ''): MoveUnit {
  const container = `two-${c.name}-${name}`, root = `/opt/2server/extensions/${name}`;
  const spec = c.extensionApps[name]!.spec as { image: string };
  return { name, kind: 'template', start: 'before-open', paths: [root, `/opt/2server/data/${name}`], volumes: [], timers: [],
    images: [{ ref: spec.image, local: false }],
    scripts: {
      stop: `docker stop -t 60 ${container} >/dev/null`,
      resume: `docker start ${container} >/dev/null\n${healthy(container)}`,
      start: `${before}
docker compose -p ${container} -f "$(readlink -f ${root}/current)/compose.json" up -d --wait --wait-timeout 150 >/dev/null 2>&1
${after}`,
      verify: `${healthy(container)}\n${probe}`,
      ...more,
    } };
}

function postgres(c: Config): MoveUnit {
  const container = `two-${c.name}-postgres`, data = '/opt/2server/data/postgres';
  const sql = (query: string) => `docker exec ${container} psql -X -U two_admin -d app -v ON_ERROR_STOP=1 -Atc "${query}"`;
  const unit = engine(c, 'postgres', `[ "$(${sql('select 1')})" = 1 ]`, {
    settle: `${sql('checkpoint')} >/dev/null`,
    facts: sql('select system_identifier from pg_control_system()'),
    // Only a standby is promoted, so a repeated `open` is harmless.
    open: `${healthy(container)}
if [ "$(${sql('select pg_is_in_recovery()')})" = t ]; then ${sql('select pg_promote(true, 60)')} >/dev/null; fi
[ "$(${sql('select pg_is_in_recovery()')})" = f ]`,
  },
  // It starts as a standby: read-only until `open` promotes it.
  `if [ "$(docker inspect -f '{{.State.Running}}' ${container} 2>/dev/null)" != true ]; then
  version=$(find ${data} -maxdepth 3 -name PG_VERSION | head -n 1)
  [ -n "$version" ]
  touch "$(dirname "$version")/standby.signal"
  chown --reference="$version" "$(dirname "$version")/standby.signal"
fi`,
  // Unit files only; the move enables timers at `open`.
  `install -m 644 /opt/2server/extensions/postgres/current/metrics.service /etc/systemd/system/${container}-metrics.service
install -m 644 /opt/2server/extensions/postgres/current/metrics.timer /etc/systemd/system/${container}-metrics.timer
systemctl daemon-reload`);
  return { ...unit, timers: [`${container}-metrics`] };
}

const redis = (c: Config): MoveUnit => engine(c, 'redis',
  `docker exec two-${c.name}-redis sh -ec 'export REDISCLI_AUTH=$(cat /run/secrets/redis-password); redis-cli ping | grep -qx PONG'`);

async function app(c: Config): Promise<MoveUnit> {
  const a = c.apps.find(x => x.name === 'api')!;
  const color = (await remote(c, 'cat /opt/2server/apps/api/current')).trim() as 'blue' | 'green';
  const name = `two-${c.name}-api-${color}`, volume = volumeName(c, a, 'data', color);
  const quote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;
  const extra = Object.entries(instanceEnv(a, color)).map(([k, v]) => `-e ${quote(`${k}=${v}`)}`).join(' ');
  const ready = until(`curl -fs --max-time 3 -o /dev/null "http://$(docker inspect -f '{{with index .NetworkSettings.Networks "${c.edge.network}"}}{{.IPAddress}}{{end}}' ${name}):${a.port}${a.healthPath}"`);
  return { name: 'api', kind: 'app', start: 'after-open', paths: [], volumes: [volume], timers: [], images: [{ ref: a.image, local: false }],
    scripts: {
      stop: `docker stop -t ${a.stopTimeoutSeconds} ${name} >/dev/null`,
      resume: `docker start ${name} >/dev/null\n${ready}`,
      start: `root=/opt/2server/apps/api
release=$(cat "$root/${color}.release")
docker inspect ${name} >/dev/null 2>&1 || docker run -d --name ${name} --restart unless-stopped --init --stop-timeout ${a.stopTimeoutSeconds} \\
  --network ${c.edge.network} --label io.2server.owner=${c.name} --label io.2server.app=api --label io.2server.generation=${color} \\
  --memory ${a.memoryMb}m --cpus ${a.cpus} --pids-limit 256 --security-opt no-new-privileges:true --cap-drop ALL ${extra} \\
  --mount type=volume,src=${volume},dst=${a.volumeMounts[0]!.mountPath} --env-file "$root/releases/$release/app.env" \\
  ${quote(a.image)} ${(a.command ?? []).map(quote).join(' ')} >/dev/null
docker start ${name} >/dev/null
${ready}`,
      verify: ready,
    } };
}

export async function testInventory(from: Config): Promise<MoveInventory> {
  // Dependency order: engines first, the App last.
  return { units: [postgres(from), redis(from), await app(from)], blockers: [], notes: [] };
}
