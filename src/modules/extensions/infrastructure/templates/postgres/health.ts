import { quote } from "../../../../../shared/infrastructure/process";
import type { Config } from "../../../../config/application/config";
import { extensionProject,extensionRoot } from '../../../application/stateful';
import { backupRoot,instanceName } from '../../../domain/instance';
import { readerMetrics } from './reader-status';

export function postgresHealthFiles(c: Config): Record<string, string> {
  const p = c.extensions.postgres!;
  return {
    "metrics.sh": `#!/bin/bash
set -euo pipefail
mkdir -p /opt/2server/metrics
chmod 755 /opt/2server/metrics
tmp=$(mktemp /opt/2server/metrics/.postgres.XXXXXX)
trap 'rm -f "$tmp"' EXIT
stamp() { value=$(cat "${backupRoot(c)}/$1" 2>/dev/null || true); if [[ "$value" =~ ^[0-9]+$ ]]; then printf '%s' "$value"; else printf 0; fi; }
{
  printf 'two_postgres_metrics_timestamp_seconds %s\\n' "$(date +%s)"
  printf 'two_postgres_backup_required ${p.backup ? 1 : 0}\\n'
  printf 'two_postgres_backup_max_age_seconds ${(p.backup?.maxAgeHours ?? 26) * 3600}\\n'
  printf 'two_postgres_backup_last_success_seconds %s\\n' "$(stamp postgres-last-success-epoch)"
  printf 'two_postgres_backup_failed %s\\n' "$(stamp postgres-backup-failed)"
  printf 'two_postgres_restore_check_failed %s\\n' "$(stamp postgres-restore-check-failed)"
  printf 'two_postgres_restore_check_required ${p.backup?.engine === "pgbackrest" ? 1 : 0}\\n'
  printf 'two_postgres_restore_check_max_age_seconds ${(p.backup?.restoreCheckMaxAgeHours ?? 192) * 3600}\\n'
  printf 'two_postgres_restore_check_last_success_seconds %s\\n' "$(stamp postgres-last-restore-check-epoch)"
  printf 'two_postgres_archive_required ${p.backup?.engine === "pgbackrest" ? 1 : 0}\\n'
  if result=$(docker exec -i --user postgres -e PGOPTIONS=-cstatement_timeout=3000 ${extensionProject(c,"postgres")} psql -X -U two_admin -d ${p.database} -v ON_ERROR_STOP=1 -At 2>/dev/null <<'SQL'
SELECT 'two_postgres_connections ' || count(*) FROM pg_stat_activity;
SELECT 'two_postgres_max_connections ' || current_setting('max_connections');
SELECT 'two_postgres_blocked_connections ' || count(*) FROM pg_stat_activity WHERE wait_event_type='Lock';
SELECT 'two_postgres_oldest_transaction_seconds ' || coalesce(max(extract(epoch FROM now()-xact_start)),0) FROM pg_stat_activity WHERE pid <> pg_backend_pid();
SELECT 'two_postgres_archive_failures_total ' || failed_count FROM pg_stat_archiver;
SELECT 'two_postgres_last_archived_seconds ' || coalesce(extract(epoch FROM last_archived_time),0) FROM pg_stat_archiver;
SELECT 'two_postgres_last_archive_failed_seconds ' || coalesce(extract(epoch FROM last_failed_time),0) FROM pg_stat_archiver;
SELECT 'two_postgres_pending_wal_files ' || count(*) FROM pg_ls_archive_statusdir() WHERE name LIKE '%.ready';
SELECT 'two_postgres_wal_bytes ' || coalesce(sum(size),0) FROM pg_ls_waldir();
SQL
  ); then
    printf 'two_postgres_up 1\\n%s\\n' "$result"
  else
    printf 'two_postgres_up 0\\n'
  fi
${readerMetrics(c)}} ${c.instance ? `| sed 's/^\\([^ ]*\\) /\\1{app="${c.instance.name}"} /'` : ''} > "$tmp"
chmod 644 "$tmp"
mv -f "$tmp" /opt/2server/metrics/${instanceName(c,"postgres")}.prom
`,
    "metrics.service": `[Unit]\nDescription=2server PostgreSQL metrics\nAfter=docker.service\n[Service]\nType=oneshot\nExecStart=/bin/bash ${extensionRoot("postgres",c)}/current/metrics.sh\nTimeoutStartSec=30s\n`,
    "metrics.timer": `[Unit]\nDescription=2server PostgreSQL metric collection\n[Timer]\nOnBootSec=30s\nOnUnitActiveSec=60s\nUnit=${extensionProject(c,"postgres")}-metrics.service\n[Install]\nWantedBy=timers.target\n`,
  };
}
export function postgresHealthInstall(c: Config) {
  const unit = `${extensionProject(c,"postgres")}-metrics`;
  return `install -m 644 ${extensionRoot("postgres",c)}/current/metrics.service /etc/systemd/system/${unit}.service
install -m 644 ${extensionRoot("postgres",c)}/current/metrics.timer /etc/systemd/system/${unit}.timer
systemctl daemon-reload
systemctl enable --now ${unit}.timer
systemctl start ${unit}.service`;
}
export const postgresAlertRules = `
  - name: postgres
    rules:
      - alert: PostgreSQLDown
        expr: two_postgres_up == 0
        for: 2m
      - alert: PostgreSQLMetricsStale
        expr: time() - two_postgres_metrics_timestamp_seconds > 180
        for: 2m
      - alert: PostgreSQLBackupOverdue
        expr: (time() - two_postgres_backup_last_success_seconds > two_postgres_backup_max_age_seconds) and (two_postgres_backup_required == 1)
        for: 5m
      - alert: PostgreSQLBackupFailed
        expr: (two_postgres_backup_failed == 1) and (two_postgres_backup_required == 1)
        for: 2m
      - alert: PostgreSQLRestoreCheckFailed
        expr: (two_postgres_restore_check_failed == 1) and (two_postgres_restore_check_required == 1)
        for: 2m
      - alert: PostgreSQLRestoreCheckOverdue
        expr: (time() - two_postgres_restore_check_last_success_seconds > two_postgres_restore_check_max_age_seconds) and (two_postgres_restore_check_required == 1)
        for: 5m
      - alert: PostgreSQLWALArchiveFailure
        expr: (((rate(two_postgres_archive_failures_total[5m]) > 0) and (two_postgres_last_archive_failed_seconds > two_postgres_last_archived_seconds)) or ((two_postgres_pending_wal_files > 0) and (time() - two_postgres_last_archived_seconds > 600))) and (two_postgres_archive_required == 1)
        for: 2m
      - alert: PostgreSQLConnectionsHigh
        expr: two_postgres_connections / two_postgres_max_connections > 0.8
        for: 5m
      - alert: PostgreSQLBlockedQueries
        expr: two_postgres_blocked_connections > 0
        for: 5m
      - alert: PostgreSQLLongTransaction
        expr: two_postgres_oldest_transaction_seconds > 300
        for: 5m
      - alert: PostgreSQLReaderLagging
        # A reader that keeps trying to connect resets its lag, so its state counts too.
        expr: two_postgres_reader_lag_seconds > 60 or two_postgres_reader_streaming == 0
        for: 5m
      - alert: PostgreSQLReaderLost
        expr: two_postgres_reader_lost == 1
        for: 1m
`;

