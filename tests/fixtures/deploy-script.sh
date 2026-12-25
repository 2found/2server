set -Eeuo pipefail
exec 8>/var/lock/2server-app-api.lock
flock -w 250 8
root=/opt/2server/apps/api
prefix=two-prod-api
containers() {
  local color="$1" count i
  case "$color" in blue|green) ;; *) return;; esac
  count=$(jq -r '.replicas // 1' "$root/$color.json")
  for ((i=1;i<=count;i++)); do
    if [ "$i" = 1 ]; then echo "$prefix-$color"; else echo "$prefix-$color-$i"; fi
  done
}
stop_generation() { local n; for n in $(containers "$1"); do docker stop -t "$(jq -r '.stopTimeoutSeconds // 60' "$root/$1.json")" "$n" >/dev/null; done; }
start_generation() { local n; for n in $(containers "$1"); do docker start "$n" >/dev/null; done; }

mkdir -p "$root"
old=$(cat "$root/current" 2>/dev/null || true)
case "$old" in blue) color=green;; green|'') color=blue;; *) exit 1;; esac
if [ -n "$old" ]; then test "$(jq -r '.kind // "service"' "$root/$old.json")" = 'service'; fi
assert_owned() {
  local n="$1" label
  if docker inspect "$n" >/dev/null 2>&1; then
    label=$(docker inspect -f '{{index .Config.Labels "io.2server.owner"}}' "$n")
    if [ "$label" != 'prod' ]; then
      # Earlier releases did not label containers; their saved generation contract is required.
      test -f "$root/$color.json"
      test "$(jq -r .name "$root/$color.json")" = 'api'
      test "$n" = "$prefix-$color"
      test "$label" = '<no value>' || test -z "$label"
    fi
  fi
}
new_names=()
for ((i=1;i<=2;i++)); do
  if [ "$i" = 1 ]; then new_names+=("$prefix-$color"); else new_names+=("$prefix-$color-$i"); fi
done
# Remove the parked generation using its saved replica count.
if [ -f "$root/$color.json" ]; then
  for n in $(containers "$color"); do assert_owned "$n"; docker rm -f "$n" >/dev/null 2>&1 || true; done
fi
# Legacy single-replica parked candidates have no metadata on the first upgrade.
for n in "${new_names[@]}"; do assert_owned "$n"; docker rm -f "$n" >/dev/null 2>&1 || true; done
if ! docker image inspect 'ghcr.io/example/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' >/dev/null 2>&1; then
docker pull 'ghcr.io/example/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' >/dev/null
fi

backup=$(mktemp)
existed=false
if [ -f /opt/2server/edge/apps/api.caddy ]; then cp /opt/2server/edge/apps/api.caddy "$backup"; existed=true; fi
switched=false
restore() {
  trap - ERR
  if [ "$switched" = true ]; then
    if [ "$existed" = true ]; then cp "$backup" /opt/2server/edge/apps/api.caddy; else rm -f /opt/2server/edge/apps/api.caddy; fi
    docker exec 'caddy' caddy reload --config '/etc/caddy/Caddyfile' >/dev/null 2>&1 || true
  fi
  for n in "${new_names[@]}"; do docker rm -f "$n" >/dev/null 2>&1 || true; done
  
  rm -f "$backup"
}
trap 'restore' ERR
if [ "$color" = blue ]; then
printf '%s' 'INSTANCE=api-blue
' >> /opt/2server/apps/api/releases/00000000-0000-0000-0000-000000000000/app.env
fi
if [ "$color" = green ]; then
printf '%s' 'INSTANCE=api-green
' >> /opt/2server/apps/api/releases/00000000-0000-0000-0000-000000000000/app.env
fi
(
  umask 077
  trap 'docker rm -f 'two-predeploy-api-ID' >/dev/null 2>&1 || true' EXIT
  echo 'Running preDeploy: api'
  if timeout --signal=TERM --kill-after=5 300 docker run --rm --init     --name 'two-predeploy-api-ID' --network 'edge'     --label io.2server.owner=prod --label io.2server.app=api --label io.2server.task=preDeploy     --label io.2server.cloud-metadata=allow     --memory 256m --cpus 0.5 --pids-limit 256     --security-opt no-new-privileges:true --cap-drop ALL --cap-add 'NET_BIND_SERVICE' --log-driver none     --env-file '/opt/2server/apps/api/releases/00000000-0000-0000-0000-000000000000/app.env' --entrypoint 'node' 'ghcr.io/example/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' 'migrate.js' > '/opt/2server/apps/api/releases/00000000-0000-0000-0000-000000000000/pre-deploy.log' 2>&1; then
    echo 'preDeploy succeeded: api'
  else
    echo 'preDeploy failed or timed out: api; inspect the private VM release log' >&2
    exit 1
  fi
)


