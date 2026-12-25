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

export const maxTailLines = 20, maxTailBytes = 4096, maxQuotedLine = 300;
// Starts a line quoted from an App's own log.
export const quotedMark = '| ';
// Redacted as a whole, then cut: a cut first could leave half a secret.
export function failureTail(stderr: string): string {
  // Colour codes and terminal control characters carry nothing.
  const clean = stderr.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  const lines = redact(clean).split('\n').map(line => (line.startsWith(quotedMark) ? line.slice(0, maxQuotedLine) : line).trimEnd()).filter(Boolean);
  let tail = lines.slice(-maxTailLines).join('\n');
  while (Buffer.byteLength(tail) > maxTailBytes) tail = tail.slice(Math.max(1, Buffer.byteLength(tail) - maxTailBytes));
  return tail;
}
