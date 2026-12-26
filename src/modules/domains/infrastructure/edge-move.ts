// The shell of a master move for an existing edge: a Caddy that the operator
// runs with their own Compose project.
import { quote } from '../../../shared/infrastructure/process';

export const overrideFile = '/opt/2server/edge.override.json';
const label = (name: string) => `{{.Label "com.docker.compose.project.${name}"}}`;

export const ensureNetwork = (name: string) => `docker network inspect ${quote(name)} >/dev/null 2>&1 || docker network create ${quote(name)} >/dev/null`;
// A file named by `include` or `extends` that is absolute or above its directory.
const outsideInclude = String.raw`FNR==1{block=0} /^[^[:space:]#-]/{block=/^include:/} (block || /extends:|^[[:space:]]*file:/) && /(\.\.\/|[[:space:]"\047[{]\/)[^[:space:]]*\.ya?ml/{found=1} END{exit !found}`;

// Each line of output is one JSON object; the caller merges them. Only paths,
// names and the override 2server wrote itself leave the VM.
export function edgeReadScript(container: string): string {
  return `for f in /opt/2server/edge/current/sites/*.caddy; do if [ -f "$f" ]; then basename "$f" .caddy; fi; done | jq -R . | jq -s '{sites: .}'
if [ -f ${overrideFile} ]; then jq -Rs '{override: .}' ${overrideFile}; fi
{ docker network ls -q | xargs -r docker network inspect 2>/dev/null || true; } | jq -s '{networks: (add // [] | map({name: .Name, driver: .Driver, project: ((.Labels // {})["com.docker.compose.project"] // ""), app: ((.Labels // {})["io.2server.app-network"] // "")}))}'
project=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' ${quote(container)} 2>/dev/null || true)
if [ -n "$project" ]; then
  docker ps -aq --filter "label=com.docker.compose.project=$project" | xargs -r docker inspect -f '{{.Name}} {{.Config.Image}} {{.Image}}' |
  while read -r name ref id; do
    if [ "$(docker image inspect -f '{{.Id}}' "$ref" 2>/dev/null || true)" != "$id" ]; then echo "\${name#/}"; fi
  done | jq -R . | jq -s '{stale: .}'
  docker ps -a --filter "label=com.docker.compose.project=$project" --format $'${label('working_dir')}\\x1f${label('config_files')}\\x1f${label('environment_file')}' | sort -u |
  while IFS=$'\\x1f' read -r dir files envs; do
    args=(--project-directory "$dir" -p "$project")
    IFS=, read -ra sources <<< "$files"; for f in "\${sources[@]}"; do args+=(-f "$f"); done
    outside=false; if awk ${quote(outsideInclude)} "\${sources[@]}" 2>/dev/null; then outside=true; fi
    if [ -n "$envs" ]; then IFS=, read -ra list <<< "$envs"; for f in "\${list[@]}"; do args+=(--env-file "$f"); done; fi
    read_config() { docker compose "\${args[@]}" config --format json "$@" 2>/dev/null; }
    # A Compose without the flag folds env files into the environment, and their paths are lost.
    if out=$(read_config --no-env-resolution) || { ! grep -qs env_file "\${sources[@]}" && out=$(read_config); }; then
      jq -c --arg dir "$dir" --argjson outside "$outside" '{dir: $dir, outside: $outside, envFiles: [.services[]?.env_file[]? | if type == "object" then .path else . end]}' <<< "$out"
    else jq -nc --arg dir "$dir" '{dir: $dir, unreadable: true}'; fi
  done
fi | jq -s '{composeChecks: .}'`;
}

export interface ComposeGroup { project: string; dir: string; files: string[]; envFiles: string[]; services: string[] }
export interface EdgeMember { name: string; restart: string; networks: string[] }

const up = (g: ComposeGroup) => `docker compose --project-directory ${quote(g.dir)} -p ${quote(g.project)} ${[
  ...g.files.map(f => `-f ${quote(f)}`), ...g.envFiles.map(f => `--env-file ${quote(f)}`),
].join(' ')} up -d --no-deps --no-build --pull never --force-recreate ${g.services.map(quote).join(' ')} >/dev/null`;

// Recreated, because a container left by an earlier try would keep reading the
// replaced files. External networks first; one connected by hand is joined again.
export function composeStartScript(o: {groups: ComposeGroup[]; members: EdgeMember[]; external: string[]; override?: string}): string {
  return [
    ...o.external.map(ensureNetwork),
    ...(o.override === undefined ? [] : [`mkdir -p /opt/2server\nprintf '%s' ${quote(o.override)} > ${overrideFile}`]),
    ...o.groups.map(up),
    ...o.members.flatMap(m => m.networks.map(n => `if docker network inspect ${quote(n)} >/dev/null 2>&1; then
  docker inspect -f '{{json .NetworkSettings.Networks}}' ${quote(m.name)} | jq -e --arg n ${quote(n)} 'has($n)' >/dev/null || docker network connect ${quote(n)} ${quote(m.name)}
fi`)),
  ].join('\n');
}
export const stopScript = (members: EdgeMember[]) => members.map(m => `if docker inspect ${quote(m.name)} >/dev/null 2>&1; then
  docker update --restart=no ${quote(m.name)} >/dev/null
  docker stop ${quote(m.name)} >/dev/null
fi`).join('\n');
export const resumeScript = (members: EdgeMember[]) => members.map(m => `docker update --restart=${quote(m.restart)} ${quote(m.name)} >/dev/null
docker start ${quote(m.name)} >/dev/null`).join('\n');
export const verifyScript = (members: EdgeMember[]) => `for n in ${members.map(m => quote(m.name)).join(' ')}; do
  deadline=$((SECONDS + 120))
  until [ "$(docker inspect -f '{{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{else}}healthy{{end}}' "$n" 2>/dev/null || true)" = 'true healthy' ]; do
    [ "$SECONDS" -lt "$deadline" ] || { echo "$n is not running and healthy" >&2; exit 1; }
    sleep 2
  done
done`;
