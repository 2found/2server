// What a failed tool printed is shown to the operator, so it passes through here.
// Values enter the process in a few places; each of them calls registerSecrets.
const known = new Set<string>();
const marker = '[redacted]';

const percent = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

// Every form a tool is likely to echo: raw, base64, URL-encoded, and as quoted
// in JSON or a shell script.
function forms(value: string): string[] {
  const bytes = Buffer.from(value);
  const base64 = bytes.toString('base64');
  return [value, base64, base64.replace(/=+$/, ''), bytes.toString('base64url'),
    encodeURIComponent(value), percent(value), percent(value).replaceAll('%20', '+'),
    JSON.stringify(value).slice(1, -1), value.replaceAll("'", "'\\''"),
    // Compose writes a literal dollar twice.
    value.split('$').join('$$')];
}

// Values with a quote, a backslash or a line break, without their backslashes: a
// structured log may escape them any number of times.
const escapable = new Set<string>();
const bare = (value: string) => value.replaceAll('\\', '').replaceAll('\n', 'n');

// Compares without backslashes and maps a match back, so the time stays linear.
function redactEscaped(text: string): string {
  let out = text;
  for (const secret of escapable) {
    if (!out.includes('\\')) return out;
    const at: number[] = [];
    for (let i = 0; i < out.length; i++) if (out[i] !== '\\') at.push(i);
    const plain = out.replaceAll('\\', '');
    let result = '', from = 0;
    for (let hit = plain.indexOf(secret); hit >= 0; hit = plain.indexOf(secret, hit + secret.length)) {
      const start = hit ? at[hit - 1]! + 1 : 0;
      result += out.slice(from, start) + marker;
      from = at[hit + secret.length - 1]! + 1;
    }
    out = result + out.slice(from);
  }
  return out;
}

// A value that is itself the word a pattern looks for must not be replaced
// first: `password=…` would then no longer be recognised.
const triggers = /^(bearer|basic|token|secret|password|passwd|authorization|api[_-]?key|access[_-]?key)s?$/i;
const secretName = /TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|(^|_)PASS$|_PWD$|_KEY$|APIKEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|DATABASE_URL|WEBHOOK|DSN/i;
// Such a variable names where a secret is, or how long to wait for one.
const notValue = /(_FILE|_PATH|_DIR|_SOCK|_WAIT)$/;
const credentialUrl = /:\/\/[^\/\s]*:[^\/\s]*@/;

// A whole environment, such as an adopted Compose service's: only what looks
// secret, so that a host name or a port stays readable in an error.
export function registerEnv(env: Record<string, string | undefined>): void {
  registerSecrets(Object.entries(env).flatMap(([name, value]) =>
    value && (secretName.test(name) && !notValue.test(name) || credentialUrl.test(value)) ? [value] : []));
}
// Each App's values; `environments` names the Apps whose namespace is a whole environment.
export function registerApps(apps: Record<string, Record<string, string>>, environments: string[]): void {
  for (const [app, values] of Object.entries(apps)) environments.includes(app) ? registerEnv(values) : registerSecrets(Object.values(values));
}