for new in "${new_names[@]}"; do
  mount_args=()
  if [ "$new" = 'two-prod-api-blue' ]; then
if [ -f "$root/blue.json" ] && jq -e '(.replicas // 1) >= 1 and any(.volumeMounts[]?; .name == "uploads")' "$root/blue.json" >/dev/null; then
docker volume inspect 'two-prod-api-uploads-blue' >/dev/null
else
if docker volume inspect 'two-prod-api-uploads-blue' >/dev/null 2>&1; then
 test "$(docker volume inspect -f '{{index .Labels "io.2server.owner"}}' 'two-prod-api-uploads-blue')" = 'prod'
 test "$(docker volume inspect -f '{{index .Labels "io.2server.app"}}' 'two-prod-api-uploads-blue')" = 'api'
else
 docker volume create --label io.2server.owner='prod' --label io.2server.app='api' 'two-prod-api-uploads-blue' >/dev/null
fi
fi
mount_args+=(--mount 'type=volume,src=two-prod-api-uploads-blue,dst=/uploads')
if [ -f "$root/blue.json" ] && jq -e '(.replicas // 1) >= 1 and any(.volumeMounts[]?; .name == "assets")' "$root/blue.json" >/dev/null; then
docker volume inspect 'two-prod-api-assets-blue' >/dev/null
else
if docker volume inspect 'two-prod-api-assets-blue' >/dev/null 2>&1; then
 test "$(docker volume inspect -f '{{index .Labels "io.2server.owner"}}' 'two-prod-api-assets-blue')" = 'prod'
 test "$(docker volume inspect -f '{{index .Labels "io.2server.app"}}' 'two-prod-api-assets-blue')" = 'api'
else
 docker volume create --label io.2server.owner='prod' --label io.2server.app='api' 'two-prod-api-assets-blue' >/dev/null
fi
fi
mount_args+=(--mount 'type=volume,src=two-prod-api-assets-blue,dst=/assets,readonly')
fi
if [ "$new" = 'two-prod-api-blue-2' ]; then
if [ -f "$root/blue.json" ] && jq -e '(.replicas // 1) >= 2 and any(.volumeMounts[]?; .name == "uploads")' "$root/blue.json" >/dev/null; then
docker volume inspect 'two-prod-api-uploads-blue-2' >/dev/null
else
if docker volume inspect 'two-prod-api-uploads-blue-2' >/dev/null 2>&1; then
 test "$(docker volume inspect -f '{{index .Labels "io.2server.owner"}}' 'two-prod-api-uploads-blue-2')" = 'prod'
 test "$(docker volume inspect -f '{{index .Labels "io.2server.app"}}' 'two-prod-api-uploads-blue-2')" = 'api'
else
 docker volume create --label io.2server.owner='prod' --label io.2server.app='api' 'two-prod-api-uploads-blue-2' >/dev/null
fi
fi
mount_args+=(--mount 'type=volume,src=two-prod-api-uploads-blue-2,dst=/uploads')
if [ -f "$root/blue.json" ] && jq -e '(.replicas // 1) >= 2 and any(.volumeMounts[]?; .name == "assets")' "$root/blue.json" >/dev/null; then
docker volume inspect 'two-prod-api-assets-blue-2' >/dev/null
else
if docker volume inspect 'two-prod-api-assets-blue-2' >/dev/null 2>&1; then
 test "$(docker volume inspect -f '{{index .Labels "io.2server.owner"}}' 'two-prod-api-assets-blue-2')" = 'prod'
 test "$(docker volume inspect -f '{{index .Labels "io.2server.app"}}' 'two-prod-api-assets-blue-2')" = 'api'
