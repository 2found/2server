import { CliError } from '../../../shared/domain/errors';
import { type DoctorReport, reportSchema } from '../domain/doctor';
import { networkLinkCheck } from './doctor-network';
import { originPullCheck } from './doctor-origin-pull';
import { retentionChecks } from './doctor-retention';
import { hardenedChecks, securityAuditScript } from './hardening';

// The one program that looks at a server and decides what is wrong: `2srv doctor`
// pipes it over SSH and the weekly digest runs the same source on the VM, so the
// two cannot disagree. Python 3.10+, standard library only. It changes nothing
// and reads no secret: server.json and state records, never snapshot.json, .env
// or key.pem, and `docker inspect` only with --format. (The host audit it reuses
// reads Docker's own record of each container and prints only names and ports.)
//
// A template adds checks as Python source in Extension.doctorCheck:
//   @check('backup')            # id in `checked` and `unchecked`; last=True runs after every other check
//   def postgres_backup(ctx):   # all checks share one module: prefix helpers with the template name
//     ctx.now                   # epoch seconds of this probe
//     ctx.server                # parsed control/current/server.json, or None
//     ctx.desired()             # the same, but Unavailable when None
//     ctx.finding(id, severity, subject, summary, fix, alerts=[('AlertName', {'label': 'value'})])
//         severity is critical, warning or info. `alerts` name the firing alerts that repeat this
//         finding; every label listed must be equal, and '' means the alert has no such label.
//     ctx.unchecked(id, reason) # could not look. Fixed text and config names, never stderr or an exception
//     ctx.run(argv, timeout)    # stdout of a command that exits 0, else raises Unavailable
//     ctx.http(url)             # GET, no proxy, no redirect, 5 s: the body of a 2xx, else Unavailable
//     ctx.findings              # what earlier checks found
//     ctx.firing(labels, since) # marks the findings this alert (labels with alertname) repeats
//                               # with firingSince; False when it repeats none
//   Return False when this server has no such part; it is then not listed as checked.
// An exception inside a check becomes `unchecked` with the check id; the others still run.
// context(now=None) gives a program outside probe() the same ctx.