export function registerSecrets(values: string[]): void {
  for (const value of values) {
    if (typeof value !== 'string' || value.length < 4 || triggers.test(value)) continue;
    for (const form of forms(value)) known.add(form);
    registered.add(value);
    fragments = undefined;
    if (/["'`$/\\\n]/.test(value) && bare(value).length >= 4) escapable.add(bare(value));
    // A multi-line value is also echoed one line at a time. The frame of a key is
    // no secret, and without it the pattern below misses another key's body.
    for (const line of value.split(/\r?\n/)) if (line.length >= 8 && !/^-----(BEGIN|END) /.test(line)) known.add(line);
  }
}

const patterns: [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----[\s\S]*?(-----END [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----|$)/g, '[private key]'],
  // The end of a key whose start was cut off by the tool that printed it.
  [/^[\s\S]*-----END [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----/g, '[private key]'],
  [/AGE-SECRET-KEY-1[0-9A-Z]+/gi, marker],
  [/\b(Bearer)\s+[^\s"',;]{4,}/gi, `$1 ${marker}`],
  [/(Authorization["']?\s*[:=]\s*["']?(?:Basic|Token)\s+)[^\s"',;]+/gi, `$1${marker}`],
  [/:\/\/[^\s/'"]+@/g, `://${marker}@`],
  [/:\/\/[^\s/'":@]*:[^\s'"]+@/g, `://${marker}@`],
  [/((?:password|passwd|secret|token|api[_-]?key|access[_-]?key)[A-Za-z0-9_-]*=)("[^"]*"|'[^']*'|[^\s,;&"']+)/gi, `$1${marker}`],
  [/("[A-Za-z0-9_-]*(?:password|passwd|secret|token)[A-Za-z0-9_-]*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, `$1"${marker}"`],
  [/^([ \t]*(?:-[ \t]+)?[A-Za-z0-9_-]*(?:password|passwd|secret|token)[A-Za-z0-9_-]*:[ \t]+)\S+[ \t]*$/gim, `$1${marker}`],
];

export function redact(text: string): string {
  let out = text;
  // Longest first, so a value inside another one cannot leave a remainder.
  for (const secret of [...known].sort((a, b) => b.length - a.length)) out = out.replaceAll(secret, marker);
  out = redactEscaped(out);
  for (const [pattern, replacement] of patterns) out = out.replace(pattern, replacement);
  return out;
}

// Starts a line quoted from an App's own log. An App may print a secret in any
// shape, so here every run of `runLength` characters that a secret also has is
// hidden, whatever stands around it.
export const quotedMark = '| ';
const runLength = 8, keyMark = '[private key]';
const registered = new Set<string>();
let fragments: { runs: Set<string>; short: string[] } | undefined;

// The parts of a value that are secret by themselves: the host and user of a
// connection URL are not, and an error is hard to read without them.
function secretParts(value: string): string[] {
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:([^:@\/]*)(?::(.*))?@)?[^\/?#]*(.*)$/is.exec(value);
  const [, user, password, rest = ''] = url ?? [];
  if (!url) return value.split(/\\n|\r?\n/).filter(line => !/^-----(BEGIN|END) /.test(line));
  if (password === undefined && user === undefined) return [rest];
  const query = [...rest.matchAll(/[?&]([^=&]+)=([^&#]+)/g)].filter(m => secretName.test(m[1]!)).map(m => m[2]!);
  const parts = [password || user!, ...query].filter(part => part !== user || !password);
  return parts.flatMap(part => { try { return [part, decodeURIComponent(part)]; } catch { return [part]; } });
}

function secretFragments() {
  if (fragments) return fragments;
  const runs = new Set<string>(), short = new Set<string>();
  for (const part of [...registered].flatMap(secretParts)) {
    if (part.length < 4 || triggers.test(part)) continue;
    if (bare(part).length < runLength) { short.add(bare(part).toLowerCase()); continue; }
    for (const form of [...forms(part), Buffer.from(part).toString('hex')]) {
      const text = bare(form).toLowerCase();
      for (let i = 0; i + runLength <= text.length; i++) runs.add(text.slice(i, i + runLength));
    }
  }
  return fragments = { runs, short: [...short].filter(Boolean) };
}

// `user:token` in base64, as a registry login is stored.
function hideEncoded(line: string): string {
  return line.replace(/[A-Za-z0-9+\/_-]{12,}/g, text => hideFragments(Buffer.from(text, 'base64').toString()).includes(marker) ? marker : text);
}

function hideFragments(line: string): string {
  const { runs, short } = secretFragments(), at: number[] = [];
  for (let i = 0; i < line.length; i++) if (line[i] !== '\\') at.push(i);
  const plain = at.map(i => line[i]!.toLowerCase().slice(0, 1)).join(''), hidden = new Uint8Array(line.length);
  const hide = (from: number, length: number) => hidden.fill(1, at[from]!, at[from + length - 1]! + 1);
  for (let i = 0; i + runLength <= plain.length; i++) if (runs.has(plain.slice(i, i + runLength))) hide(i, runLength);
  for (const value of short) for (let i = plain.indexOf(value); i >= 0; i = plain.indexOf(value, i + 1)) hide(i, value.length);
  let out = '';
  for (let i = 0; i < line.length; i++) if (!hidden[i]) out += line[i]; else if (!i || !hidden[i - 1]) out += marker;
  return out;
}

// Line by line, so that a key in the log cannot hide the cause beside it.
function redactQuoted(lines: string[]): string[] {
  const text = lines.map(line => line.slice(quotedMark.length)
    .replace(/(?<!\\)\\+(?:u([0-9a-f]{4})|x([0-9a-f]{2}))/gi, (_, u, x) => String.fromCharCode(parseInt(u ?? x, 16)).replace(/[\x00-\x1f\x7f]/, ' ')));
  const body = (line: string | undefined) => line !== undefined && /^\s*[A-Za-z0-9+\/=]+\s*$/.test(line);
  const key = text.map(line => body(line) && line.trim().length >= 60 && !/^\s*[0-9a-f]+\s*$/i.test(line));
  text.forEach((line, i) => {
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?![\s\S]*-----END )/.test(line)) for (let n = i + 1; body(text[n]); n++) key[n] = true;
    if (/^(?![\s\S]*-----BEGIN )[\s\S]*-----END [A-Z0-9 ]*PRIVATE KEY/.test(line)) for (let n = i - 1; n >= 0 && body(text[n]); n--) key[n] = true;
  });
  return text.map((line, i) => key[i] ? keyMark : ownLine.test(line) ? line : hideFragments(hideEncoded(redact(line))))
    .filter((line, i, all) => line !== keyMark || all[i - 1] !== keyMark)
    .map(line => quotedMark + line);
}

// The lines `candidateReport` adds itself, whole: numbers and a state, never a secret.
const ownLine = /^(?:container [a-z]+, exit code \d+(?:, out of memory)?, restarts \d+|\(a line of \d+ characters is left out\)|\d+ log lines? mentioning a password, token or secret not shown\. The failed container is removed; to read the full log, run the image with the same settings elsewhere\.)$/;
// How many lines `candidateReport` counted instead of showing.
export function hiddenLogLines(text: string): number {
  return [...text.matchAll(/^(?:\| )?(\d{1,2}) log lines? mentioning a password, token or secret not shown\./gm)].reduce((sum, m) => sum + Number(m[1]), 0);
}

export const maxTailLines = 20, maxTailBytes = 4096, maxQuotedLine = 300;
// Redacted as a whole, then cut: a cut first could leave half a secret.
export function failureTail(stderr: string): string {
  // Colour codes and terminal control characters carry nothing.
  const clean = stderr.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').split('\n');
  const lines: string[] = [];
  for (let from = 0, to = 0; from < clean.length; from = to) {
    const quoted = clean[from]!.startsWith(quotedMark);
    while (to < clean.length && clean[to]!.startsWith(quotedMark) === quoted) to++;
    const block = clean.slice(from, to);
    lines.push(...quoted ? redactQuoted(block).map(line => line.slice(0, maxQuotedLine)) : redact(block.join('\n')).split('\n'));
  }
  let tail = lines.map(line => line.trimEnd()).filter(Boolean).slice(-maxTailLines).join('\n');
  while (Buffer.byteLength(tail) > maxTailBytes) tail = tail.slice(Math.max(1, Buffer.byteLength(tail) - maxTailBytes));
  return tail;
}
