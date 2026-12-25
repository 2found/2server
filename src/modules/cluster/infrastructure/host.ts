// Shell scripts of the node commands. Each worker script runs under nodeGuard;
// values travel inside the script, which is read from stdin, never in argv.
import { quote } from '../../../shared/infrastructure/process';

const owned = (server: string) => `docker ps -aq --filter ${quote(`label=io.2server.owner=${server}`)}`;
const file = '/opt/2server/node.json';
const logins = '/root/.docker/config.json';
// Registry hosts this server copied to a worker, so removal takes them back.
const copied = '/opt/2server/registry-logins';
// Containers a move stopped on this worker: not started again yet, and started on
// the new master but kept until `move finish`, so a rollback can put them back.
const stopped = '/opt/2server/move-stopped', started = '/opt/2server/move-started';
// Grouped so bash has read the whole script before a command can eat the rest of stdin.
export const script = (body: string, guard = '') => `set -euo pipefail\n{\n${guard}\n${body}\n} </dev/null\n`;

// Runs before Docker or jq may be installed.
export const factsScript = script(`. /etc/os-release
echo "os=$ID-$VERSION_ID"
echo "osName=\${NAME%% *} $VERSION_ID"
echo "owner=$(cat /opt/2server/edge/owner 2>/dev/null || true)"
echo "node=$(tr -d '\\n' < ${file} 2>/dev/null || true)"
echo "control=$([ -e /opt/2server/control/current ] && echo yes || true)"`);

export const writeNodeScript = (identity: {cluster: string; node: string; address: string}) => script(`mkdir -p /opt/2server
chmod 0700 /opt/2server
cat > ${file}.new <<'TWO_NODE'
${JSON.stringify(identity)}
TWO_NODE
mv ${file}.new ${file}`);

// Entries a `docker login` stored; credential helpers need their own setup.
export const readLoginsScript = script(`[ -f ${logins} ] || { echo '{"auths":{}}'; exit 0; }
jq -c '{auths: ((.auths // {}) | with_entries(select(.value.auth or .value.identitytoken)))}' ${logins}`);

// The master's entries replace those copied before; the worker's own logins win.
export const copyLoginsScript = (json: string, guard: string) => script(`umask 077
mkdir -p /root/.docker
[ -f ${logins} ] || echo '{}' > ${logins}
touch ${copied}
new=$(mktemp)
cat > "$new" <<'TWO_LOGINS'
${json}
TWO_LOGINS
jq --slurpfile new "$new" --rawfile copied ${copied} '
  ($copied | split("\\n")) as $mine
  | ((.auths // {}) | with_entries(select(.key as $h | $mine | index($h) | not))) as $own
  | .auths = ($new[0].auths + $own)' ${logins} > ${logins}.two
jq -r --slurpfile new "$new" --rawfile copied ${copied} '
  ($copied | split("\\n")) as $mine
  | ((.auths // {}) | keys | map(select(. as $h | $mine | index($h) | not))) as $own
  | $new[0].auths | keys[] | select(. as $h | $own | index($h) | not)' ${logins} > ${copied}.new
mv ${logins}.two ${logins}
mv ${copied}.new ${copied}
rm -f "$new"`, guard);

// Containers of this server's Apps and their env files. Volumes, images and
// containers of others stay, and so does the node's identity until the commit.
export const cleanScript = (server: string, guard: string) => script(`ids=$(${owned(server)})
# Each container has its App's stop timeout. A drain may be removing one at the same
# time: Docker then refuses ours and lists the container until the other is done.
[ -z "$ids" ] || { docker stop $ids >/dev/null 2>&1 || true; docker rm -f $ids >/dev/null 2>&1 || true; }
for i in $(seq 1 30); do
  ids=$(${owned(server)})
  [ -n "$ids" ] || break
  sleep 1
  docker rm -f $ids >/dev/null 2>&1 || true
done
[ -z "$(${owned(server)})" ] || { echo 'Containers of this server could not be removed' >&2; exit 1; }
rm -rf /opt/2server/apps ${stopped} ${stopped}.move ${started}
if [ -f ${copied} ] && [ -f ${logins} ]; then
  umask 077
  jq --rawfile copied ${copied} 'reduce ($copied | split("\\n")[] | select(length > 0)) as $h (.; del(.auths[$h]))' ${logins} > ${logins}.two
  mv ${logins}.two ${logins}
fi
rm -f ${copied}`, guard);
export const forgetNodeScript = (guard: string) => script(`rm -f ${file}`, guard);