const program = () => String.raw`import json
import os
import re
import subprocess
import time
from calendar import timegm
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from http.client import HTTPConnection, HTTPException
from urllib.parse import urlsplit

ROOT = '/opt/2server'
DOCS_URL = 'https://2found.dev/docs/2server/'
NO_SERVER = 'control/current/server.json is missing or unreadable'
SEVERITIES = ('critical', 'warning', 'info')
REPORTED = ('id', 'severity', 'subject', 'summary', 'fix', 'firingSince')
BODY_LIMIT = 4 * 1024 * 1024
CHECKS = []

class Unavailable(Exception):
    """A check could not look. The message is printed as the reason: fixed text only."""

def check(name, last=False):
    def register(function):
        CHECKS.append((last, name, function))
        return function
    return register

def clean(text, limit=300):
    # Names, labels and alert times come from the VM: no control characters, bounded.
    return ''.join(c if c.isprintable() else '?' for c in str(text))[:limit]

class Context:
    def __init__(self, now):
        self.now = now
        self.server = None
        self.findings = []
        self.missed = []
        self.misses = 0
        self._audit = None

    def desired(self):
        if self.server is None:
            raise Unavailable(NO_SERVER)
        return self.server

    def finding(self, id, severity, subject, summary, fix, alerts=()):
        if severity not in SEVERITIES:
            raise ValueError('unknown severity')
        # Who reads this has the command, not the repository: a docs page becomes its public address.
        fix = re.sub(r'^docs/([a-z-]+)\.md(#[a-z-]+)?$', lambda m: DOCS_URL + m[1] + '/' + (m[2] or ''), fix)
        entry = {'id': id, 'severity': severity, 'subject': clean(subject), 'summary': clean(summary),
                 'fix': clean(fix), 'alerts': [(name, dict(labels)) for name, labels in alerts]}
        self.findings.append(entry)
        return entry

    def unchecked(self, id, reason):
        self.misses += 1
        item = {'id': id, 'reason': clean(reason)}
        if item not in self.missed:
            self.missed.append(item)

    def firing(self, labels, since):
        repeated = False
        for finding in self.findings:
            for name, wanted in finding['alerts']:
                if name == labels.get('alertname') and all(labels.get(k, '') == v for k, v in wanted.items()):
                    repeated = True
                    if not finding.get('firingSince') or clean(since) < finding['firingSince']:
                        finding['firingSince'] = clean(since)
        return repeated

    def run(self, argv, timeout, input=None, env=None):
        options = {'stdin': subprocess.DEVNULL} if input is None else {'input': input.encode()}
        try:
            done = subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout,
                                  env={**os.environ, 'LC_ALL': 'C', **(env or {})}, **options)
        except FileNotFoundError:
            raise Unavailable(argv[0] + ' is not installed') from None
        except subprocess.TimeoutExpired:
            raise Unavailable(argv[0] + ' did not answer in time') from None
        if done.returncode:
            raise Unavailable(argv[0] + ' failed')
        return done.stdout.decode('utf-8', 'replace')

    def http(self, url, timeout=5):
        connection = None
        try:
            parts = urlsplit(url)
            if parts.scheme != 'http' or not parts.hostname:
                raise Unavailable('not an HTTP address')
            connection = HTTPConnection(parts.hostname, parts.port or 80, timeout=timeout)
            connection.request('GET', (parts.path or '/') + ('?' + parts.query if parts.query else ''))
            response = connection.getresponse()
            if not 200 <= response.status < 300:
                raise Unavailable('the answer was not 2xx')
            body, deadline = bytearray(), time.monotonic() + timeout
            while len(body) < BODY_LIMIT:
                chunk = response.read1(65536)
                if not chunk:
                    break
                body += chunk
                if time.monotonic() > deadline:
                    raise Unavailable('the answer took too long')
            return body.decode('utf-8', 'replace')
        except (OSError, HTTPException, ValueError):
            raise Unavailable('no answer') from None
        finally:
            if connection:
                connection.close()

    def audit(self):
        """The host audit of "server harden", run once: [(metric, labels, value)]."""
        if self._audit is None:
            try:
                lines = parse_audit(self.run(['bash', '-s'], 150, input=AUDIT, env={'SECURITY_APT_ARGS': NO_APT_CACHE}))
                if not audit_checks(lines):
                    raise Unavailable('the host audit returned no checks')
                self._audit = lines
            except Unavailable as error:
                self._audit = error
        if isinstance(self._audit, Unavailable):
            raise self._audit
        return self._audit

def context(now=None):
    ctx = Context(time.time() if now is None else now)
    try:
        data = load(ROOT + '/control/current/server.json')
        if data.get('version') == 1 and re.fullmatch(r'[a-z][a-z0-9-]*', data.get('name') or ''):
            ctx.server = data
    except (OSError, ValueError, AttributeError, TypeError):
        pass
    return ctx

def load(path):
    with open(path) as handle:
        return json.load(handle)

def listing(path):
    try:
        return sorted(os.listdir(path))
    except FileNotFoundError:
        return []

# Without these apt rewrites its package caches during a simulation.
NO_APT_CACHE = '-o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache='
AUDIT_LINE = re.compile(r'^([a-z_][a-z0-9_]*)(?:\{([^}]*)\})? (-?[0-9.]+)$')

def parse_audit(text):
    found = (AUDIT_LINE.match(raw.strip()) for raw in text.split('\n'))
    return [(m[1], dict(re.findall(r'([a-z_]+)="([^"]*)"', m[2] or '')), float(m[3])) for m in found if m]

def audit_checks(lines):
    return {labels['check']: value == 1 for name, labels, value in lines if name == 'two_security_check'}

@check('host-baseline')
def host_baseline(ctx):
    lines = ctx.audit()
    checks = audit_checks(lines)
    for name, passed in checks.items():
        if name == 'apt:simulation':
            continue  # "updates" answers for it
        if name == 'ssh:effective_config':
            if not passed:
                ctx.unchecked('host-baseline', 'the effective SSH configuration could not be read (sshd -T)')
        elif not passed:
            fix = '2srv server harden --apply' if HARDENED.match(name) else 'docs/operator-guide.md#host-security-baseline'
            ctx.finding('host-baseline', 'critical', name, 'security check %s fails' % name, fix,
                        alerts=[('SecurityBaselineDrift', {'check': name})])
    for name, labels, _ in lines:
        if name == 'two_security_public_listener':
            port, proto = labels['port'], labels['proto']
            ctx.finding('public-listener', 'critical', '%s/%s (%s)' % (port, proto, labels.get('process', 'unknown')),
                        'port %s/%s listens beyond loopback and is not allowed' % (port, proto),
                        'docs/reliability.md#host-security-audit', alerts=[('UnexpectedPublicListener', {'port': port, 'proto': proto})])
        elif name == 'two_security_container_risk':
            container, risk = labels['container'], labels['risk']
            ctx.finding('container-risk', 'critical', container, 'container %s runs with %s' % (container, risk),
                        'docs/reliability.md#host-security-audit', alerts=[('InsecureContainer', {'container': container, 'risk': risk})])
    # The audit prints nothing when these fail, which would read as "nothing found".
    if not any(name.startswith('sysctl:') for name in checks):
        ctx.unchecked('host-baseline', 'kernel settings could not be read (sysctl)')
    for argv, what in ((['ss', '-Hlntup'], 'listening ports could not be listed (ss)'),
                       (['jq', '--version'], 'published ports and container risks could not be read (jq)')):
        try:
            ctx.run(argv, 10)
        except Unavailable:
            ctx.unchecked('host-baseline', what)
    try:
        ids = ctx.run(['docker', 'ps', '-q'], 10).split()
        if ids:
            ctx.run(['docker', 'inspect', '--format', '{{.Id}}', *ids], 20)
    except Unavailable:
        ctx.unchecked('host-baseline', 'containers could not be inspected (docker)')

STALLED_SECONDS = 259200  # the UnattendedUpgradesStale rule

@check('updates')
def updates(ctx):
    lines = ctx.audit()
    pending = {labels['kind']: int(value) for name, labels, value in lines if name == 'two_security_updates_pending'}
    if not audit_checks(lines).get('apt:simulation') or 'security' not in pending or 'container_runtime' not in pending:
        ctx.unchecked('updates', 'pending updates could not be listed (apt-get)')
    elif 'security_held' not in pending or 'container_runtime_held' not in pending:
        ctx.unchecked('updates', 'updates of packages on hold could not be listed (apt-get)')
    def waiting(kind):
        held = max(0, pending.get(kind + '_held', 0))
        total = pending.get(kind, 0) + held
        return total, ' (%d on hold, never installed by itself)' % held if held else ''
    total, hold = waiting('security')
    if total:
        ctx.finding('updates-security', 'warning', 'os', '%d OS security update(s) pending%s' % (total, hold),
                    'docs/doctor.md#updates-security', alerts=[('SecurityUpdatesPending', {})])
    total, hold = waiting('container_runtime')
    if total:
        ctx.finding('updates-container-runtime', 'warning', 'docker',
                    '%d container runtime update(s) pending%s' % (total, hold),
                    'docs/doctor.md#updates-container-runtime', alerts=[('ContainerRuntimeUpdatePending', {})])
    last = [value for name, _, value in lines if name == 'two_security_unattended_upgrades_last_run_timestamp_seconds']
    if not last:
        # A new server has no stamp yet, and it must still be able to be healthy.
        if audit_checks(lines).get('apt:unattended_upgrades'):
            managed = ctx.now - os.stat(ROOT + '/edge/owner').st_mtime
            ctx.finding('updates-stalled', 'warning' if managed > STALLED_SECONDS else 'info', 'unattended-upgrades', 'automatic security updates have not run yet',
                        'docs/doctor.md#updates-stalled')
        else:
            ctx.unchecked('updates', 'no unattended-upgrades run is recorded yet')
    elif ctx.now - last[0] > STALLED_SECONDS:
        ctx.finding('updates-stalled', 'warning', 'unattended-upgrades',
                    'unattended-upgrades last ran %d days ago' % ((ctx.now - last[0]) // 86400),
                    'docs/doctor.md#updates-stalled', alerts=[('UnattendedUpgradesStale', {})])

@check('reboot')
def reboot(ctx):
    required = [value for name, _, value in ctx.audit() if name == 'two_security_reboot_required']
    if not required:
        raise Unavailable('the host audit did not say whether a reboot is needed')
    if required[0] == 1:
        ctx.finding('reboot-required', 'warning', 'host', 'a newer kernel or library needs a reboot to take effect',
                    'docs/doctor.md#reboot-required', alerts=[('HostRebootRequired', {})])

# Last day of standard support and of free security updates, from the vendors:
# https://www.debian.org/releases/ and https://ubuntu.com/about/release-cycle
# (Ubuntu names only the month, so its first day is used).
SUPPORT = {('debian', '12'): ('2026-07-11', '2028-06-30'), ('debian', '13'): ('2028-08-09', '2030-06-30'),
           ('ubuntu', '22.04'): ('2027-05-01', '2027-05-01'), ('ubuntu', '24.04'): ('2029-05-01', '2029-05-01')}
SUPPORT_NOTICE = timedelta(days=180)

@check('os-support')
def os_support(ctx):
    values = {}
    with open('/etc/os-release') as handle:
        for line in handle:
            key, _, value = line.strip().partition('=')
            values[key] = value.strip('"\'')
    release = (values.get('ID'), values.get('VERSION_ID'))
    if release not in SUPPORT:
        raise Unavailable('this OS release is not in the support table')
    standard, free = (date.fromisoformat(day) for day in SUPPORT[release])
    today = datetime.fromtimestamp(ctx.now, timezone.utc).date()
    name = '%s %s' % release
    if today > free:
        severity, summary = 'critical', '%s has had no free security updates since %s' % (name, free)
    elif today >= free - SUPPORT_NOTICE:
        severity, summary = 'warning', 'free security updates for %s end on %s' % (name, free)
    elif today >= standard - SUPPORT_NOTICE:
        severity, summary = 'info', 'standard support for %s %s on %s; free updates continue until %s' % (
            name, 'ended' if today > standard else 'ends', standard, free)
    else:
        return
    ctx.finding('os-support', severity, name, summary, 'docs/move-master.md')

DISK_WARNING = 0.10  # the DiskPressure and HostInodesLow rules
DISK_CRITICAL = 0.05

@check('disk')
def disk(ctx):
    mounts = {}
    with open('/proc/mounts') as handle:
        for line in handle:
            source, target, kind = line.split()[:3]
            # Read-only media are full by design. One mount per device: bind mounts repeat it.
            if not source.startswith('/dev/') or kind in ('squashfs', 'iso9660', 'udf'):
                continue
            target = re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), target)
            if source not in mounts or len(target) < len(mounts[source]):
                mounts[source] = target
    if not mounts:
        raise Unavailable('no disk mounts were listed')
    for mount in sorted(mounts.values()):
        try:
            stat = os.statvfs(mount)
        except OSError:
            ctx.unchecked('disk', 'could not read the free space of ' + mount)
            continue
        if stat.f_blocks and stat.f_bavail / stat.f_blocks < DISK_WARNING:
            free = stat.f_bavail / stat.f_blocks
            ctx.finding('disk-space', 'critical' if free < DISK_CRITICAL else 'warning', mount,
                        'only %d%% of %s is free' % (int(free * 100), mount), 'docs/doctor.md#disk-space',
                        alerts=[('DiskPressure', {'mountpoint': mount})])
        if stat.f_files and stat.f_ffree / stat.f_files < DISK_WARNING:
            ctx.finding('disk-inodes', 'warning', mount,
                        'only %d%% of the inodes of %s are free' % (int(stat.f_ffree / stat.f_files * 100), mount),
                        'docs/doctor.md#disk-inodes', alerts=[('HostInodesLow', {'mountpoint': mount})])

CERT_WARNING_DAYS = 30  # a deploy reuses a certificate until then
CERT_CRITICAL_DAYS = 7

@check('certificates')
def certificates(ctx):
    edge = ROOT + '/edge/current'
    try:
        sites = os.listdir(edge + '/sites')
    except OSError:
        raise Unavailable('the published sites could not be listed') from None
    # Only published names: a retired domain leaves its tls directory behind.
    # A dot file is not a site: archives made on macOS leave "._NAME.caddy" beside it.
    names = sorted(site[:-len('.caddy')] for site in sites if site.endswith('.caddy') and not site.startswith('.'))
    if not names:
        return False
    for name in names:
        try:
            answer = ctx.run(['openssl', 'x509', '-noout', '-enddate', '-in', '%s/tls/%s/cert.pem' % (edge, name)], 10)
            end = datetime.strptime(answer.strip().partition('=')[2], '%b %d %H:%M:%S %Y %Z')
        except (Unavailable, ValueError):
            ctx.unchecked('certificates', 'could not read the certificate of ' + name)
            continue
        days = (end.replace(tzinfo=timezone.utc).timestamp() - ctx.now) / 86400
        if days < CERT_WARNING_DAYS:
            summary = 'the certificate of %s has expired' % name if days <= 0 else 'the certificate of %s expires in %d day(s)' % (name, days)
            ctx.finding('certificate-expiry', 'critical' if days < CERT_CRITICAL_DAYS else 'warning', name, summary,
                        '2srv deploy -f DOMAIN_FILE --apply')

APP_NAME = re.compile(r'[a-z0-9][a-z0-9-]*')
KEY_NAME = re.compile(r'[a-z][a-zA-Z0-9-]*')
CONTAINER_NAME = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9_.-]*')
# Bundles that predate extensions/<name>; the runtime collector has the same two.
LEGACY_ROOTS = {'monitoring': 'monitoring', 'imageProxy': 'imgproxy'}
STARTING_LIMIT = 120
RESTART_LIMIT = 3  # restarts, the last one within RESTART_SECONDS: as the ContainerRestartLoop alert
RESTART_SECONDS = 600
CONFIRM_SECONDS = 5
# No .Config beyond the owner label: a container's environment holds secrets.
INSPECT = ('{"name":{{json .Name}},"running":{{json .State.Running}},"status":{{json .State.Status}},'
           '"health":{{if .State.Health}}{{json .State.Health.Status}}{{else}}""{{end}},"startedAt":{{json .State.StartedAt}},"restarts":{{json .RestartCount}},'
           '"owner":{{json (index .Config.Labels "io.2server.owner")}},"networks":{{json .NetworkSettings.Networks}}}')

def saved_apps(ctx):
    """(app, color, saved App) of every App on this master that serves a generation."""
    for app in listing(ROOT + '/apps'):
        root = ROOT + '/apps/' + app
        if not APP_NAME.fullmatch(app) or not os.path.isfile(root + '/current'):
            continue
        try:
            with open(root + '/current') as handle:
                color = handle.read().strip()
            if color not in ('blue', 'green'):
                raise ValueError(color)
            spec = load('%s/%s.json' % (root, color))
            if not isinstance(spec, dict):
                raise ValueError(app)
        except (OSError, ValueError):
            ctx.unchecked('apps', 'unreadable generation records of ' + app)
            continue
        yield app, color, spec

def replica_name(ctx, app, color, index):
    return 'two-%s-%s-%s%s' % (ctx.server['name'], app, color, '-%d' % (index + 1) if index else '')

def expected_containers(ctx):
    """What should run on this VM, by the rules of the runtime collector: {container: facts},
    where the first rule naming a container wins, and the configured apps without a bundle."""
    server, wanted, unbuilt = ctx.desired(), {}, []

    def want(container, app, owned=False, port=None, path=None):
        if not CONTAINER_NAME.fullmatch(str(container)):
            ctx.unchecked('apps', 'an invalid container name of ' + str(app))
            return
        wanted.setdefault(container, {'app': app, 'owned': owned, 'port': port, 'path': path})

    want((server.get('edge') or {}).get('container') or 'caddy', None)
    for app, color, spec in saved_apps(ctx):
        try:
            compose, count = spec.get('compose'), spec.get('replicas')
            port = spec.get('port') if (spec.get('kind') or 'service') == 'service' else None
            for index in range(1 if count is None else min(count, 32)):
                want(compose['containers'][color] if compose else replica_name(ctx, app, color, index), app,
                     owned=not compose, port=port, path=spec.get('healthPath') or '/healthz')
        except (KeyError, TypeError, AttributeError):
            ctx.unchecked('apps', 'unreadable generation records of ' + app)
    extensions = server.get('extensions') or {}
    installed = [(key, 'extensions/' + key) for key in [*(server.get('extensionApps') or {}), *(extensions.get('services') or {})]]
    installed += [(key, LEGACY_ROOTS.get(key, 'extensions/' + key)) for key, value in extensions.items()
                  if value is not None and value is not False and key not in ('services', 'webhooks', 'alertWebhookEnv')]
    for key, path in installed:
        root = '%s/%s' % (ROOT, path)
        if not KEY_NAME.fullmatch(key):
            ctx.unchecked('apps', 'an invalid app name in the server configuration')
            continue
        if os.path.isfile(root + '/retired'):
            continue
        bundle = next((p for p in (root + '/current/compose.json', root + '/compose.json') if os.path.isfile(p)), None)
        if bundle is None:
            unbuilt.append(key)
            continue
        try:
            names = [service['container_name'] for service in load(bundle)['services'].values()]
            if not names:
                raise ValueError(key)
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            ctx.unchecked('apps', 'unreadable Compose bundle of ' + key)
            continue
        for name in names:
            want(name, key)
    for app in listing(ROOT + '/extensions'):
        root = ROOT + '/extensions/' + app
        if KEY_NAME.fullmatch(app) and os.path.isfile(root + '/current/extension.json') and not os.path.isfile(root + '/retired'):
            want('two-%s-%s' % (server['name'], app), app, owned=True)
    return wanted, unbuilt

def inspect(ctx, names):
    """{container: record, or None when it is there but could not be read}; no key: missing."""
    present = set(ctx.run(['docker', 'ps', '-a', '--format', '{{.Names}}'], 10).split())
    listed = [name for name in names if name in present]
    if not listed:
        return {}
    command = ['docker', 'inspect', '--format', INSPECT]
    try:
        answer = ctx.run(command + listed, 20)
    except Unavailable:
        answer = ''  # one of them went away: ask one at a time
        for name in listed:
            try:
                answer += ctx.run(command + [name], 5)
            except Unavailable:
                pass
    records = dict.fromkeys(listed)
    for line in answer.splitlines():
        try:
            record = json.loads(line)
            records[record['name'].lstrip('/')] = record
        except (ValueError, KeyError, TypeError, AttributeError):
            pass
    return records

def down(ctx, facts, record):
    if facts['owned'] and record['owner'] != ctx.server['name']:
        return 'is not a container of this server'
    if not record['running'] or record['status'] in ('restarting', 'paused'):
        return 'is not running'
    if record['health'] == 'unhealthy':
        return 'is unhealthy'
    age = ctx.now - timegm(time.strptime(record['startedAt'][:19], '%Y-%m-%dT%H:%M:%S'))
    if record['restarts'] > RESTART_LIMIT and age < RESTART_SECONDS:
        return 'keeps restarting (%d times so far)' % record['restarts']
    if record['health'] == 'starting' and age > STARTING_LIMIT:
        return 'has been starting for more than 2 minutes'
    return None

def ready(ctx, url):
    try:
        ctx.http(url)
        return True
    except Unavailable:
        return False

def placed_replicas(ctx):
    """(app, color, saved App, node, address, ports) of the replicas recorded on workers."""
    addresses = {node['name']: node['address'] for node in (ctx.desired().get('cluster') or {}).get('nodes') or []}
    for app, color, spec in saved_apps(ctx):
        path = '%s/apps/%s/%s.nodes.json' % (ROOT, app, color)
        if not os.path.isfile(path):
            continue
        try:
            nodes = sorted((node, [int(port) for port in ports]) for node, ports in load(path).items())
        except (OSError, ValueError, TypeError, AttributeError):
            ctx.unchecked('apps', 'unreadable node records of ' + app)
            continue
        for node, ports in nodes:
            # What a removed node held went with it.
            if ports and node in addresses:
                yield app, color, spec, node, addresses[node], ports

def read_apps(ctx):
    """One look at every App: ({(id, subject): finding} of what is wrong, [notes])."""
    wanted, unbuilt = expected_containers(ctx)
    records = inspect(ctx, list(wanted))
    network = (ctx.server.get('edge') or {}).get('network') or 'edge'
    problems, notes, asked = {}, [], []

    def problem(id, subject, summary, fix, alerts=()):
        problems[(id, subject)] = (id, 'critical', subject, summary, fix, list(alerts))

    for key in unbuilt:
        problem('app-down', key, '%s is configured but has no installed bundle' % key,
                '2srv deploy -f APP_FILE --apply', [('ExtensionConfigMissing', {'app': key})])
    for name, facts in wanted.items():
        app, record = facts['app'], records.get(name)
        subject = '%s (%s)' % (app, name) if app else name
        fix = '2srv app %s logs' % app if app else 'docs/reliability.md#monitoring-and-operational-checks'
        if app == 'imageProxy':
            fix = '2srv logs extension image-proxy'  # an App name has no capitals
        gone = [(alert, {'container': name}) for alert in ('ContainerUnavailable', 'AppNotReady', 'ContainerRestartLoop')]
        if name not in records:
            problem('app-down', subject, '%s is missing' % name, fix, gone)
        elif record is None:
            ctx.unchecked('apps', 'could not inspect ' + name)
        elif down(ctx, facts, record):
            problem('app-down', subject, '%s %s' % (name, down(ctx, facts, record)), fix, gone)
        elif facts['port'] and record['health'] != 'starting':
            nets = record['networks'] or {}  # an isolated App has a network of its own
            address = (nets.get(network) or nets.get('two-%s-%s-net' % (ctx.server.get('name'), app)) or {}).get('IPAddress') or ''
            asked.append(('http://%s:%s%s' % (address, facts['port'], facts['path']), subject,
                          '%s does not answer %s with 2xx' % (name, facts['path']), fix, [('AppNotReady', {'container': name})]))
    for app, color, spec, node, address, ports in placed_replicas(ctx):
        if (spec.get('kind') or 'service') != 'service':
            notes.append(('worker-app-unverified', 'info', '%s on %s' % (app, node),
                          'the health of the %s replicas on %s is not checked from the master' % (app, node), '2srv node status %s' % node))
            continue
        path = spec.get('healthPath') or '/healthz'
        for index, port in enumerate(ports):
            name = replica_name(ctx, app, color, index)
            # No alerts: the collector asks only this VM, where the same name may run too.
            asked.append(('http://%s:%d%s' % (address, port, path), '%s (%s on %s)' % (app, name, node),
                          '%s on %s does not answer %s with 2xx' % (name, node, path), '2srv app %s logs' % app, []))
    if asked:
        with ThreadPoolExecutor(8) as pool:
            answers = list(pool.map(lambda target: ready(ctx, target[0]), asked))
        for (_, subject, summary, fix, alerts), answered in zip(asked, answers):
            if not answered:
                problem('app-not-ready', subject, summary, fix, alerts)
    return problems, notes

@check('apps')
def apps(ctx):
    problems, notes = read_apps(ctx)
    if problems:
        time.sleep(CONFIRM_SECONDS)  # a release may switch between two reads
        again, notes = read_apps(ctx)
        problems = {key: value for key, value in again.items() if key in problems}
    for found in [*problems.values(), *notes]:
        ctx.finding(*found)

LINK_DOWN_SECONDS = 180  # as "node status" and the ClusterNodeSilent rule

@check('workers')
def workers(ctx):
    nodes = (ctx.desired().get('cluster') or {}).get('nodes') or []
    if not nodes:
        return False
    # Public keys and handshake times only; "dump" would print the private key.
    seen = dict(line.split()[:2] for line in ctx.run(['wg', 'show', 'two0', 'latest-handshakes'], 10).splitlines() if line.strip())
    for node in nodes:
        at = int(seen.get(node['publicKey'], 0))
        if not at or ctx.now - at > LINK_DOWN_SECONDS:
            summary = 'no WireGuard handshake with %s for %d s' % (node['name'], ctx.now - at) if at else '%s never made a WireGuard handshake' % node['name']
            ctx.finding('node-silent', 'critical', node['name'], summary, '2srv node status %s' % node['name'],
                        alerts=[('ClusterNodeSilent', {'node': node['name']})])

def server_name(ctx):
    if ctx.server:
        return ctx.server['name']
    try:
        with open(ROOT + '/edge/owner') as handle:
            return clean(handle.read().strip().split(':')[0]) or 'unknown'
    except OSError:
        return 'unknown'

def probe(now=None):
    ctx = context(now)
    checked = []
    for _, name, function in sorted(CHECKS, key=lambda entry: entry[0]):
        misses = ctx.misses
        try:
            present = function(ctx)
        except Unavailable as error:
            ctx.unchecked(name, str(error))
            continue
        except Exception as error:
            # The class name only: a message may quote what the check read.
            ctx.unchecked(name, 'the check failed (%s)' % type(error).__name__)
            continue
        if present is not False and ctx.misses == misses:
            checked.append(name)
    findings = sorted(ctx.findings, key=lambda f: (SEVERITIES.index(f['severity']), f['id'], f['subject']))
    return {'server': server_name(ctx), 'checkedAt': datetime.fromtimestamp(ctx.now, timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
            'healthy': not ctx.missed and all(f['severity'] == 'info' for f in findings), 'checked': checked,
            'findings': [{key: f[key] for key in REPORTED if key in f} for f in findings], 'unchecked': ctx.missed}
`;