else
 docker volume create --label io.2server.owner='prod' --label io.2server.app='api' 'two-prod-api-assets-blue-2' >/dev/null
fi
fi
mount_args+=(--mount 'type=volume,src=two-prod-api-assets-blue-2,dst=/assets,readonly')
fi
if [ "$new" = 'two-prod-api-green' ]; then
if [ -f "$root/green.json" ] && jq -e '(.replicas // 1) >= 1 and any(.volumeMounts[]?; .name == "uploads")' "$root/green.json" >/dev/null; then
docker volume inspect 'two-prod-api-uploads-green' >/dev/null
else
if docker volume inspect 'two-prod-api-uploads-green' >/dev/null 2>&1; then
 test "$(docker volume inspect -f '{{index .Labels "io.2server.owner"}}' 'two-prod-api-uploads-green')" = 'prod'
 test "$(docker volume inspect -f '{{index .Labels "io.2server.app"}}' 'two-prod-api-uploads-green')" = 'api'
else
 docker volume create --label io.2server.owner='prod' --label io.2server.app='api' 'two-prod-api-uploads-green' >/dev/null
fi
fi
mount_args+=(--mount 'type=volume,src=two-prod-api-uploads-green,dst=/uploads')
if [ -f "$root/green.json" ] && jq -e '(.replicas // 1) >= 1 and any(.volumeMounts[]?; .name == "assets")' "$root/green.json" >/dev/null; then
docker volume inspect 'two-prod-api-assets-green' >/dev/null
else
if docker volume inspect 'two-prod-api-assets-green' >/dev/null 2>&1; then
 test "$(docker volume inspect -f '{{index .Labels "io.2server.owner"}}' 'two-prod-api-assets-green')" = 'prod'
 test "$(docker volume inspect -f '{{index .Labels "io.2server.app"}}' 'two-prod-api-assets-green')" = 'api'
else
 docker volume create --label io.2server.owner='prod' --label io.2server.app='api' 'two-prod-api-assets-green' >/dev/null
fi
fi
mount_args+=(--mount 'type=volume,src=two-prod-api-assets-green,dst=/assets,readonly')
fi
if [ "$new" = 'two-prod-api-green-2' ]; then
if [ -f "$root/green.json" ] && jq -e '(.replicas // 1) >= 2 and any(.volumeMounts[]?; .name == "uploads")' "$root/green.json" >/dev/null; then
docker volume inspect 'two-prod-api-uploads-green-2' >/dev/null
else
if docker volume inspect 'two-prod-api-uploads-green-2' >/dev/null 2>&1; then
 test "$(docker volume inspect -f '{{index .Labels "io.2server.owner"}}' 'two-prod-api-uploads-green-2')" = 'prod'
 test "$(docker volume inspect -f '{{index .Labels "io.2server.app"}}' 'two-prod-api-uploads-green-2')" = 'api'
else
 docker volume create --label io.2server.owner='prod' --label io.2server.app='api' 'two-prod-api-uploads-green-2' >/dev/null
fi
fi
mount_args+=(--mount 'type=volume,src=two-prod-api-uploads-green-2,dst=/uploads')
if [ -f "$root/green.json" ] && jq -e '(.replicas // 1) >= 2 and any(.volumeMounts[]?; .name == "assets")' "$root/green.json" >/dev/null; then
docker volume inspect 'two-prod-api-assets-green-2' >/dev/null
else
if docker volume inspect 'two-prod-api-assets-green-2' >/dev/null 2>&1; then
 test "$(docker volume inspect -f '{{index .Labels "io.2server.owner"}}' 'two-prod-api-assets-green-2')" = 'prod'
 test "$(docker volume inspect -f '{{index .Labels "io.2server.app"}}' 'two-prod-api-assets-green-2')" = 'api'
else
 docker volume create --label io.2server.owner='prod' --label io.2server.app='api' 'two-prod-api-assets-green-2' >/dev/null
