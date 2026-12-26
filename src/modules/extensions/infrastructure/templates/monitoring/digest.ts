import { quote } from "../../../../../shared/infrastructure/process";
import type { Config } from "../../../../config/application/config";
import { doctorSource } from "../../../../server/infrastructure/doctor-probe";
import { extensionDoctorChecks } from "../../../application/contributions";
import { extensionProject } from '../../../application/stateful';
import { instanceRoot } from '../../../domain/instance';
import { discordHosts, discordPath } from './webhooks';

// The weekly digest: the same probe as `2srv doctor`, run by a root timer and
// posted to the App's first enabled Discord webhook. The webhook URL is read
// from alertmanager.yml (root only, written by 2server) and never leaves the
// process: not as an argument, not in output, not in an error. No resident
// process, and nothing on the VM is changed.
const digestSource = String.raw`
import sys
import unicodedata
from http.client import HTTPSConnection
from urllib.parse import urlencode

DIGEST_LIMIT = 1900  # Discord refuses more than 2000
DIGEST_HOSTS = ${JSON.stringify(discordHosts)}
DIGEST_PATH = ${JSON.stringify(discordPath)}
# What each finding means, for a reader who does not run the server.
DIGEST_TITLES = {
    'host-baseline': 'A security setting is not as it should be',
    'public-listener': 'A network port is open to the internet and should not be',
    'container-risk': 'A program has too much control over the server',
    'updates-security': 'Security updates are waiting',
    'updates-container-runtime': 'Updates are waiting for Docker, which runs the apps',
    'updates-stalled': 'Automatic updates have stopped',
    'reboot-required': 'The server needs a restart',
    'os-support': 'The operating system is near or past the end of its updates',
    'backup-missing': 'A database has never been backed up',
    'backup-old': 'A database backup is out of date',
    'backup-failed': 'The last database backup failed',
    'backup-off': 'A database is not backed up at all',
    'disk-space': 'A disk is almost full',
    'disk-inodes': 'A disk is running out of room for new files',
    'certificate-expiry': 'A website certificate (needed for https) is running out',
    'app-down': 'An app is not running',
    'app-not-ready': 'An app is running but not answering',
    'worker-app-unverified': 'An app on a second server is not health-checked',
    'node-silent': 'A second server cannot be reached',
    'alert-firing': 'Monitoring raised an alert',
    'network-link': 'An app is cut off from the web server or a service it uses',
    'retention': 'Old releases are piling up on the server',
    'lock-held': 'A command that was cut off still blocks changes to the server',
    'origin-pull-expiry': 'The certificate that proves requests come from Cloudflare is running out',
    'digest-failed': 'A weekly message is not being delivered',
}
# What each check looks at.
DIGEST_AREAS = {
    'host-baseline': 'security settings', 'updates': 'waiting updates', 'reboot': 'whether a restart is needed',
    'os-support': 'operating system support', 'disk': 'disk space', 'certificates': 'website certificates',
    'apps': 'whether the apps are running', 'network-link': 'the networks of isolated apps',
    'retention': 'old releases', 'lock': 'commands that were cut off', 'origin-pull': 'the Cloudflare certificate',
    'workers': 'the second servers', 'backup': 'database backups',
    'alerts': 'active alerts', 'digest': 'the weekly message',
}
DIGEST_GROUPS = {'critical': ('Urgent', 'urgent'), 'warning': ('To fix soon', 'to fix soon'), 'info': ('Good to know', 'for information')}

class DigestError(Exception):
    """Printed as it is: fixed text and an HTTP status only."""

def digest_size(text):
    return len(text.encode('utf-16-le', 'replace')) // 2  # never less than Discord counts

def digest_cut(text, limit):
    if digest_size(text) <= limit:
        return text
    return text.encode('utf-16-le', 'replace')[:2 * (limit - 1)].decode('utf-16-le', 'ignore').rstrip('\\') + '\u2026'

def digest_bare(text):
    # One line of visible characters: no control, direction or zero-width ones, no backtick.
    return ''.join(c for c in ' '.join(str(text).split()) if unicodedata.category(c)[0] != 'C').replace('\x60', "'")

def digest_inert(text, limit):
    # Names, labels and alert text are hostile: no markdown, mention, tag or link may act.
    out = re.sub(r'([\\*_~|\[\]])', r'\\\1', digest_bare(text))
    return digest_cut(out.replace('@', '@\u200b').replace('<', '<\u200b').replace('://', ':\u200b//'), limit)

def digest_code(text, limit):
    # A command or a docs path, to copy: nothing inside a code span acts.
    return '\x60%s\x60' % digest_cut(digest_bare(text), limit)

def digest_counts(findings):
    counts = ((sum(f['severity'] == severity for f in findings), words) for severity, (_, words) in DIGEST_GROUPS.items())
    return ', '.join('%d %s' % entry for entry in counts if entry[0])

def digest_since(since, now):
    try:
        at = datetime.strptime(str(since)[:19], '%Y-%m-%dT%H:%M:%S').replace(tzinfo=timezone.utc)
    except ValueError:
        return ''
    hours = int((now - at).total_seconds() // 3600)
    length = '%d days' % (hours // 24) if hours >= 48 else '%d hours' % hours if hours >= 2 else 'a short while'
    return '\n  Going on for at least %s (since %d %s).' % (length, at.day, at.strftime('%b'))

def digest_length(hours):
    if hours >= 48:
        return 'about %d days' % round(hours / 24)
    return 'about %d hours' % round(hours) if hours >= 2 else 'under 2 hours'

def digest_message(report, sent, active):
    """The whole message, at most DIGEST_LIMIT long. The end (what was not checked and how
    noisy the week was) always fits; findings fill the rest, most severe first."""
    now = datetime.strptime(report['checkedAt'], '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=timezone.utc)
    findings, unchecked = report['findings'], report['unchecked']
    problems = [f for f in findings if f['severity'] != 'info']
    if problems:
        verdict = 'Needs attention: %s.' % digest_counts(problems)
    elif unchecked:
        verdict = 'Nothing wrong was found, but not everything could be checked.'
    else:
        verdict = 'All good: %d checks ran, nothing to fix.' % len(report['checked'])
    head = ['**%s: weekly server check, %d %s**' % (digest_inert(report['server'], 60), now.day, now.strftime('%b %Y')), verdict]
    tail = []
    if unchecked:
        tail += ['', '**Could not check** (a problem there would be missed)']
        tail += ['\u2022 %s: %s' % (DIGEST_AREAS.get(u['id']) or digest_inert(u['id'], 40), digest_inert(u['reason'], 100)) for u in unchecked[:3]]
        if len(unchecked) > 3:
            tail.append('\u2022 and %d more' % (len(unchecked) - 3))
    count = 'could not be counted' if sent is None else 'about %d' % sent if sent else 'none'
    tail += ['', '**Alert messages sent in the last 7 days:** ' + count]
    if active:
        tail.append('Alerts that were active longest:')
        tail += ['\u2022 %s (%s): %s' % (MONITORING_ALERTS.get(name, 'a monitoring alert'), digest_inert(name, 60), digest_length(hours))
                 for name, hours in active]
    elif active is not None:
        tail.append('No alert was active.')
    if findings:
        tail += ['', 'Fix lines are for whoever runs the server: a \x602srv\x60 command, or a page of its documentation. '
                     '\x602srv doctor\x60 repeats this check at any time.']
    room = DIGEST_LIMIT - digest_size('\n'.join(head + tail))
    body, shown, group = [], 0, None
    for f in findings:
        lines = ['', '**%s**' % DIGEST_GROUPS[f['severity']][0]] if f['severity'] != group else []
        lines.append('\u2022 **%s**\n  %s%s\n  Fix: %s' % (
            DIGEST_TITLES.get(f['id'], 'Something needs attention'), digest_inert(f['summary'], 200),
            digest_since(f.get('firingSince'), now),
            # A docs page can be opened from the message; the brackets keep Discord from adding a preview.
            '<%s>' % f['fix'] if f['fix'].startswith(DOCS_URL) else digest_code(f['fix'], 130)))
        length = digest_size('\n'.join(lines)) + 1
        # Keep room to say how many are left out.
        if length > room - (150 if shown + 1 < len(findings) else 0):
            break
        body += lines
        room, shown, group = room - length, shown + 1, f['severity']
    rest = findings[shown:]
    if rest:
        body += ['', 'And %d more (%s). Run \x602srv doctor\x60 to see them all.' % (len(rest), digest_counts(rest))]
    return digest_cut('\n'.join(head + body + tail), DIGEST_LIMIT)

def digest_activity(ctx, prefix):
    """(alert messages sent in 7 days, the 3 alerts active longest as (name, hours));
    None for what could not be asked."""
    try:
        url = monitoring_prometheus(ctx, prefix) + '/api/v1/query?'
        def query(expression):
            return json.loads(ctx.http(url + urlencode({'query': expression})))['data']['result']
        total = 'sum(increase(alertmanager_notifications%s_total{integration="discord"}[7d]))'
        count = query('%s - (%s or vector(0))' % (total % '', total % '_failed'))
        sent = max(0, round(float(count[0]['value'][1]))) if count else None
        # One sample every 5 minutes while any alert of that name fired.
        steps = query('count_over_time((count by (alertname) (ALERTS{alertstate="firing"}))[7d:5m])')
        active = sorted(((r['metric']['alertname'], float(r['value'][1]) / 12) for r in steps), key=lambda a: (-a[1], a[0]))
        return sent, active[:3]
    except (Unavailable, ValueError, KeyError, IndexError, TypeError, ArithmeticError):
        return None, None

def digest_webhook(root):
    try:
        url = load(root + '/alertmanager.yml')['receivers'][0]['discord_configs'][0]['webhook_url']
        parts = urlsplit(url)
        if parts.scheme != 'https' or parts.netloc not in DIGEST_HOSTS or not re.fullmatch(DIGEST_PATH, parts.path) or parts.query or parts.fragment:
            raise ValueError('not a Discord webhook')
    except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError):
        raise DigestError('no Discord webhook is installed for this monitoring App') from None
    return parts

def digest_post(webhook, message):
    # Straight to Discord: no proxy, no redirect, no retry, nobody mentioned, no link previews.
    body = json.dumps({'username': '2server', 'content': message, 'allowed_mentions': {'parse': []}, 'flags': 4})
    connection = HTTPSConnection(webhook.netloc, timeout=15)
    try:
        connection.request('POST', webhook.path + '?wait=true', body,
                           {'Content-Type': 'application/json', 'User-Agent': 'DiscordBot (https://github.com/2found/2server, 1)'})
        status = connection.getresponse().status
    except Exception:
        raise DigestError('Discord did not answer; check the channel before sending again') from None
    finally:
        connection.close()
    if status not in (200, 204):
        raise DigestError('Discord answered %d' % status)

def digest_run(app, prefix, root, send):
    webhook = digest_webhook(root) if send else None
    report = probe()
    # A message that arrives answers "the last one was not delivered" by itself.
    report['findings'] = [f for f in report['findings'] if f['fix'] != '2srv app %s digest --apply' % app]
    message = digest_message(report, *digest_activity(context(), prefix))
    if not send:
        print(message)
        return
    digest_post(webhook, message)
    print('digest posted to Discord')

def digest_main(app, prefix, root, send):
    # Every failure is one fixed line: an exception message or a traceback may quote what was read.
    try:
        digest_run(app, prefix, root, send)
    except DigestError as error:
        sys.exit('digest not posted: %s' % error)
    except BaseException as error:
        sys.exit('digest failed (%s)' % type(error).__name__)
`;

