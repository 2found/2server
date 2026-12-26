# Redaction, the first part of the read-only program (read.py follows it in the
# file the server gets). Secret values are hidden in whole, in the shapes
# programs print them, and in long pieces; values under 4 characters are not.
import base64
import binascii
import bisect
import html
import json
import re
from urllib.parse import quote, quote_plus, unquote

MARK = '[redacted]'
KEY_MARK = '[private key]'
WINDOW = 16                       # a piece this long of a secret is hidden on its own
SECRET_NAME = re.compile(r'TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|(^|_)PASS$|_PWD$|_KEY$|APIKEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|DATABASE_URL|WEBHOOK|DSN', re.I)
NOT_A_VALUE = re.compile(r'(_FILE|_PATH|_DIR|_SOCK|_WAIT)$')
CREDENTIAL_URL = re.compile(r'://[^/\s]{0,256}:[^/\s]{0,512}@')
# A value that is itself the word a pattern looks for would give itself away.
TRIGGER = re.compile(r'(bearer|basic|token|secret|password|passwd|authorization|api[_-]?key|access[_-]?key)s?', re.I)
SEPARATORS = re.compile(r'[\s.;:,&?#@=/\\"\'`{}\[\]()<>|]+')
ENCODED = re.compile(r'[A-Za-z0-9+/_-]{8,}={0,2}')
# Every quantifier is bounded: log text is written by strangers, and an
# unbounded one can be made to take hours.
PATTERNS = [(re.compile(p, f), r) for p, f, r in [
    (r'-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z ]{0,20}-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z ]{0,20}-----|\Z)', 0, KEY_MARK),
    # The end of a key whose start `--tail` cut off.
    (r'^(?:[ \t]*[A-Za-z0-9+/=]{1,128}\n){1,100}[ \t]*-----END [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z ]{0,20}-----', re.M, KEY_MARK),
    (r'AGE-SECRET-KEY-1[0-9A-Z]{1,128}', re.I, MARK),
    (r'\b(Bearer)[ \t]{1,8}[^\s"\',;]{4,4096}', re.I, r'\1 ' + MARK),
    (r'(Authorization["\']?[ \t]{0,8}[:=][ \t]{0,8}["\']?(?:Basic|Token)[ \t]{1,8})[^\s"\',;]{1,4096}', re.I, r'\1' + MARK),
    (r'://[^\s/\'"]{1,512}@', 0, '://' + MARK + '@'),
    (r'://[^\s/\'":@]{0,256}:[^\s\'"]{1,512}@', 0, '://' + MARK + '@'),
    (r'((?:password|passwd|secret|token|api[_-]?key|access[_-]?key)[A-Za-z0-9_-]{0,64}=)("[^"\n]{0,4096}"|\'[^\'\n]{0,4096}\'|[^\s,;&"\']{1,4096})', re.I, r'\1' + MARK),
    (r'("[A-Za-z0-9_-]{0,64}(?:password|passwd|secret|token)[A-Za-z0-9_-]{0,64}"[ \t]{0,8}:[ \t]{0,8})"(?:[^"\\\n]|\\.){0,4096}"', re.I, r'\1"' + MARK + '"'),
]]
CONTROL_SEQUENCES = re.compile(r'\x1b(?:\[[0-?]{0,64}[ -/]{0,8}[@-~]|\][^\x07\x1b\n]{0,512}(?:\x07|\x1b\\)|[@-Z\\-_])')
CONTROLS = re.compile(r'[\x00-\x08\x0b-\x1f\x7f-\x9f]')


def forms(value):
    """Every shape a program is likely to print a value in."""
    raw = value.encode('utf-8', 'surrogatepass')
    encoded = base64.b64encode(raw).decode()
    urlsafe = base64.urlsafe_b64encode(raw).decode()
    percent = {quote(value, safe='', errors='replace'), quote(value, safe="!'()*", errors='replace'),
               quote(value, errors='replace'), quote_plus(value, errors='replace'), quote_plus(value, safe="!'()*", errors='replace'),
               quote(value, safe=";,/?:@&=+$#!'()*", errors='replace'), quote(value, safe='$&+=:@', errors='replace')}
    percent |= {re.sub(r'%[0-9A-F]{2}', lambda m: m[0].lower(), form) for form in percent}
    quoted = {json.dumps(value)[1:-1], json.dumps(value, ensure_ascii=False)[1:-1]}
    quoted |= {form.replace('/', '\\/') for form in quoted}
    return {value, encoded, encoded.rstrip('='), urlsafe.rstrip('='), raw.hex(), raw.hex().upper(),
            html.escape(value), value.replace("'", "'\\''"), value.replace('$', '$$'), *percent, *quoted}