fi
fi
mount_args+=(--mount 'type=volume,src=two-prod-api-assets-green-2,dst=/assets,readonly')
fi
  docker run -d --name "$new" --restart unless-stopped --init --stop-timeout 60 --network 'edge'     --label io.2server.owner=prod --label io.2server.app=api --label io.2server.generation="$color"     --label io.2server.cloud-metadata=allow     --memory 256m --cpus 0.5 --pids-limit 256 --security-opt no-new-privileges:true --cap-drop ALL     --log-driver json-file --log-opt max-size=10m --log-opt max-file=3     --health-cmd ''\''wget'\'' '\''-qO-'\'' '\''http://127.0.0.1:3000/healthz'\''' --health-interval 30s --health-timeout 5s --health-start-period 60s --health-retries 3 --cap-add 'NET_BIND_SERVICE' --label 'com.example.team=it'\''s' --label 'cloud-metadata=allow' "${mount_args[@]}" --env-file /opt/2server/apps/api/releases/00000000-0000-0000-0000-000000000000/app.env 'ghcr.io/example/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' 'node' 'server.js' >/dev/null
  if [ -f /opt/2server/security/metadata-firewall.py ]; then python3 /opt/2server/security/metadata-firewall.py; fi
  ready=false
  deadline=$((SECONDS + 240))
  while [ "$SECONDS" -lt "$deadline" ]; do
    remaining=$((deadline - SECONDS))
    if code_file=${TMPDIR:-/tmp}/two-probe-$$; if probe_ip=$(timeout --signal=KILL 2 docker inspect -f '{{with index .NetworkSettings.Networks "edge"}}{{.IPAddress}}{{end}}' "$new" 2>/dev/null) && [[ "$probe_ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] && command -v curl >/dev/null 2>&1 && [ "$(timeout --signal=KILL 2 docker network inspect -f '{{.Internal}}' 'edge' 2>/dev/null)" = false ]; then timeout --signal=KILL "$remaining" curl -s --connect-timeout 2 --max-time 3 -o /dev/null -w '%{http_code}' "http://$probe_ip:3000/healthz"; else timeout --signal=KILL "$remaining" docker run --rm --network 'edge' curlimages/curl:8.12.1 -s --connect-timeout 2 --max-time 3 -o /dev/null -w '%{http_code}' "http://$new:3000/healthz"; fi >"$code_file" 2>/dev/null; code=$(<"$code_file"); rm -f "$code_file"; [[ "$code" =~ ^2[0-9][0-9]$ ]]; then ready=true; break; fi
    sleep 2
  done
  [ "$ready" = true ] || { echo 'Candidate failed health check; restoring previous generation' >&2
    { { docker inspect -f 'container {{.State.Status}}, exit code {{.State.ExitCode}}{{if .State.OOMKilled}}, out of memory{{end}}, restarts {{.RestartCount}}' "$new"
    docker logs --tail 12 "$new" 2>&1 | awk 'tolower($0) ~ /password|passwd|passphrase|_pass|pwd|secret|token|credential|cookie|(api|access|signing)[ _-]?key|authorization|bearer/ { hidden++; next }
      length($0) > 4000 { print "(a line of " length($0) " characters is left out)"; next }
      { print }
      END { if (hidden) print hidden " log line" (hidden > 1 ? "s" : "") " mentioning a password, token or secret not shown. The failed container is removed; to read the full log, run the image with the same settings elsewhere." }'; } 2>/dev/null | sed 's/^/| /' || true; } >&2
    false; }
done
exec 9>/var/lock/2server-edge.lock
flock -w 120 9
switched=true
if [ "$color" = blue ]; then
  printf '%s' '(up_two_api) {
  reverse_proxy two-prod-api-blue:3000 two-prod-api-blue-2:3000 {
    health_uri /healthz
    health_interval 5s
    health_timeout 2s
    health_status 2xx
    health_fails 2
    health_passes 2
    fail_duration 10s
    max_fails 1
    lb_try_duration 3s
    lb_try_interval 250ms
    lb_retry_match method GET HEAD
    transport http {
      dial_timeout 1s
    }
  }
}
' > /opt/2server/edge/apps/api.caddy
else
  printf '%s' '(up_two_api) {
  reverse_proxy two-prod-api-green:3000 two-prod-api-green-2:3000 {
    health_uri /healthz
    health_interval 5s
    health_timeout 2s
    health_status 2xx
    health_fails 2
    health_passes 2
    fail_duration 10s
    max_fails 1
    lb_try_duration 3s
    lb_try_interval 250ms
    lb_retry_match method GET HEAD
    transport http {
      dial_timeout 1s
    }
  }
}
' > /opt/2server/edge/apps/api.caddy
fi
# Reload validates the whole config and keeps the running one if it is
# rejected, so a separate validate would only lengthen the edge lock.
docker exec 'caddy' caddy reload --config '/etc/caddy/Caddyfile' >/dev/null
cp /opt/2server/apps/api/releases/00000000-0000-0000-0000-000000000000/app.json "$root/$color.json"
printf '%s
' '00000000-0000-0000-0000-000000000000' > "$root/$color.release"
printf '%s
' "$color" > "$root/current.next"
printf '%s
' "$old" > "$root/previous.next"
mv "$root/current.next" "$root/current"
mv "$root/previous.next" "$root/previous"
trap - ERR
rm -f "$backup"
flock -u 9
if [ -n "$old" ]; then
(
 exec 9>&-
 trap '' HUP
 sleep 70
 stop_generation "$old" || logger -t 2server 'app api: the previous generation did not stop after its drain' || true
) </dev/null >/dev/null 2>&1 &
fi
echo 'App deployed: api (2 replicas)'

set -Eeuo pipefail
exec 8>/var/lock/2server-app-jobs.lock
flock -w 250 8
root=/opt/2server/apps/jobs
prefix=two-prod-jobs
containers() {
  local color="$1" count i
  case "$color" in blue|green) ;; *) return;; esac
  count=$(jq -r '.replicas // 1' "$root/$color.json")
  for ((i=1;i<=count;i++)); do
    if [ "$i" = 1 ]; then echo "$prefix-$color"; else echo "$prefix-$color-$i"; fi
  done
}
stop_generation() { local n; for n in $(containers "$1"); do docker stop -t "$(jq -r '.stopTimeoutSeconds // 60' "$root/$1.json")" "$n" >/dev/null; done; }
start_generation() { local n; for n in $(containers "$1"); do docker start "$n" >/dev/null; done; }

