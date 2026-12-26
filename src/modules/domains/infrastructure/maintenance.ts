import { quote } from "../../../shared/infrastructure/process";
import type { Config } from "../../config/application/config";
import { edgeRoot, holdFunction, switchScript } from "./edge";
import { edgeRetention } from "../../control/infrastructure/retention";

// One page for every held domain: no external asset, English and Vietnamese.
export const maintenancePage = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Back soon · Sẽ sớm trở lại</title>
<style>
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font:17px/1.6 system-ui,sans-serif;background:#fafafa;color:#1a1a1a}
main{max-width:32rem;padding:2rem;text-align:center}
h1{font-size:1.5rem;line-height:1.3;margin:0 0 .5rem}
p{margin:0}
section+section{margin-top:2rem}
@media(prefers-color-scheme:dark){body{background:#111;color:#eee}}
</style>
<main>
<section>
<h1>Down for maintenance</h1>
<p>This site is being updated and will be back shortly. Please try again in a few minutes.</p>
</section>
<section lang="vi">
<h1>Đang bảo trì</h1>
<p>Trang web đang được cập nhật và sẽ sớm hoạt động lại. Bạn vui lòng thử lại sau vài phút.</p>
</section>
</main>
</html>
`;

// The site without its host line, which comes from the published site it holds.
// `method GET` makes file_server answer every method with the page.
export function maintenanceSite(name: string, retryAfterSeconds: number, marker: string): string {
  const tls = `/etc/2server/current/tls/${name}`;
  return `  tls ${tls}/cert.pem ${tls}/key.pem
  header {
    Retry-After ${retryAfterSeconds}
    Cache-Control no-store
    X-2server-Maintenance ${marker}
  }
  method GET
  root * /etc/2server/current/maintenance
  rewrite * /index.html
  file_server {
    status 503
  }
}
`;
}

// Prints the state of the current release as one JSON line.
const stateFunction = `two_state() {
  held=$(for f in current/live/*.caddy; do if [ -f "$f" ]; then basename "$f" .caddy; fi; done | jq -Rsc 'split("\\n")|map(select(length>0))')
  if [ "$held" != '[]' ] && [ -f current/maintenance.json ]; then
    jq -c --argjson domains "$held" '{on:true,domains:$domains,since,retryAfterSeconds}' current/maintenance.json
  else
    printf '{"on":false,"domains":[]}\\n'
  fi
}`;

function header(c: Config) {
  return `set -euo pipefail
umask 077
cd ${edgeRoot}
test "$(cat owner)" = ${quote(c.name)}
${stateFunction}`;
}

function locked(c: Config, release: string) {
  return `${header(c)}
exec 9>/var/lock/2server-edge.lock
flock -w 120 9
old=$(readlink current)
new=${quote(`releases/${release}`)}
switched=
trap '[ -n "$switched" ] || rm -rf "$new"' EXIT`;
}

export function readMaintenanceScript(c: Config) {
  return `${header(c)}
two_state
`;
}

// `new` already holds the uploaded page and site bodies, which win over the
// copy of the current release. `strict` refuses a name that is not published.
export function setMaintenanceScript(
  c: Config,
  release: string,
  names: string[],
  strict: boolean,
  retryAfterSeconds: number,
  marker: string,
) {
  return `${locked(c, release)}
${holdFunction}
combined=$(mktemp -d releases/.maintenance.XXXXXX)
cp -a current/. "$combined/"
cp -a "$new"/. "$combined/"
cp -a "$combined"/. "$new/"
rm -rf "$combined"
mkdir -p "$new/live"
for n in ${names.map(quote).join(" ")}; do
  if [ ! -f "$new/sites/$n.caddy" ]; then
    ${strict ? `printf '{"unpublished":"%s"}\\n' "$n"; exit 0` : "continue"}
  fi
  [ -f "$new/live/$n.caddy" ] || cp -a "$new/sites/$n.caddy" "$new/live/$n.caddy"
done
if ! ls "$new"/live/*.caddy >/dev/null 2>&1; then two_state; exit 0; fi
for f in "$new"/live/*.caddy; do two_hold "$new" "$(basename "$f" .caddy)"; done
since=
if [ -f current/maintenance.json ]; then since=$(jq -r '.since // empty' current/maintenance.json); fi
[ -n "$since" ] || since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
jq -cn --arg since "$since" --argjson retry ${retryAfterSeconds} --arg marker ${quote(marker)} '{since:$since,retryAfterSeconds:$retry,marker:$marker}' > "$new/maintenance.json"
${switchScript(c, release)}
switched=1
${edgeRetention()}
two_state
`;
}

// Without names every held domain is restored.
export function clearMaintenanceScript(c: Config, release: string, names?: string[]) {
  return `${locked(c, release)}
if [ ! -f current/maintenance.json ]; then two_state; exit 0; fi
mkdir "$new"
cp -a current/. "$new/"
restored=
for n in ${names ? names.map(quote).join(" ") : `$(for f in current/live/*.caddy; do if [ -f "$f" ]; then basename "$f" .caddy; fi; done)`}; do
  if [ -f "$new/live/$n.caddy" ]; then mv -f "$new/live/$n.caddy" "$new/sites/$n.caddy"; restored=1; fi
done
if [ -z "$restored" ]; then two_state; exit 0; fi
# The page itself stays in this release: until Caddy has reloaded it still serves
# the page through \`current\`, and would answer 404 without it.
if ! ls "$new"/live/*.caddy >/dev/null 2>&1; then rm -rf "$new/live" "$new"/maintenance/*.caddy "$new/maintenance.json"; fi
${switchScript(c, release)}
switched=1
${edgeRetention()}
two_state
`;
}