// Every container of a host: owner, App, generation, name, state.
export const containersScript = (guard = '') => script(`docker ps -a --format '{{.Label "io.2server.owner"}}|{{.Label "io.2server.app"}}|{{.Label "io.2server.generation"}}|{{.Names}}|{{.State}}'`, guard);

// Stops this server's Apps and records once per move those that serve, so only
// they start again. `serving` maps an App to its generation on the master.
export const stopAppsScript = (server: string, guard: string, move: string, serving: Record<string, string>) => script(`umask 077
if [ ! -f ${stopped} ] || [ "$(cat ${stopped}.move 2>/dev/null)" != ${quote(move)} ]; then
  rm -f ${started}
  serving=${quote(` ${Object.entries(serving).map(([app, color]) => `${app}=${color}`).join(' ')} `)}
  docker ps --filter ${quote(`label=io.2server.owner=${server}`)} --no-trunc --format '{{.Names}}|{{.ID}}|{{.Label "io.2server.app"}}|{{.Label "io.2server.generation"}}' |
    while IFS='|' read -r name id app generation; do
      # A draining release or a failed candidate would come back beside the serving one.
      if [[ "$serving" == *" $app="* && "$serving" != *" $app=$generation "* ]]; then continue; fi
      printf '%s %s\\n' "$name" "$id"
    done > ${stopped}.new
  mv ${stopped}.new ${stopped}
  printf '%s\\n' ${quote(move)} > ${stopped}.move
fi
{ cut -d' ' -f1 ${stopped}; docker ps --filter ${quote(`label=io.2server.owner=${server}`)} --format '{{.Names}}'; } | sort -u | while read -r name; do
  docker inspect "$name" >/dev/null 2>&1 || continue
  docker update --restart=no "$name" >/dev/null
  docker stop "$name" >/dev/null
done`, guard);
// An App deployed since the stop runs another generation, or another container under
// the same name; the recorded one stays down. Prints the Apps that were replaced.
export const startAppsScript = (guard: string) => script(`[ -f ${stopped} ] || exit 0
while read -r name id; do
  read -r app generation <<< "$(docker inspect -f '{{index .Config.Labels "io.2server.app"}} {{index .Config.Labels "io.2server.generation"}}' "$name" 2>/dev/null)" || true
  now=$(docker inspect -f '{{.Id}}' "$name" 2>/dev/null) || continue
  if [ "$now" != "$id" ]; then echo "$app"; continue; fi
  if docker ps --filter "label=io.2server.app=$app" --format '{{.Label "io.2server.generation"}}' | grep -qvx "$generation"; then continue; fi
  docker update --restart=unless-stopped "$name" >/dev/null
  docker start "$name" >/dev/null
done < ${stopped}
mv ${stopped} ${started}`, guard);
// A move that opened goes back: whatever runs now stops, and the recorded set starts later.
export const reopenAppsScript = (server: string, guard: string) => script(`[ -f ${started} ] || exit 0
ids=$(${owned(server)} --filter status=running)
[ -z "$ids" ] || { docker update --restart=no $ids >/dev/null; docker stop $ids >/dev/null; }
mv ${started} ${stopped}`, guard);
export const forgetAppsScript = (guard: string) => script(`rm -f ${started}`, guard);