// `2srv doctor`: the last backup of each PostgreSQL App, from the same metrics
// file and names as the rules above (contract: server/infrastructure/doctor-probe.ts).
export const postgresDoctorCheck = String.raw`
@check('backup')
def postgres_backup(ctx):
    server = ctx.desired()
    legacy = (server.get('extensions') or {}).get('postgres')
    # (name, spec, the "app" label of its metrics and alerts: none for the legacy instance)
    found = [('postgres', legacy, '')] if legacy else []
    found += [(name, app.get('spec') or {}, name) for name, app in sorted((server.get('extensionApps') or {}).items())
              if app.get('template') == 'postgres']
    found = [entry for entry in found if not os.path.isfile('%s/extensions/%s/retired' % (ROOT, entry[0]))]
    if not found:
        return False
    for name, spec, label in found:
        if spec.get('backup') is None:  # {} is a backup with every default
            ctx.finding('backup-off', 'warning', name, '%s has no backup configured' % name, 'docs/postgres.md#backup-configuration')
            continue
        fix = '2srv app %s backup --apply' % name
        values = {}
        try:
            with open('%s/metrics/%s.prom' % (ROOT, name)) as handle:
                for line in handle:
                    metric, _, value = line.strip().partition(' ')
                    try:
                        values[metric.replace('{app="%s"}' % label, '')] = float(value)
                    except ValueError:
                        pass
        except OSError:
            ctx.unchecked('backup', 'no backup metrics for ' + name)
            continue
        try:
            at = values['two_postgres_metrics_timestamp_seconds']
            success = values['two_postgres_backup_last_success_seconds']
            failed = values['two_postgres_backup_failed']
            limit = values['two_postgres_backup_max_age_seconds']
        except KeyError:
            ctx.unchecked('backup', 'incomplete backup metrics for ' + name)
            continue
        if ctx.now - at > 180:  # the PostgreSQLMetricsStale rule
            ctx.unchecked('backup', 'the backup metrics for %s are stale' % name)
            continue
        overdue = [('PostgreSQLBackupOverdue', {'app': label})]
        if not success:
            ctx.finding('backup-missing', 'critical', name, '%s has never finished a backup' % name, fix, alerts=overdue)
        elif ctx.now - success > limit:
            ctx.finding('backup-old', 'critical', name, 'the last backup of %s is %d hours old (limit %d)' % (
                name, (ctx.now - success) // 3600, limit // 3600), fix, alerts=overdue)
        if failed == 1:
            ctx.finding('backup-failed', 'warning', name, 'the last backup of %s failed' % name, fix,
                        alerts=[('PostgreSQLBackupFailed', {'app': label})])
`;

export function postgresDiagnostics(c: Config) {
  return `printf '\nPOSTGRES BACKUP (${instanceName(c,"postgres")})\n'
cat ${quote(backupRoot(c) + "/postgres-last-success")} 2>/dev/null || true
${c.extensions.postgres?.backup ? `systemctl show ${quote(extensionProject(c,"postgres") + "-backup.service")} -p Result -p ExecMainStatus -p ActiveState` : ""}`;
}
