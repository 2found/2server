import { quote } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import type { MoveUnit } from '../../extensions/domain/move';
import { replicaNames } from '../domain/replicas';
import type { App } from '../domain/schema';
import { volumeName,type Color } from '../domain/workload';
import { composeMoveScripts,readyLoop,type AdoptedMove } from '../infrastructure/compose-move';
import { appLock,probe } from '../infrastructure/runtime';
import { linkScript } from '../infrastructure/isolation';
import { linkRecord } from './isolation';
import { containerRunScript } from '../infrastructure/workload';

// What the old VM serves right now: the release behind `current`, not the
// config, which may be ahead of the last deploy.
export interface LiveApp { app: App; color: Color; release: string }

// An adopted App starts from its saved template, on the external networks and
// volumes that template names. As for a native App, only the serving generation
// is recreated; both colours' volumes move.
export function adoptedMoveUnit(c: Config, o: AdoptedMove & {image: string; volumes: string[]}): MoveUnit {
  return {
    name: o.app.name, kind: 'app', start: 'after-open', paths: [`/opt/2server/apps/${o.app.name}`], volumes: o.volumes, timers: [],
    images: [{ref: o.image, local: false}],
    scripts: composeMoveScripts(c, o),
  };
}

// The new VM starts the same colour from the copied release, so the copied edge
// snippet already names its containers. The parked generation is not recreated
// and `previous` goes: rollback history restarts.
export function appMoveUnit(c: Config, live: LiveApp): MoveUnit {
  const {app: a, color, release} = live, root = `/opt/2server/apps/${a.name}`;
  const names = replicaNames(c, a, color);
  const list = names.map(quote).join(' ');
  const mine = `ids=$(docker ps -aq --filter ${quote(`label=io.2server.owner=${c.name}`)} --filter ${quote(`label=io.2server.app=${a.name}`)})`;
  const create = names.map((name, i) => {
    const volumes = a.volumeMounts.map(m => ({...m, volume: volumeName(c, a, m.name, color) + (i ? `-${i + 1}` : '')}));
    return `if [ "$(docker inspect -f '{{.State.Running}}' ${quote(name)} 2>/dev/null || true)" != true ]; then
docker rm -f ${quote(name)} >/dev/null 2>&1 || true
${volumes.map(v => `docker volume inspect ${quote(v.volume)} >/dev/null`).join('\n')}
${containerRunScript(c, a, {name: quote(name), color: quote(color), release,
    volumes: volumes.map(v => `--mount ${quote(`type=volume,src=${v.volume},dst=${v.mountPath}${v.readOnly ? ',readonly' : ''}`)}`).join(' ')})}
fi`;
  }).join('\n');
  // The network of an isolated App is made again, with its links, under the App lock.
  const links = a.isolated && names.length ? linkRecord(c, a) : undefined;
  const created = links ? `(
${appLock(a)}
root=${quote(root)}
${linkScript(a, links, quote(color))}
${create}
rm -f "$root/pending"
)` : create;
  return {
    name: a.name, kind: 'app', start: 'after-open', paths: [root], volumes: [], timers: [],
    images: names.length ? [{ref: a.image, local: false}] : [],
    scripts: {
      // Containers of releases before ownership labels are found by name.
      stop: `${mine}
for n in ${list}; do if docker inspect "$n" >/dev/null 2>&1; then ids="$ids $n"; fi; done
if [ -n "\${ids// }" ]; then
  docker update --restart=no $ids >/dev/null
  docker stop -t ${a.stopTimeoutSeconds} $ids >/dev/null
fi`,
      // The parked generation gets its restart policy back but stays stopped.
      resume: `${mine}
if [ -n "$ids" ]; then docker update --restart=unless-stopped $ids >/dev/null; fi
for n in ${list}; do
  docker update --restart=unless-stopped "$n" >/dev/null
  docker start "$n" >/dev/null
done`,
      start: `test "$(cat ${quote(`${root}/current`)})" = ${quote(color)}
${created}
if [ -f /opt/2server/security/metadata-firewall.py ]; then python3 /opt/2server/security/metadata-firewall.py; fi
rm -f ${quote(`${root}/previous`)}`,
      verify: `for new in ${list}; do
${readyLoop(probe(c, a, '$new', true), a.progressDeadlineSeconds, a.name)}
done`,
    },
  };
}