// Python that defines probe(), context() and the checks; runs nothing. `weekly`
// leaves out what does not fit into the script of the weekly message.
export function doctorSource(checks: string[], {weekly = false} = {}): string {
  // JSON strings are Python strings: the audit and its --apply list stay single sourced.
  return [
    program(),
    // Without its comment lines: the weekly message has a size limit. It writes no file, so no line is data.
    `AUDIT = ${JSON.stringify(securityAuditScript().replace(/^\s*#.*\n/gm, ''))}`,
    `HARDENED = re.compile(${JSON.stringify(hardenedChecks.source)})`,
    retentionChecks,
    originPullCheck,
    ...(weekly ? [] : [networkLinkCheck]),
    ...checks,
  ].join('\n');
}

// For remote(), which runs it as root. Prints the report as one JSON line.
export function doctorScript(checks: string[]): string {
  return `python3 -I -B - <<'TWO_DOCTOR'
${doctorSource(checks)}
print(json.dumps(probe()))
TWO_DOCTOR
`;
}

export function parseDoctor(raw: string): DoctorReport {
  try {
    return reportSchema.parse(JSON.parse(raw.trim().split('\n').at(-1) ?? ''));
  } catch {
    // No cause and no quote: what came back is whatever the VM printed.
    throw new CliError('E_FAILED', 'The doctor probe returned no readable report; check that python3 runs on the VM');
  }
}