mkdir -p "$root"
old=$(cat "$root/current" 2>/dev/null || true)
case "$old" in blue) color=green;; green|'') color=blue;; *) exit 1;; esac
if [ -n "$old" ]; then test "$(jq -r '.kind // "service"' "$root/$old.json")" = 'worker'; fi
assert_owned() {
  local n="$1" label
  if docker inspect "$n" >/dev/null 2>&1; then
    label=$(docker inspect -f '{{index .Config.Labels "io.2server.owner"}}' "$n")
    if [ "$label" != 'prod' ]; then
      # Earlier releases did not label containers; their saved generation contract is required.
      test -f "$root/$color.json"
      test "$(jq -r .name "$root/$color.json")" = 'jobs'
      test "$n" = "$prefix-$color"
      test "$label" = '<no value>' || test -z "$label"
    fi
  fi
}
new_names=()
for ((i=1;i<=1;i++)); do
  if [ "$i" = 1 ]; then new_names+=("$prefix-$color"); else new_names+=("$prefix-$color-$i"); fi
done
# Remove the parked generation using its saved replica count.
if [ -f "$root/$color.json" ]; then
  for n in $(containers "$color"); do assert_owned "$n"; docker rm -f "$n" >/dev/null 2>&1 || true; done
fi
# Legacy single-replica parked candidates have no metadata on the first upgrade.
for n in "${new_names[@]}"; do assert_owned "$n"; docker rm -f "$n" >/dev/null 2>&1 || true; done
if ! docker image inspect 'ghcr.io/example/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' >/dev/null 2>&1; then
docker pull 'ghcr.io/example/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' >/dev/null
fi
health=$(docker image inspect -f '{{if .Config.Healthcheck}}{{index .Config.Healthcheck.Test 0}}{{end}}' 'ghcr.io/example/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
case "$health" in CMD|CMD-SHELL) ;; *) echo 'Workers require an image HEALTHCHECK' >&2; exit 1;; esac
backup=$(mktemp)
existed=false
if [ -f /opt/2server/edge/apps/jobs.caddy ]; then cp /opt/2server/edge/apps/jobs.caddy "$backup"; existed=true; fi
switched=false
restore() {
  trap - ERR
  if [ "$switched" = true ]; then
    if [ "$existed" = true ]; then cp "$backup" /opt/2server/edge/apps/jobs.caddy; else rm -f /opt/2server/edge/apps/jobs.caddy; fi
    docker exec 'caddy' caddy reload --config '/etc/caddy/Caddyfile' >/dev/null 2>&1 || true
  fi
  for n in "${new_names[@]}"; do docker rm -f "$n" >/dev/null 2>&1 || true; done
  if [ -n "$old" ]; then start_generation "$old"; fi
  rm -f "$backup"
}
trap 'restore' ERR
if [ "$color" = blue ]; then
printf '%s' '' >> /opt/2server/apps/jobs/releases/00000000-0000-0000-0000-000000000000/app.env
fi
if [ "$color" = green ]; then
printf '%s' '' >> /opt/2server/apps/jobs/releases/00000000-0000-0000-0000-000000000000/app.env
fi

