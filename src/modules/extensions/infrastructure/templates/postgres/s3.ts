import { CliError } from "../../../../../shared/domain/errors";
import { quote,remote } from "../../../../../shared/infrastructure/process";
import type { Config } from "../../../../config/application/config";
import { instanceSecret } from '../../../application/instance';
import { extensionRoot } from '../../../application/stateful';
import { backupDestination } from "./backup-policy";

export const rcloneImage = "rclone/rclone:1.71.0";
export const storageOperations = { remote };

// Set for an S3-compatible service. GCS and AWS S3 have no endpoint: they use
// the VM's own identity and nothing here applies to them.
export function s3Service(c: Config) {
  const b = c.extensions.postgres?.backup;
  if (!b?.endpoint) return undefined;
  return { endpoint: b.endpoint, host: new URL(b.endpoint).host, uriStyle: b.uriStyle ?? "path",
    region: b.region!, accessKeyEnv: b.accessKeyEnv!, secretKeyEnv: b.secretKeyEnv! };
}

export function s3Keys(c: Config) {
  const s = s3Service(c)!;
  // Services choose their own key lengths, so there is no minimum as for passwords.
  const read = (key: string) => {
    const value = instanceSecret(c, key);
    if (!value || /[\s\x00-\x1f\x7f]/.test(value))
      throw new CliError("E_MISSING_SECRET", `Set ${key} with ${secretSet(c)}; use a single line without spaces`, { exit: 2 });
    return value;
  };
  return { accessKey: read(s.accessKeyEnv), secretKey: read(s.secretKeyEnv) };
}
const secretSet = (c: Config) => `2srv secret set ${c.instance ? `--app ${c.instance.name} ` : ""}--env-file PRIVATE_FILE --apply`;

// For `docker run --env-file`: values are taken literally and never reach argv.
export function storageEnvFile(c: Config) {
  const keys = s3Keys(c);
  return `AWS_ACCESS_KEY_ID=${keys.accessKey}\nAWS_SECRET_ACCESS_KEY=${keys.secretKey}\n`;
}

export function s3Remote(c: Config, path: string) {
  const s = s3Service(c)!;
  return `:s3,provider=Other,env_auth=true,no_check_bucket=true,force_path_style=${s.uriStyle === "path"},region=${s.region},endpoint="${s.endpoint}":${path}`;
}

// `write` writes, reads back and deletes one object. `list` changes nothing, so
// a restore is never explained by a refused write. Keys come from the operator's
// session before the first upload, afterwards from the file the deployed backups
// use. Only the HTTP status and the S3 error code leave the VM.
export function storageCheckScript(c: Config, keys: "session" | "deployed", access: "write" | "list") {
  const path = backupDestination(c).slice(5);
  const probe = access === "list"
    ? `step=list
if storage lsf --max-depth 1 ${quote(s3Remote(c, `${path}/`))} >/dev/null 2>"$tmp/log"; then step=ok; fi`
    : `object=${quote(s3Remote(c, `${path}/.2server-check/`))}$(date -u +%Y%m%dT%H%M%SZ)-$$
printf '2server storage check\\n' > "$tmp/probe"
step=write
if storage copyto --no-check-dest /work/probe "$object" >"$tmp/log" 2>&1; then
  step=read
  if storage cat "$object" >"$tmp/back" 2>"$tmp/log" && cmp -s "$tmp/probe" "$tmp/back"; then step=ok; fi
  storage deletefile "$object" >/dev/null 2>&1 || true
fi`;
  return `set -euo pipefail
umask 077
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
docker image inspect ${rcloneImage} >/dev/null 2>&1 || docker pull -q ${rcloneImage} >/dev/null
${keys === "session"
    ? `cat > "$tmp/storage.env" <<'TWO_STORAGE'\n${storageEnvFile(c)}TWO_STORAGE`
    : `cp ${extensionRoot("postgres", c)}/current/storage.env "$tmp/storage.env"`}
storage() { docker run --rm --network host --cap-drop ALL --security-opt no-new-privileges:true --memory 256m --cpus 0.5 --env-file "$tmp/storage.env" -v "$tmp:/work" ${rcloneImage} --config /dev/null --retries 1 --low-level-retries 2 --contimeout 15s --timeout 60s "$@"; }
${probe}
if [ "$step" = ok ]; then echo 'storage ok'; exit 0; fi
status=$(sed -nE '/StatusCode: [1-5][0-9][0-9]/{s/.*StatusCode: ([1-5][0-9][0-9]).*/\\1/p;q;}' "$tmp/log")
code=$(sed -nE '/api error [A-Za-z]/{s/.*api error ([A-Za-z][A-Za-z0-9]{0,63}):.*/\\1/p;q;}' "$tmp/log")
# A listing names no code for a missing bucket.
if [ -z "$code" ] && grep -q 'error listing: directory not found' "$tmp/log"; then status=404; code=NoSuchBucket; fi
echo "storage failed $step \${status:-0} \${code:-none}"
`;
}

function failure(c: Config, step: string, status: string, code: string) {
  const s = s3Service(c)!, answer = code === "none" ? status : `${status} ${code}`;
  const error = (message: string, hint: string) => new CliError("E_BACKUP", message, { hint, exit: 1 });
  const checkKey = (what: string) => `Check ${what}: ${secretSet(c)}, then deploy ${c.instance?.name ?? "postgres"} again`;
  if (status === "0") return step === "read"
    ? error("the storage did not return what was written", `Check spec.backup.endpoint ${s.endpoint} and its bucket`)
    : error(`cannot reach the storage at ${s.host}`, "Check spec.backup.endpoint and that the VM can reach it");
  if (code === "NoSuchBucket")
    return error(`the storage has no such bucket: ${answer}`, "Create the bucket, or correct spec.backup.destination");
  if (code === "SignatureDoesNotMatch") return error(`the storage refused the key: ${answer}`, checkKey(s.secretKeyEnv));
  if (code === "InvalidAccessKeyId") return error(`the storage refused the key: ${answer}`, checkKey(s.accessKeyEnv));
  if (status === "401" || status === "403")
    return error(`the storage refused the key on ${step}: ${answer}`,
      checkKey(`${s.accessKeyEnv}, ${s.secretKeyEnv} and that the key may read and write the bucket`));
  return error(`the storage refused the request: ${answer}`, "Check spec.backup.endpoint, region and uriStyle");
}

export async function checkStorage(c: Config, keys: "session" | "deployed", access: "write" | "list" = "write") {
  const out = await storageOperations.remote(c, storageCheckScript(c, keys, access));
  if (/^storage ok$/m.test(out)) return;
  const [, step, status, code] = /^storage failed (write|read|list) (\d+) ([A-Za-z0-9]+)$/m.exec(out) ?? [];
  if (!step) throw new CliError("E_BACKUP", "the storage check gave no answer", { exit: 1 });
  throw failure(c, step, status!, code!);
}
