// What `server access add` accepts: one plain OpenSSH public key line. Nothing of
// the line but its type and key data reaches authorized_keys.
import { usageError } from '../../../shared/domain/codes';

export const readUser = 'two-read';
const keyName = /^[a-z][a-z0-9-]{0,31}$/;
export function parseKeyName(value: string | undefined): string {
  if (!value || !keyName.test(value)) throw usageError('A read key name is 1 to 32 lower-case letters, digits or -, starting with a letter');
  return value;
}

export interface PublicKey { type: string; line: string }
const types = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa'];
const accepted = 'Use an ed25519, ecdsa or RSA (3072 bits or more) public key: ssh-keygen -t ed25519 -f FILE';
export const minRsaBits = 3072;

// The strings of the SSH wire format, all of the blob or nothing.
function fields(blob: string): string[] | undefined {
  const found: string[] = [];
  let at = 0;
  while (at + 4 <= blob.length) {
    const length = [0, 1, 2, 3].reduce((sum, i) => sum * 256 + blob.charCodeAt(at + i), 0);
    at += 4;
    if (length > blob.length - at) return undefined;
    found.push(blob.slice(at, at += length));
  }
  return at === blob.length ? found : undefined;
}

// Messages never quote the input: it may be a private key.
export function parsePublicKey(text: string): PublicKey {
  if (/PRIVATE KEY|^PuTTY-User-Key-File/m.test(text)) throw usageError('This is a private key; pass the public key (the .pub file)', accepted);
  const line = text.replace(/\r?\n$/, '');
  if (text.length > 8192 || !line || /[\r\n\0]/.test(line)) throw usageError('The public key file must hold exactly one key line', accepted);
  const [type = '', data = '', ...comment] = line.split(' ');
  if (!types.includes(type)) throw usageError('The line does not start with an accepted key type; options before the key are not allowed', accepted);
  if (!/^[A-Za-z0-9 @._+=:\/-]{0,128}$/.test(comment.join(' '))) throw usageError('The comment of the key has characters that are not allowed; remove it');
  let blob: string | undefined;
  try { blob = /^[A-Za-z0-9+\/]{16,}={0,2}$/.test(data) ? atob(data) : undefined; } catch { blob = undefined; }
  const [named, first, second, ...rest] = (blob && fields(blob)) || [];
  const curve = type.slice('ecdsa-sha2-'.length);
  const bits = (value: string) => { const trimmed = value.replace(/^\0+/, ''); return trimmed ? trimmed.length * 8 - (Math.clz32(trimmed.charCodeAt(0)) - 24) : 0; };
  const fits = named === type && first !== undefined && !rest.length && (
    type === 'ssh-ed25519' ? first.length === 32 && second === undefined
    : type === 'ssh-rsa' ? second !== undefined && bits(second) <= 16384
    : first === curve && second !== undefined && second.length === ({nistp256: 65, nistp384: 97, nistp521: 133} as Record<string, number>)[curve]);
  if (!fits) throw usageError('The key data does not match its type', accepted);
  if (type === 'ssh-rsa' && bits(second!) < minRsaBits) throw usageError(`This RSA key has ${bits(second!)} bits; ${minRsaBits} is the minimum`, accepted);
  return {type, line: `${type} ${data}`};
}

export async function fingerprint(key: PublicKey): Promise<string> {
  const blob = Uint8Array.from(atob(key.line.split(' ')[1]!), c => c.charCodeAt(0));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', blob));
  return `SHA256:${btoa(String.fromCharCode(...digest)).replace(/=+$/, '')}`;
}
