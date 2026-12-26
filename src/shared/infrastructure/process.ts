import { createHash } from "node:crypto";
import { lstatSync,mkdirSync,readFileSync,renameSync,writeFileSync } from "node:fs";
import type { Config } from "../../modules/config/application/config";
import { iapSchema,type Iap } from "../domain/schema";
import { CliError } from "../domain/errors";
import { failureCause,type Cause } from "./causes";
import { redact } from "./redact";
import { halted,interrupted,stopped,trackChild } from "./interrupt";
export function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}
// Tells a lost connection (ssh exits 255) from a command that failed on the VM.
export class CommandError extends CliError {
  constructor(message: string, readonly command: string, readonly exitCode: number, cause?: Cause) {
    super(cause?.code ?? 'E_FAILED', message, cause?.options ?? {});
  }
}
// What the VM or tool answered, for an error with a sentence of its own. Already redacted.
export const vmReason = (error: unknown) => error instanceof CommandError ? `\n${error.message}` : '';
export const connectionLost = (error: unknown): boolean =>
  error instanceof CommandError ? error.exitCode === 255 && /(^|\/)(ssh|gcloud)$/.test(error.command)
    : error instanceof Error && error.cause instanceof CommandError && connectionLost(error.cause);
// Options for an error that replaces `error`: only a lost connection is passed on,
// because any other cause may quote command output.
export const lostCause = (error: unknown): ErrorOptions => connectionLost(error) ? { cause: error } : {};
// Children run in their own process group, so a terminal's signal reaches them
// only through interrupt.ts: a step that must finish is not cut short, and a
// tool is not asked twice. age may prompt for a passphrase and keeps the terminal.
function child(args: string[]) {
  const program = (args[0] === "env" ? args.find((a, i) => i && !a.includes("=")) ?? "env" : args[0]!).split("/").at(-1)!;
  const detached = program !== "age";
  return { detached, track: <T extends Parameters<typeof trackChild>[0]>(p: T) => trackChild(p, program, detached) };
}
export async function run(
  args: string[],
  input?: string | Uint8Array,
): Promise<string> {
  if (stopped()) return halted();
  const { detached, track } = child(args);
  const p = track(Bun.spawn(args, {
    stdin: input === undefined ? "ignore" : new Blob([input as BlobPart]),
    stdout: "pipe",
    stderr: "pipe",
    detached,
  }));
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  // A signal sent to every process at once may end the child before this one hears of it.
  if (p.signalCode || code === 255) await Bun.sleep(50);
  if (stopped()) return halted();
  // Commands may handle secrets: argv and stdout never reach an error, and
  // stderr only after redaction.
  if (code !== 0) throw commandFailure(args, code, err);
  // A cleanup that failed does not fail its command, but the operator is told.
  for (const line of err.split("\n")) if (/^warning: (cleanup of|old files) /.test(line)) console.warn(redact(line));
  return out;
}
function commandFailure(args: string[], code: number, stderr: string): CommandError {
  const cause = failureCause(args, code, stderr);
  return new CommandError(cause.message, args[0]!, code, cause);
}
let sessionTransport: Config['ssh'] | undefined;
export function setSshTransport(ssh?: Config['ssh']) { sessionTransport = ssh; }
// A second VM (a move target, a worker) keeps its own SSH target while a session
// is bound to the master. The symbol survives `{...config}`, never a parse.
const directTarget = Symbol('2server.direct-ssh');
type Bound = { [directTarget]?: Config['ssh'] };
export function directHost(c: Config, ssh: Config['ssh']): Config {
  return { ...c, ssh, [directTarget]: ssh } as Config;
}
const target = (c: Config) => (c as Bound)[directTarget] ?? sessionTransport ?? c.ssh;
const gcpPlace = (s: {project: string; zone: string}) => [`--project=${s.project}`, `--zone=${s.zone}`];
// A read key behind IAP: plain ssh with the holder's own key, through a tunnel.
// `gcloud compute ssh` would push that machine's own key instead.
export const iapOf = (s: Config['ssh']): Iap | undefined => s.kind === 'ssh' ? (s as {iap?: Iap}).iap : undefined;
function tunnel(s: Config['ssh']): string[] {
  const found = iapOf(s);
  if (!found || s.kind !== 'ssh') return [];
  const iap = iapSchema.parse(found);
  const proxy = ['gcloud', 'compute', 'start-iap-tunnel', quote(iap.instance), String(Number(s.port)), '--listen-on-stdin',
    ...gcpPlace(iap).map(quote), '--verbosity=warning', '--quiet'].join(' ');
  // `host` is only the name the server key is known by. A shared connection
  // would hide why gcloud failed and leave it running after the command.
  return ["-o", `ProxyCommand=${proxy}`, "-o", `HostKeyAlias=${s.host}`, "-o", "ControlPath=none"];
}
// The logical command for a transport. It is also an identity (connectionDigest),
// so connection reuse adds its options through `extra` and never changes this form.
export function sshArgs(config: Config, command: string, extra: string[] = []): string[] {
  const s = target(config);
  if (s.kind === "gcp")
    return [
      "gcloud",
      "compute",
      "ssh",
      s.instance,
      ...gcpPlace(s),
      ...(s.iap ? ["--tunnel-through-iap"] : []),
      "--quiet",
      `--command=${command}`,
      "--",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      ...extra,
    ];
  return [
    "ssh",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    // Starting gcloud counts against it.
    iapOf(s) ? "ConnectTimeout=60" : "ConnectTimeout=15",
    ...tunnel(s),
    ...extra,
    "-p",
    String(s.port),
    ...(s.identityFile ? ["-i", s.identityFile] : []),
    `${s.user}@${s.host}`,
    command,
  ];
}

