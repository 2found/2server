import { quote } from '../../../shared/infrastructure/process';
import { quotedMark } from '../../../shared/infrastructure/redact';
import { type Config } from '../../config/application/config';
import { type App } from '../domain/schema';
import { containerHealth,instanceEnv,type Color } from "../domain/workload";
import { appNetwork } from './isolation';

export function desiredService(c:Config,a:App,color:Color,env:Record<string,string>) {
 const p=a.compose!;
 return {
  container_name:p.containers[color],image:a.image,environment:{...env,...instanceEnv(a,color)},
  init:true,restart:'unless-stopped',networks:{[c.edge.network]:{}},
  mem_limit:`${a.memoryMb}m`,cpus:a.cpus,stop_grace_period:`${a.stopTimeoutSeconds}s`,
  pids_limit:256,security_opt:['no-new-privileges:true'],cap_drop:['ALL'],cap_add:a.capabilities,
  logging:{driver:'json-file',options:{'max-size':'10m','max-file':'3'}},
  labels:{...a.labels,'io.2server.owner':c.name,'io.2server.app':a.name,'io.2server.generation':color,'io.2server.runtime':'compose','io.2server.cloud-metadata':(a.labels['cloud-metadata']==='allow')?'allow':'deny'},
  ...(a.command!==undefined?{command:a.command}:{}),
  ...(a.healthCheck?{healthcheck:containerHealth(a)}:{}),
  volumes:a.volumeMounts.map(m=>({type:'volume',source:`claim-${m.name}-${color}`,target:m.mountPath,read_only:m.readOnly})),
 };
}
// Refuse to silently attach a foreign volume when creating a new claim. Existing
// adopted bindings are checked for existence, never auto-created if lost.
export function ensureVolume(c:Config,a:App,name:string,adopted:boolean):string {
 if(adopted)return `docker volume inspect ${quote(name)} >/dev/null`;
 return `if docker volume inspect ${quote(name)} >/dev/null 2>&1; then
 test "$(docker volume inspect -f '{{index .Labels "io.2server.owner"}}' ${quote(name)})" = ${quote(c.name)}
 test "$(docker volume inspect -f '{{index .Labels "io.2server.app"}}' ${quote(name)})" = ${quote(a.name)}
else
 docker volume create --label io.2server.owner=${quote(c.name)} --label io.2server.app=${quote(a.name)} ${quote(name)} >/dev/null
fi`;
}
// The `docker run` of one native App container, used by a deploy and by a master
// move. `name`, `color`, `volumes` and `envFile` are shell words; `publish` adds
// `-p` ports; `create` leaves the container stopped.
export function containerRunScript(c:Config,a:App,o:{name:string;color:string;release:string;volumes:string;publish?:string[];envFile?:string;create?:boolean}):string {
  const root=`/opt/2server/apps/${a.name}`,health=a.healthCheck;
  const healthFlags=health?`--health-cmd ${quote(health.command.map(quote).join(' '))} --health-interval ${health.intervalSeconds}s --health-timeout ${health.timeoutSeconds}s --health-start-period ${health.startPeriodSeconds}s --health-retries ${health.failureThreshold}`:'';
  return `docker ${o.create?'create':'run -d'} --name ${o.name} --restart unless-stopped --init --stop-timeout ${a.stopTimeoutSeconds} --network ${quote(appNetwork(c,a))} ${(o.publish??[]).map(p=>`-p ${quote(p)} `).join('')}\
    --label io.2server.owner=${c.name} --label io.2server.app=${a.name} --label io.2server.generation=${o.color} \
    --label io.2server.cloud-metadata=${(a.labels['cloud-metadata']==='allow')?'allow':'deny'} \
    --memory ${a.memoryMb}m --cpus ${a.cpus} --pids-limit 256 --security-opt no-new-privileges:true --cap-drop ALL \
    --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \
    ${healthFlags} ${a.capabilities.map(v=>`--cap-add ${quote(v)}`).join(' ')} ${Object.entries(a.labels).map(([k,v])=>`--label ${quote(`${k}=${v}`)}`).join(' ')} ${o.volumes} --env-file ${o.envFile??`${root}/releases/${o.release}/app.env`} ${quote(a.image)} ${(a.command ?? []).map(quote).join(" ")} >/dev/null`;
}

// Why a candidate is not ready, before it is removed: its state and last lines.
// Each line is marked, so a caller that reads stdout can tell it from an answer.
// A line about a password, token or secret is only counted: the App may log a
// value that was never given to 2server, which redaction cannot know.
// Never cut a line here: half a secret is no longer recognised. An overlong one
// is left out, and `failureTail` shortens the marked lines after redaction.
export const candidateMark = quotedMark;
export function candidateReport(variable: string): string {
  return `{ docker inspect -f 'container {{.State.Status}}, exit code {{.State.ExitCode}}{{if .State.OOMKilled}}, out of memory{{end}}, restarts {{.RestartCount}}' "${variable}"
    docker logs --tail 12 "${variable}" 2>&1 | awk 'tolower($0) ~ /password|passwd|passphrase|_pass|pwd|secret|token|credential|cookie|(api|access|signing)[ _-]?key|authorization|bearer/ { hidden++; next }
      length($0) > 4000 { print "(a line of " length($0) " characters is left out)"; next }
      { print }
      END { if (hidden) print hidden " log line" (hidden > 1 ? "s" : "") " mentioning a password, token or secret not shown. The failed container is removed; to read the full log, run the image with the same settings elsewhere." }'; } 2>/dev/null | sed 's/^/${candidateMark}/' || true`;
}