/** The unit name of an App's digest service and timer. */
export const digestUnit = (c: Config) => extensionProject(c, 'digest');
const root = (c: Config) => instanceRoot(c, "/opt/2server/monitoring");
function digestOptions(c: Config) {
  const m = c.extensions.monitoring;
  const digest = typeof m === "object" ? m.digest : undefined;
  return digest?.enabled ? digest : undefined;
}
// The whole program: the probe with every template's checks, then the digest.
function digestProgram(c: Config, send: boolean): string {
  // JSON strings are Python strings; names are schema-validated.
  const args = [c.instance?.name ?? 'monitoring', digestUnit(c).slice(0, -'digest'.length), root(c)];
  return `${doctorSource(extensionDoctorChecks())}${digestSource}\ndigest_main(${args.map(a => JSON.stringify(a)).join(', ')}, send=${send ? 'True' : 'False'})`;
}

export function digestFiles(c: Config): Record<string, string> {
  const digest = digestOptions(c);
  if (!digest) return {};
  const day = digest.day[0]!.toUpperCase() + digest.day.slice(1);
  // /run stays writable: the audit's iptables, where it is the legacy one, locks there.
  return {
    "digest.py": `${digestProgram(c, true)}\n`,
    "digest.service": `[Unit]\nDescription=2server weekly digest to Discord\nAfter=docker.service\n[Service]\nType=oneshot\nNice=10\nIOSchedulingClass=idle\nProtectSystem=strict\nReadWritePaths=/run\nPrivateTmp=yes\nExecStart=/usr/bin/python3 -I -B ${root(c)}/digest.py\nTimeoutStartSec=420\n`,
    "digest.timer": `[Unit]\nDescription=2server weekly digest schedule\n[Timer]\nOnCalendar=${day} *-*-* ${String(digest.hour).padStart(2, '0')}:00:00 UTC\nPersistent=true\nUnit=${digestUnit(c)}.service\n[Install]\nWantedBy=timers.target\n`,
  };
}
/** Disables and deletes the timer, its stamp, the units and the program. */
export function digestRemove(c: Config): string {
  const unit = digestUnit(c);
  return `if [ -e /etc/systemd/system/${unit}.timer ] || [ -e /etc/systemd/system/${unit}.service ]; then
  systemctl disable --now ${unit}.timer 2>/dev/null || true
  systemctl stop ${unit}.service 2>/dev/null || true
  systemctl reset-failed ${unit}.service 2>/dev/null || true
  rm -f /etc/systemd/system/${unit}.service /etc/systemd/system/${unit}.timer /var/lib/systemd/timers/stamp-${unit}.timer
  systemctl daemon-reload
fi
rm -f ${root(c)}/digest.py ${root(c)}/digest.service ${root(c)}/digest.timer`;
}
// Only the timer is enabled: a deploy never posts.
export function digestInstall(c: Config): string {
  if (!digestOptions(c)) return digestRemove(c);
  const unit = digestUnit(c);
  return `install -m 644 ${root(c)}/digest.service /etc/systemd/system/${unit}.service
install -m 644 ${root(c)}/digest.timer /etc/systemd/system/${unit}.timer
systemctl daemon-reload
systemctl enable --now ${unit}.timer`;
}
/** For remote(): prints the message, or posts it now with `send`. */
export function digestScript(c: Config, send: boolean): string {
  // Python reads its program from the rest of the script, so it must come last. Not a
  // heredoc: past 64 KiB bash puts one in a file in /tmp, and a full disk is when this is needed.
  return `set -euo pipefail
test "$(cat /opt/2server/edge/owner)" = ${quote(c.name)}
python3 -I -B -
${digestProgram(c, send)}
${send ? `# Only after a post: digest_main exits on a failure.\nsubprocess.run(['systemctl', 'reset-failed', '${digestUnit(c)}.service'], capture_output=True)\n` : ''}`;
}