class Redactor:
    def __init__(self):
        self.values = set()
        self._built = None

    def add(self, value):
        # Under 4 characters nothing is hidden: the holes would spell the value out.
        if not isinstance(value, str) or len(value) < 4 or len(value) > 65536 or TRIGGER.fullmatch(value) or value in self.values:
            return
        self.values.add(value)
        self._built = None
        url = re.match(r'[a-zA-Z][a-zA-Z0-9+.-]{0,32}://([^/?#\s]{0,512})@', value)
        if url:
            user, separator, password = url[1].partition(':')
            for part in (password if separator else user,):
                self.add(part)
                self.add(unquote(part))
        if '://' in value:
            for name, part in re.findall(r'[?&]([^=&#]{1,64})=([^&#\s]{1,4096})', value):
                if SECRET_NAME.search(name):
                    self.add(part)
        if '\n' in value:
            for line in value.splitlines():
                if len(line) >= 8 and not line.startswith('-----'):
                    self.add(line)

    def add_env(self, name, value):
        """A variable of a whole environment: only what looks secret."""
        if isinstance(value, str) and ((SECRET_NAME.search(name) and not NOT_A_VALUE.search(name)) or CREDENTIAL_URL.search(value)):
            self.add(value)

    def _build(self):
        starts, windows, escaped = {}, set(), set()
        for value in self.values:
            for form in forms(value):
                if len(form) >= 4:
                    starts.setdefault(form[:4], set()).add(form)
            for segment in SEPARATORS.split(value):
                for i in range(len(segment) - WINDOW + 1):
                    windows.add(segment[i:i + WINDOW])
            bare = value.replace('\\', '').replace('\n', 'n')
            if len(bare) >= 4 and re.search('["\'`$/\\\\\n]', value):
                escaped.add(bare)
        self._built = starts, windows, escaped
        return self._built

    def _spans(self, text):
        starts, windows, escaped = self._built or self._build()
        spans = []
        for i in range(len(text) - 3):
            for form in starts.get(text[i:i + 4], ()):
                if text.startswith(form, i):
                    spans.append((i, i + len(form)))
            if windows and text[i:i + WINDOW] in windows:
                spans.append((i, i + WINDOW))
        # A structured log may escape a value any number of times.
        if escaped and '\\' in text:
            at = [i for i, c in enumerate(text) if c != '\\']
            plain = text.replace('\\', '')
            for value in escaped:
                hit = plain.find(value)
                while hit >= 0:
                    spans.append((at[hit - 1] + 1 if hit else 0, at[hit + len(value) - 1] + 1))
                    hit = plain.find(value, hit + len(value))
        # Base64 of a longer string that contains a value, such as `user:password`.
        if self.values:
            spans += self._encoded(text)
        return spans

    def _encoded(self, text):
        raws = [value.encode('utf-8', 'surrogatepass') for value in self.values]
        shortest = min(len(raw) for raw in raws)
        # Everything decoded goes into one block, so each value is searched for once.
        parts, starts, tokens, size = [], [], [], 0
        for token in ENCODED.finditer(text):
            body = token[0].rstrip('=').replace('-', '+').replace('_', '/')
            for offset in range(4):
                part = body[offset:]
                part = part[:len(part) - (len(part) % 4 == 1)]
                if len(part) * 3 // 4 < shortest:
                    break
                try:
                    decoded = base64.b64decode(part + '=' * (-len(part) % 4))
                except (binascii.Error, ValueError):
                    continue
                parts.append(decoded)
                starts.append(size)
                tokens.append(token.span())
                size += len(decoded) + 1
        block, spans = b'\0'.join(parts), []
        for raw in raws:
            hit = block.find(raw)
            while hit >= 0:
                found = bisect.bisect_right(starts, hit) - 1
                spans.append(tokens[found])
                hit = block.find(raw, starts[found + 1] if found + 1 < len(starts) else len(block))
        return spans

    def __call__(self, text):
        """The whole text at once, never piece by piece: a value may lie across any cut."""
        spans = sorted(self._spans(text))
        out, done = [], 0
        for start, end in spans:
            if start >= done:
                out.append(text[done:start])
                out.append(MARK)
            done = max(done, end)
        out.append(text[done:])
        text = ''.join(out)
        for pattern, replacement in PATTERNS:
            text = pattern.sub(replacement, text)
        return text


def plain_text(raw):
    """Terminal sequences and control characters go first, so none can split a value."""
    return CONTROLS.sub('', CONTROL_SEQUENCES.sub('', raw.decode('utf-8', 'replace')))
