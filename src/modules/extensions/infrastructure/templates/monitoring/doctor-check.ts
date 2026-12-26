// `2srv doctor` and the weekly digest: whether each monitoring App can deliver its
// digest, and the alerts its Prometheus is firing (contract:
// server/infrastructure/doctor-probe.ts). Alert names and labels are data, never code.
export const monitoringDoctorCheck = String.raw`
# Plain words for every shipped rule: the digest is read by people.
MONITORING_ALERTS = {
    'HostDown': 'a part of monitoring stopped answering',
    'MemoryPressure': 'the server is almost out of memory',
    'DiskPressure': 'a disk is almost full',
    'HostInodesLow': 'a disk is running out of room for new files',
    'HostCPUHigh': 'the processor has been very busy',
    'RuntimeMetricsMissing': 'app health is not being measured',
    'RuntimeMetricsStale': 'app health measurements stopped updating',
    'NodeCollectorFailure': 'server measurements are failing',
    'PrometheusRuleFailures': 'monitoring cannot evaluate some of its alerts',
    'AlertDeliveryFailure': 'some alert messages could not be delivered',
    'ClusterNodeSilent': 'a second server stopped answering',
    'AppNotReady': 'an app is not answering',
    'ContainerUnavailable': 'an app or service is not running or not healthy',
    'ContainerRestartLoop': 'an app or service keeps restarting',
    'ContainerOOMKilled': 'an app or service was stopped for using too much memory',
    'ExtensionConfigMissing': 'a configured service is not installed',
    'RedisMemoryPressure': 'the Redis cache is almost full',
    'RedisPersistenceFailure': 'Redis cannot save its data to disk',
    'RedisSlowFsync': 'Redis is slow to save to disk',
    'NATSSlowConsumers': 'a reader of the NATS message queue cannot keep up',
    'JetStreamStoragePressure': 'the NATS message storage is almost full',
    'PostgreSQLDown': 'a database is not answering',
    'PostgreSQLMetricsStale': 'database health measurements stopped updating',
    'PostgreSQLBackupOverdue': 'a database backup is overdue',
    'PostgreSQLBackupFailed': 'a database backup failed',
    'PostgreSQLRestoreCheckFailed': 'a test restore of a database backup failed',
    'PostgreSQLRestoreCheckOverdue': 'a test restore of a database backup is overdue',
    'PostgreSQLWALArchiveFailure': 'the continuous backup of a database is failing',
    'PostgreSQLConnectionsHigh': 'a database is close to its connection limit',
    'PostgreSQLBlockedQueries': 'database requests are stuck waiting on each other',
    'PostgreSQLLongTransaction': 'a database operation has been open for too long',
    'PostgreSQLReaderLagging': 'a read-only database copy is behind',
    'PostgreSQLReaderLost': 'a read-only database copy was lost',
    'SecurityAuditMissing': 'the security check is not reporting',
    'SecurityAuditStale': 'the security check stopped updating',
    'SecurityBaselineDrift': 'a security setting is wrong',
    'UnexpectedPublicListener': 'a network port is open to the internet',
    'InsecureContainer': 'a program has too much control over the server',
    'SecurityUpdatesPending': 'security updates are waiting',
    'ContainerRuntimeUpdatePending': 'Docker updates are waiting',
    'UnattendedUpgradesStale': 'automatic updates have stopped',
    'HostRebootRequired': 'the server needs a restart',
}
# The label that says what an alert is about, the most telling first.
MONITORING_SUBJECTS = ('container', 'app', 'node', 'check', 'mountpoint', 'port', 'database')

def monitoring_instances(ctx):
    """(App name, spec, prefix of its containers and units) of each monitoring App."""
    server = ctx.desired()
    legacy = (server.get('extensions') or {}).get('monitoring')
    found = [('monitoring', legacy, '')] if legacy else []
    for app, entry in sorted((server.get('extensionApps') or {}).items()):
        if entry.get('template') == 'monitoring' and KEY_NAME.fullmatch(app) and not os.path.isfile('%s/extensions/%s/retired' % (ROOT, app)):
            found.append((app, entry.get('spec'), app + '-'))
    return [(app, spec, 'two-%s-%s' % (server['name'], infix)) for app, spec, infix in found]

# Monitoring has no \`current\` link, so doctor is told where its releases are.
RETAINED.append(lambda ctx: [(ROOT + ('/monitoring' if app == 'monitoring' else '/extensions/' + app) + '/releases', app, KEEP['extension'])
                             for app, _, _ in (monitoring_instances(ctx) if ctx.server else [])])

def monitoring_prometheus(ctx, prefix):
    # A named monitoring App publishes no port: ask the container's own address.
    name = prefix + 'prometheus'
    record = inspect(ctx, [name]).get(name) or {}
    for network in (record.get('networks') or {}).values():
        if network.get('IPAddress'):
            return 'http://%s:9090' % network['IPAddress']
    raise Unavailable('Prometheus is not running')

@check('digest')
def monitoring_digest(ctx):
    wanted = [(app, prefix) for app, spec, prefix in monitoring_instances(ctx)
              if isinstance(spec, dict) and (spec.get('digest') or {}).get('enabled')]
    if not wanted:
        return False
    for app, prefix in wanted:
        def state(unit):
            return ctx.run(['systemctl', 'show', '--property=ActiveState', '--value', prefix + unit], 10).strip()
        if state('digest.timer') != 'active':
            ctx.finding('digest-failed', 'warning', app, 'the weekly message of %s is switched on, but nothing is scheduled to send it' % app,
                        '2srv app %s deploy --apply' % app)
        elif state('digest.service') == 'failed':
            ctx.finding('digest-failed', 'warning', app, 'the last weekly message of %s was not delivered' % app,
                        '2srv app %s digest --apply' % app)

# Last, so an alert that repeats a finding only adds how long it has been firing.
@check('alerts', last=True)
def monitoring_alerts(ctx):
    instances = monitoring_instances(ctx)
    if not instances:
        return False
    for app, _, prefix in instances:
        try:
            answer = json.loads(ctx.http(monitoring_prometheus(ctx, prefix) + '/api/v1/alerts'))
            alerts = [(dict(a['labels']), a['state'], str(a.get('activeAt') or ''), (a.get('annotations') or {}).get('summary'))
                      for a in answer['data']['alerts']]
        except (Unavailable, ValueError, KeyError, TypeError, AttributeError):
            ctx.unchecked('alerts', 'the active alerts of %s could not be read from its Prometheus' % app)
            continue
        for labels, state, since, summary in alerts:
            name = labels.get('alertname')
            # firing() is also what merges one alert reported by two monitoring Apps.
            if state != 'firing' or not name or ctx.firing(labels, since):
                continue
            # Exact, absent labels included: the same rule on two nodes is two findings.
            # The collector label names the monitoring App, so it does not tell two apart.
            subject = {k: labels.get(k) or '' for k in MONITORING_SUBJECTS}
            if not any(subject.values()):
                subject = {k: labels[k] for k in ('job', 'instance') if labels.get(k)}
            about = ', '.join(v for v in subject.values() if v)
            # The rule's own summary is the more specific one.
            words = summary or MONITORING_ALERTS.get(name) or 'a monitoring check is failing'
            severity = labels.get('severity')
            entry = ctx.finding('alert-firing', severity if severity in SEVERITIES else 'warning',
                                '%s %s' % (name, about) if about else name,
                                '%s%s (alert %s)' % ('%s: ' % about if about else '', words, name),
                                'docs/reliability.md#monitoring-and-operational-checks',
                                alerts=[(name, subject)])
            if since:
                entry['firingSince'] = clean(since)
`;