// Connection reuse. Every remote step used to pay a full connection: through
// `gcloud compute ssh --tunnel-through-iap` that is a Python start, an instance
// lookup, an IAP tunnel and an SSH handshake, 4-7 seconds measured, and a deploy
// takes dozens of steps, many while it holds a control reservation. One OpenSSH
// master per transport carries every later step in ~0.15s, shared by concurrent
// CLI processes and kept for MUX_PERSIST seconds after the last use.
const MUX_PERSIST = 120;
// A host that stops answering ends the connection after a minute. Without it a
// step waits for the operating system, and a reused connection for ever.
const KEEPALIVE = ["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"];
const DRY_RUN_MARKER = "__2server_remote_command__";
type Mux = { path: string; options: string[]; live?: Promise<string[] | undefined>; first?: Promise<unknown>; direct?: Promise<string[] | undefined> };
const muxes = new Map<string, Mux>();
// A short private directory: socket paths are limited to ~104 bytes, and a
// socket another user could replace would hand them this operator's session.
export function muxDirectory(base = "/tmp", uid = process.getuid?.()): string | undefined {
  if (process.platform === "win32" || uid === undefined || process.env.TWO_SERVER_SSH_MUX === "0") return undefined;
  const dir = `${base}/2srv-ssh-${uid}`;
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
  }
  try {
    const s = lstatSync(dir);
    if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== uid || (s.mode & 0o077) !== 0) return undefined;
  } catch {
    return undefined;
  }
  return dir;
}
function multiplexer(s: Config['ssh']): Mux | undefined {
  const dir = muxDirectory();
  if (!dir) return undefined;
  const key = createHash("sha256").update(JSON.stringify(s)).digest("hex").slice(0, 20);
  let mux = muxes.get(key);
  if (!mux) {
    const path = `${dir}/${key}`;
    mux = { path, options: ["-o", "ControlMaster=auto", "-o", `ControlPath=${path}`, "-o", `ControlPersist=${MUX_PERSIST}`, ...KEEPALIVE] };
    muxes.set(key, mux);
  }
  return mux;
}
// gcloud prints the exact ssh command it would run, quoting only arguments that
// contain spaces. Anything else (an embedded quote, another binary, a missing
// command slot) is not trusted: callers keep going through gcloud.
export function parseDryRun(output: string): string[] | undefined {
  const line = output.trim().split("\n").filter(Boolean).at(-1) ?? "";
  return directCommand([...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!));
}
function directCommand(argv: unknown): string[] | undefined {
  if (!Array.isArray(argv) || argv.length < 3 || argv.some((a) => typeof a !== "string" || a.includes('"'))) return undefined;
  if (!/(^|\/)ssh$/.test(argv[0]) || argv.at(-1) !== DRY_RUN_MARKER || argv.at(-2) !== "--") return undefined;
  return argv as string[];
}
async function directGcp(c: Config, mux: Mux): Promise<string[] | undefined> {
  const args = sshArgs(c, DRY_RUN_MARKER), split = args.indexOf("--");
  try {
    const argv = parseDryRun(await run([...args.slice(0, split), "--dry-run", ...args.slice(split)]));
    if (argv) {
      // Kept beside the socket so the next CLI process can reuse a live master
      // without starting gcloud at all.
      writeFileSync(`${mux.path}.argv.tmp`, JSON.stringify(argv), { mode: 0o600 });
      renameSync(`${mux.path}.argv.tmp`, `${mux.path}.argv`);
    }
    return argv;
  } catch {
    return undefined;
  }
}
// A master that is already up has authorized this key: start ssh directly.
async function reusable(mux: Mux): Promise<string[] | undefined> {
  try {
    const argv = directCommand(JSON.parse(readFileSync(`${mux.path}.argv`, "utf8")));
    if (!argv) return undefined;
    await run(["ssh", "-O", "check", "-o", `ControlPath=${mux.path}`, "2server-mux"]);
    return argv;
  } catch {
    return undefined;
  }
}
export async function ssh(c: Config, command: string, input?: string | Uint8Array): Promise<string> {
  const s = target(c);
  // The way out after a signal uses a fresh connection and waits for nothing the
  // stopped flow started.
  if (interrupted()) return run(sshArgs(c, command, KEEPALIVE), input);
  const mux = iapOf(s) ? undefined : multiplexer(s);
  if (!mux) return run(sshArgs(c, command, KEEPALIVE), input);
  if (s.kind === "ssh") return run(sshArgs(c, command, mux.options), input);
  const live = await (mux.live ??= reusable(mux));
  if (live) return run([live[0]!, ...mux.options, ...live.slice(1, -1), command], input);
  if (!mux.first) {
    // The first step goes through gcloud: it authorizes the key and opens the
    // master. Later steps start ssh directly with gcloud's own arguments.
    mux.direct = directGcp(c, mux);
    const first = run(sshArgs(c, command, mux.options), input);
    mux.first = first.catch(() => undefined);
    return first;
  }
  await mux.first;
  const direct = await mux.direct;
  if (!direct) return run(sshArgs(c, command, mux.options), input);
  return run([direct[0]!, ...mux.options, ...direct.slice(1, -1), command], input);
}
export async function remote(c: Config, script: string) {
  return ssh(c, "sudo -n bash -se", script);
}
// Runs a script that prints one line and then waits for stdin to close, so what
// it holds (a kernel lock) ends with this process, even on a crash or lost SSH.
export async function hold(c: Config, script: string): Promise<{ line: string; alive: () => boolean; end: () => Promise<void> }> {
  const argv = sshArgs(c, `sudo -n bash -c ${quote(script)}`, KEEPALIVE);
  if (stopped()) return halted();
  const { detached, track } = child(argv);
  const p = track(Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe", detached }));
  // Read from the start, so a long hold cannot fill the pipe.
  const errors = new Response(p.stderr).text().catch(() => "");
  const reader = p.stdout.getReader(), decoder = new TextDecoder();
  let line = "";
  while (!line.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    line += decoder.decode(value, { stream: true });
  }
  const end = async () => { try { await p.stdin.end(); } catch { /* already closed */ } await p.exited; };
  if (stopped()) return halted();
  if (!line.includes("\n")) {
    await end();
    throw commandFailure(argv, p.exitCode ?? 255, (await errors) || "the connection closed before the VM answered");
  }
  return { line: line.split("\n")[0]!, alive: () => p.exitCode === null, end };
}
