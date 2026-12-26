import { coded,usageError } from '../../shared/domain/codes';
import { validSince } from '../infrastructure/logs';
export const verbs = [
  "adopt",
  "deploy",
  "get",
  "describe",
  "create",
  "update",
  "delete",
  "reload",
  "get-log",
  "logs",
  "scale",
  "start",
  "stop",
  "backup",
  "check-backup",
  "restore",
  "resize",
  "rollback",
  "test",
];
export const aliases: Record<string, string> = {
  webhooks: "webhook",
  apps: "app",
  service: "app",
  services: "app",
  pods: "pod",
  workload: "pod",
  instance: "pod",
  domains: "domain",
  vms: "vm",
  extensions: "extension",
  disks: "disk",
  monitoring: "monitor",
};
export const nouns = [
  "app",
  "pod",
  "domain",
  "vm",
  "extension",
  "disk",
  "monitor",
  "postgres",
  "backup-storage",
  "recovery",
  "webhook",
];
const valueFlags = [
  "-f",
  "--file",
  "--spec",
  "--replicas",
  "--image",
  "--tail",
  "--since",
  "--grep",
  "--node",
  "--database",
  "--id",
  "--recovery",
  "--target-time",
  "--size-gb",
];
export type Request = {
  verb: string;
  resource: string;
  name?: string;
  file: string;
  apply: boolean;
  options: Record<string, string>;
};
export function resourceOperation(args: string[]): {verb: string; resource: string} | undefined {
  let [verb, resource] = args;
  if (nouns.includes(aliases[verb] ?? verb) && verbs.includes(resource))
    [verb, resource] = [resource, verb];
  resource = aliases[resource] ?? resource;
  if (!verbs.includes(verb) || !nouns.includes(resource)) return undefined;
  return {verb: verb === "get-log" ? "logs" : verb, resource};
}
export function parseResource(args: string[]): Request | undefined {
  const operation = resourceOperation(args);
  if (!operation) return undefined;
  const {verb, resource} = operation;
  const rest = args.slice(2);
  // Preserve the old `rollback <manifest>` entrypoint.
  const options: Record<string, string> = {};
  let name: string | undefined,
    apply = false;
  while (rest.length) {
    const arg = rest.shift()!;
    if (arg === "--migrations-applied") {
      if (options["migrations-applied"]) throw usageError("Duplicate --migrations-applied");
      options["migrations-applied"]="true";
    } else if (arg === "--purge") {
      if (options.purge) throw usageError("Duplicate --purge");
      options.purge = "true";
    } else if (arg === "--apply") {
      if (apply) throw usageError("Duplicate --apply");
      apply = true;
    } else if (valueFlags.includes(arg)) {
      const value = rest.shift();
      if (!value || value.startsWith("--"))
        throw usageError(`Missing value for ${arg}`);
      const key = ["-f", "--file"].includes(arg) ? "file" : arg.slice(2);
      if (key in options) throw usageError(`Duplicate ${arg}`);
      options[key] = value;
    } else if (arg.startsWith("-") || name)
      throw usageError(`Unexpected argument: ${arg}`);
    else name = arg;
  }
  if (!options.file)
    throw coded('E_NOT_CONNECTED', "Resource commands require -f <manifest.json>", {hint: 'Or connect first: 2srv connect --ssh user@host'});
  const allowed = new Set(["file"]);
  if (
    ["create", "update", "adopt"].includes(verb) &&
    ["app", "domain", "extension", "webhook"].includes(resource)
  )
    allowed.add("spec");
  if (["deploy", "update"].includes(verb) && resource === "app") allowed.add("migrations-applied");
  if (verb === "deploy" && resource === "app") allowed.add("image");
  if (verb === "delete" && ["app", "extension"].includes(resource)) allowed.add("purge");
  if (verb === "scale" && resource === "app") allowed.add("replicas");
  if (["logs", "get-log"].includes(verb)) for (const key of ["tail", "since", "grep"]) allowed.add(key);
  if (["logs", "get-log"].includes(verb) && resource === "app") allowed.add("node");
  if (verb === "restore") {
    allowed.add("id");
    allowed.add("database");
    allowed.add("recovery");
    allowed.add("target-time");
  }
  if (verb === "resize") allowed.add("size-gb");
  for (const key of Object.keys(options))
    if (!allowed.has(key)) throw usageError(`--${key} is not valid for ${verb}`);
  if (options.since && !validSince(options.since)) throw usageError("--since takes a duration such as 10m, 2h or 1d");
  if (name && !/^[a-z][a-z0-9-]{0,150}$/.test(name))
    throw usageError("Invalid resource name");
  return {
    verb: verb === "get-log" ? "logs" : verb,
    resource,
    name,
    file: options.file,
    apply,
    options,
  };
}