if [ -n "$old" ]; then stop_generation "$old"; fi
for new in "${new_names[@]}"; do
  mount_args=()
  if [ "$new" = 'two-prod-jobs-blue' ]; then
:
fi
if [ "$new" = 'two-prod-jobs-green' ]; then
:
fi
  docker run -d --name "$new" --restart unless-stopped --init --stop-timeout 60 --network 'edge'     --label io.2server.owner=prod --label io.2server.app=jobs --label io.2server.generation="$color"     --label io.2server.cloud-metadata=deny     --memory 128m --cpus 0.25 --pids-limit 256 --security-opt no-new-privileges:true --cap-drop ALL     --log-driver json-file --log-opt max-size=10m --log-opt max-file=3        "${mount_args[@]}" --env-file /opt/2server/apps/jobs/releases/00000000-0000-0000-0000-000000000000/app.env 'ghcr.io/example/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'  >/dev/null
  if [ -f /opt/2server/security/metadata-firewall.py ]; then python3 /opt/2server/security/metadata-firewall.py; fi
  ready=false
  deadline=$((SECONDS + 240))
  while [ "$SECONDS" -lt "$deadline" ]; do
    remaining=$((deadline - SECONDS))
    if [ "$(timeout --signal=KILL "$remaining" docker inspect -f '{{.State.Health.Status}}' "$new")" = healthy ]; then ready=true; break; fi
    sleep 2
  done
  [ "$ready" = true ] || { echo 'Candidate failed health check; restoring previous generation' >&2
    { { docker inspect -f 'container {{.State.Status}}, exit code {{.State.ExitCode}}{{if .State.OOMKilled}}, out of memory{{end}}, restarts {{.RestartCount}}' "$new"
    docker logs --tail 12 "$new" 2>&1 | awk 'tolower($0) ~ /password|passwd|passphrase|_pass|pwd|secret|token|credential|cookie|(api|access|signing)[ _-]?key|authorization|bearer/ { hidden++; next }
      length($0) > 4000 { print "(a line of " length($0) " characters is left out)"; next }
      { print }
      END { if (hidden) print hidden " log line" (hidden > 1 ? "s" : "") " mentioning a password, token or secret not shown. The failed container is removed; to read the full log, run the image with the same settings elsewhere." }'; } 2>/dev/null | sed 's/^/| /' || true; } >&2
    false; }
done

cp /opt/2server/apps/jobs/releases/00000000-0000-0000-0000-000000000000/app.json "$root/$color.json"
printf '%s
' '00000000-0000-0000-0000-000000000000' > "$root/$color.release"
printf '%s
' "$color" > "$root/current.next"
printf '%s
' "$old" > "$root/previous.next"
mv "$root/current.next" "$root/current"
mv "$root/previous.next" "$root/previous"
trap - ERR
rm -f "$backup"

echo 'App deployed: jobs (1 replicas)'
