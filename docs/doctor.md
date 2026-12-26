# Check a server: `2srv doctor`

`2srv doctor` looks at your server and lists what is wrong, with a way to fix
each item. It checks security settings, waiting updates, a needed restart, the
age of the operating system, disk space, certificates, PostgreSQL backups,
whether your Apps run, the link to worker VMs, and the alerts that monitoring is
raising. It changes nothing: it has no `--apply`, takes no lock and writes no
file on the server.

```sh
2srv doctor                             # uses the saved connection
2srv doctor --ssh user@host             # or name the server
2srv doctor -f api/2server/deploy.yaml  # also: what this file should change
```

A check can take a minute or two. The server needs Python 3 and sudo, which a
2server VM already has.

## Read the result

A healthy server answers with one line:

```text
prod is healthy: 13 checks, nothing to fix.
```

A server that needs work lists each finding, the most severe first:

```text
critical db: the last backup of db is 74 hours old (limit 26)
         fix: 2srv app db backup --apply
critical sysctl:kernel.kptr_restrict: security check sysctl:kernel.kptr_restrict fails (alert firing for at least 8 days)
         fix: 2srv server harden --apply
warning  /: only 8% of / is free
         fix: https://2found.dev/docs/2server/doctor/#disk-space
warning  host: a newer kernel or library needs a reboot to take effect (alert firing for at least 6 days)
         fix: https://2found.dev/docs/2server/doctor/#reboot-required
warning  docker: 3 container runtime update(s) pending (alert firing for at least 7 days)
         fix: https://2found.dev/docs/2server/doctor/#updates-container-runtime
Not checked:
  certificates: could not read the certificate of web
prod needs attention: 2 critical, 3 warnings, 1 not checked.
```

Both examples are the output of 2server on a simulated server, not on a real VM.

Each finding has a line with its severity, what it is about, and what is wrong.
The `fix:` line is a command or a page. A word in capitals, such as
`DOMAIN_FILE`, stands for your own value. `alert firing for at least 6 days`
means that monitoring has been raising an alert for this problem that long. The
count starts again when monitoring is deployed again, so the real time can be
longer.

| Severity | Meaning |
| --- | --- |
| `critical` | Something is broken or exposed now. Act today. |
| `warning` | It will cause trouble if you leave it. Plan the work. |
| `info` | Good to know. It does not make the server unhealthy. |

**`Not checked`** lists what doctor tried to look at and could not. It is not a
pass. A server is healthy only when it has no `critical` or `warning` finding
and nothing is left unchecked. See [when something is not checked](#not-checked).

The command exits 0 when it could look, also when it found problems. Scripts read
`data.healthy` with `--json`; see the [CLI contract](cli-contract.md).

## Findings

`2srv doctor --json` gives each finding an `id`. Each id has a section here.

### host-baseline

`critical`. A security setting is not what 2server sets on a new server. The name
after it says which one: an SSH setting (`ssh:`), a kernel setting (`sysctl:`),
the login blocker (`fail2ban:sshd`), automatic security updates
(`apt:unattended_upgrades`), name broadcasting (`resolved:multicast_off`) or the
block on the cloud metadata addresses (`metadata:isolation`). On a VM whose
network programs are older than your CLI, this check looks only at
169.254.169.254; `2srv server harden` says `network programs` and `--apply`
closes [the other addresses](operator-guide.md#applications).

Why it matters: these settings stop password guessing and limit what an attacker
or a broken App can reach.

How to fix it:

1. When the fix line is `2srv server harden --apply`, first run
   `2srv server harden` to see the audit. Then run it with `--apply`. It does not
   restart Docker or the server. See
   [what it changes](operator-guide.md#host-security-baseline).
2. For `metadata:isolation`, on the server run
   `sudo systemctl status 2server-metadata-events`, then
   `sudo systemctl restart 2server-metadata-events`.
3. Run `2srv doctor` again.

### public-listener

`critical`. A program accepts connections from outside on a port that is not 22,
80 or 443, and that you have not declared.

Why it matters: a database or an admin page that the internet can reach is a
common way in. A firewall at your provider may block it, but doctor cannot see
that firewall.

How to fix it:

1. The finding names the port and the program or container.
2. If it must not be public, make it listen on `127.0.0.1`, remove the `ports:`
   line from its Compose file, or stop it.
3. If it must be public, add the port to `security.allowedPublicPorts` in your
   monitoring App and deploy it. See [the audit](reliability.md#host-security-audit).

### container-risk

`critical`. A running container has almost full control of the server: it is
privileged, uses the host network, has `SYS_ADMIN`, or can use the Docker socket.

Why it matters: whoever breaks into this container controls the whole server.

How to fix it:

1. Remove `privileged`, host networking, `SYS_ADMIN` or the socket mount from the
   container's configuration, then deploy it again.
2. If the container really needs it, add its name to `security.allowedContainers`
   in your monitoring App and deploy it. See
   [the audit](reliability.md#host-security-audit).

### updates-security

`warning`. The operating system has security updates that are not installed.

Why it matters: these updates close known holes. 2server turns on automatic
security updates, so the number often drops to zero within a day.

How to fix it, on the server:

```sh
sudo apt-get update
sudo unattended-upgrade --dry-run -v   # what it would install
sudo unattended-upgrade -v             # install it
```

This does not update Docker. An update "on hold" is never installed by itself:
`apt-mark showhold` lists those packages. Someone held them on purpose, so find out
why before `sudo apt-mark unhold NAME`.

### updates-container-runtime

`warning`. Docker or one of its parts (`containerd.io`, the Compose and Buildx
plugins, `runc`) has an update waiting. Automatic updates leave Docker alone.

Why it matters: Docker runs every App and database. Old versions keep known holes.
Updating it can restart your containers, so you do it on purpose.

Choose a quiet time. Docker supports
[live restore](https://docs.docker.com/engine/daemon/live-restore/), which keeps
containers running during an update, **only for patch releases** (only the last
number of the version changes). A bigger version change may restart containers.
If Docker then cannot take the old containers back, `sudo docker restart CONTAINER`
for each one that does not work.
Do not deploy while you update. Run all steps on the server, in one SSH session.

1. See whether live restore is on:

   ```sh
   sudo docker info --format 'live-restore: {{.LiveRestoreEnabled}}'
   ```

   If it says `false`, containers stop when Docker restarts. To turn it on, add
   `"live-restore": true` to `/etc/docker/daemon.json` (create the file with
   `{"live-restore": true}` if there is none). Then check the file and reload. A
   reload does not stop containers:

   ```sh
   sudo dockerd --validate --config-file /etc/docker/daemon.json
   sudo systemctl reload docker
   ```

   Go on only when the first command of this step says `true`. With a broken file
   Docker does not start again after the update.

2. Note the held packages, the installed versions and the running containers:

   ```sh
   apt-mark showhold | tee ~/held-before.txt
   dpkg-query -W -f='${Package}=${Version}\n' docker-ce docker-ce-cli containerd.io \
     docker-compose-plugin docker-buildx-plugin docker-ce-rootless-extras runc 2>/dev/null \
     | awk -F= '$2' | tee ~/docker-before.txt
   sudo docker ps --format '{{.Names}}' | sort > ~/containers-before.txt
   ```

3. If step 2 showed holds, find out why they were set before you go on. Then
   release them and download the packages. Nothing is installed yet:

   ```sh
   packages=$(cut -d= -f1 ~/docker-before.txt)
   sudo apt-mark unhold $packages
   sudo apt-get update
   sudo apt-get install --only-upgrade --download-only $packages
   ```

4. Update. Read the list that apt shows before you answer yes. If you answer no,
   still do step 6:

   ```sh
   sudo apt-get install --only-upgrade $packages
   ```

5. Check that the same containers run. No output from `diff` means the list did
   not change. Then open your sites, or ask them for their headers:

   ```sh
   sudo docker ps --format '{{.Names}}' | sort | diff ~/containers-before.txt -
   curl -I https://your-site.example.com/
   ```

6. Put the holds back:

   ```sh
   [ -s ~/held-before.txt ] && sudo apt-mark hold $(cat ~/held-before.txt)
   ```

7. On your own machine, run `2srv doctor`.

To go back to the version you had, on the server:

```sh
sudo apt-mark unhold $(cut -d= -f1 ~/docker-before.txt)
sudo apt-get install --allow-downgrades $(cat ~/docker-before.txt)
```

Then repeat steps 5 and 6. This works while Docker's package repository still
offers the old version; `apt-cache madison docker-ce` lists what it offers.

Doctor checks only the master VM. Do the same on each worker VM.

### updates-stalled

The automatic security updates are not running. It is `warning` when the last run
is more than 3 days old. A new server that has not had its first run shows
`info`, and `warning` after 3 days.

Why it matters: without them, security holes stay open until you act.

How to fix it, on the server:

```sh
systemctl list-timers 'apt-daily*'
sudo systemctl enable --now apt-daily.timer apt-daily-upgrade.timer
sudo dpkg --configure -a
sudo systemctl start apt-daily.service apt-daily-upgrade.service
sudo tail -n 30 /var/log/unattended-upgrades/unattended-upgrades.log
```

`dpkg --configure -a` finishes an install that was cut off. The log says why a run
failed. A full disk is a common reason.

### reboot-required

`warning`. A newer kernel or library is installed, and the server still runs the
old one.

Why it matters: the security fix in it does not protect you until the restart.

How to fix it. With one master, your sites are down while it restarts, often for
a few minutes, so choose a quiet time:

1. On the server, note what runs:
   `sudo docker ps --format '{{.Names}}' | sort > ~/containers-before.txt`.
2. Restart: `sudo reboot`.
3. Wait, connect again, and compare:
   `sudo docker ps --format '{{.Names}}' | sort | diff ~/containers-before.txt -`.
4. Open your sites, then run `2srv doctor`.

Containers that 2server runs start again by themselves. Containers that you
started yourself do so only if they have a restart policy.

### os-support

The operating system is near or past the end of its updates.

| Release | Standard support ends | Free security updates end |
| --- | --- | --- |
| Debian 12 | 2026-07-11 | 2028-06-30 |
| Debian 13 | 2028-08-09 | 2030-06-30 |
| Ubuntu 22.04 | 2027-05-01 | 2027-05-01 |
| Ubuntu 24.04 | 2029-05-01 | 2029-05-01 |

The dates are from [Debian](https://www.debian.org/releases/) and
[Ubuntu](https://ubuntu.com/about/release-cycle), read on 2026-12-26. Ubuntu
names only the month, so the first day is used. Paid extended support is not
counted.

- `info`: from 180 days before standard support ends. Free updates continue.
- `warning`: from 180 days before the last free security update.
- `critical`: after it. No more free security fixes come.

How to fix it: move to a new VM with a newer release.
[Move a server](move-master.md) copies the data and can be previewed and undone.

### backup-missing

`critical`. A PostgreSQL App has backups turned on, and none has ever finished.

Why it matters: if the disk or the VM is lost, the data is gone.

How to fix it:

1. Run `2srv app NAME backup --apply`, with the name of your database App.
2. If it fails, read the message. Check the bucket, its permissions and the free
   disk. See [backup configuration](postgres.md#backup-configuration).
3. Run `2srv app NAME backups` to see the finished backup, then `2srv doctor`.

On a new server this shows until the first backup has run.

### backup-old

`critical`. The last good backup is older than the limit of the App
(`backup.maxAgeHours`).

Why it matters: you would lose everything written since that backup, unless the
archived changes after it can be replayed.

How to fix it:

1. Run `2srv app NAME backup --apply`.
2. Find out why the scheduled one did not run. On the server:
   `sudo journalctl -u 'two-*-backup.service' -n 100`.
3. Run `2srv doctor` again.

### backup-failed

`warning`. The last backup run failed. An older good backup may still exist.

Why it matters: if the cause stays, the backups get older every day.

How to fix it: run `2srv app NAME backup --apply` and read the message. On the
server, `sudo journalctl -u 'two-*-backup.service' -n 100` shows the failed run.

### backup-off

`warning`. A PostgreSQL App has no `backup` in its file.

Why it matters: nothing saves this data outside the VM.

How to fix it: add `backup` under `spec` and deploy the file. See
[backup configuration](postgres.md#backup-configuration). If the data really can
be thrown away, this warning stays; there is no setting that hides it.

### disk-space

A disk has less than 10% free space (`warning`), or less than 5% (`critical`).

Why it matters: a full disk stops databases and makes releases fail.

How to fix it, on the server:

```sh
df -h
sudo docker system df
sudo du -xh --max-depth=2 /var /opt 2>/dev/null | sort -h | tail -n 15
```

- Old images: `sudo docker image prune -a` removes images that no container uses.
  A later rollback then has to download its image again.
- System logs: `sudo journalctl --vacuum-size=200M`.
- **Do not run `docker volume prune`.** Volumes hold your data.
- If the data simply grew, make the disk larger. For a data disk, see
  [separate persistent disks](operator-guide.md#separate-persistent-disks). For
  the root disk, use your provider's tools.

### disk-inodes

`warning`. A disk has less than 10% of its inodes free. An inode is used by each
file, so many small files can fill them while `df -h` still shows free space.

Why it matters: when none are left, no new file can be written.

How to fix it: run `df -i` on the server, then find the folder with the most
files. Use the disk from the finding in place of `/`:

```sh
sudo du --inodes -x --max-depth=4 / | sort -n | tail -n 15
```

Delete only what you know is safe, such as old logs and caches of your own. Never
delete by hand under `/var/lib/docker` or `/var/lib/containerd`: remove unused
images as in [`disk-space`](#disk-space).

### certificate-expiry

The certificate that your server presents for a domain ends in less than 30 days
(`warning`) or less than 7 days (`critical`).

Why it matters: when it ends, Cloudflare can no longer connect safely to your
server, and the site shows an error.

How to fix it: deploy the file that lists this domain. A deploy issues a new
certificate when less than 30 days remain.

```sh
2srv plan -f DOMAIN_FILE
2srv deploy -f DOMAIN_FILE --apply
```

`DOMAIN_FILE` is the App or Domain file with that hostname. 2server does not renew
certificates on its own: a domain that nobody deploys needs a deploy before its
certificate ends.

### origin-pull-expiry

The client certificate of [authenticated origin pulls](operator-guide.md#authenticated-origin-pulls)
ends in less than 30 days (`warning`) or less than 7 days (`critical`).

Why it matters: when it ends, your server refuses Cloudflare, and every hostname
of that Domain goes down.

How to fix it: deploy the file that lists this Domain, or any Domain in the same
zone. A deploy renews a certificate with less than 60 days left.

```sh
2srv plan -f DOMAIN_FILE
2srv deploy -f DOMAIN_FILE --apply
```

### app-down

`critical`. A container that should run is missing, stopped, restarting, paused,
unhealthy, or still starting after 2 minutes. So is one that Docker has restarted
more than 3 times, the last time less than 10 minutes ago. Doctor reads twice, 5 seconds
apart, so a release that is switching at that moment is not reported.

Why it matters: that App or service is not working.

How to fix it:

1. Read the logs: `2srv app NAME logs`. `NAME` is the word before the container name
   in the finding: `web` in `web (two-prod-web-blue)`.
2. Start it again: `2srv app NAME restart --apply`. If it broke after a release,
   go back to the one before: `2srv app NAME rollback --apply`.
3. If the finding says it `has no installed bundle`, the service is in your
   configuration but was never installed: deploy its file with
   `2srv deploy -f APP_FILE --apply`.
4. For Caddy, which has no App name, run `sudo docker logs CONTAINER` on the
   server, with the name from the finding.

### app-not-ready

`critical`. The container runs, but its health path does not answer with a 2xx
status. A redirect counts as no answer.

Why it matters: Caddy sends no visitors to an instance that does not answer.

How to fix it: read `2srv app NAME logs`. Check that `healthPath` in the App file
is a path that answers 200, and that the database and other services it needs are
running.

### worker-app-unverified

`info`. A `kind: worker` App has replicas on a worker VM. It has no web port, so
the master cannot check that they work.

Why it matters: these jobs could stop without a finding.

How to check: run `2srv node status NAME`, with the worker's name. To read the
log, use `2srv logs app APP --node NAME`.

### network-link

`critical`. A container that belongs on the network of an
[isolated App](source-config.md#network-isolation) is not attached to it: the web
server, or a service the App binds to.

Why it matters: the App cannot reach that service, or visitors cannot reach the
App.

How to fix it:

1. Run the command in the fix line, `2srv app NAME restart --apply`.
2. When the summary says the container does not exist, deploy the service first.

The server also tries to attach it on every container start and every minute.
### node-silent

`critical`. The master has not heard from a worker over the encrypted link for
more than 180 seconds, or never has.

Why it matters: the App copies on that worker get no traffic. An App with all its
copies there is down.

How to fix it:

1. Run `2srv node status NAME`. It lists the Apps that are affected.
2. Check in your provider's console that the VM runs and that the firewall lets
   the link through (UDP 51820).
3. If the VM is gone, follow [when a worker dies](cluster.md#when-a-worker-dies).

### alert-firing

Monitoring is raising an alert that no other finding covers. Its severity is the
one of the alert, or `warning`.

Why it matters: your own monitoring says something is wrong.

How to fix it: the summary names the alert and what it is about. See
[monitoring and operational checks](reliability.md#monitoring-and-operational-checks).
The alert stops after the cause is gone.

### digest-failed

`warning`. The [weekly message](#weekly-message) is switched on and does not
arrive.

Why it matters: you may think that all is well only because nothing arrives.

How to fix it:

- `nothing is scheduled to send it`: run `2srv app NAME deploy --apply` with your
  monitoring App.
- `was not delivered`: run `2srv app NAME digest --apply`. It prints why it
  failed. `Discord answered 404` usually means that the webhook was deleted:
  store a new URL with `2srv secret set --app NAME --env-file FILE --apply` and
  deploy again. On the server,
  `sudo journalctl -u 'two-*-digest.service' -n 20` shows the earlier run.

A restart of the server clears this finding, also when the message never arrived.

### retention

`info`, and `warning` above ten times the normal number. A directory holds more
than three times the old revisions or releases that a cleanup keeps (see
[what is kept](control-state.md#what-is-kept)). Entries younger than one hour are
not counted.

Why it matters: they use disk space, and they hold old secrets and TLS keys.

How to fix it: run `2srv server cleanup` to see what would go, then again with
`--apply` ([what it does](control-state.md#clean-up-at-once)). Right after an
upgrade a large number is normal, and each successful change to that App, Domain
or server also removes up to 50. If the number does not fall:

- a container may still mount or name them: `sudo docker ps -a` on the server;
- Docker may not answer, or the `current` link may be broken;
- a file in them may not be removable: `sudo lsattr -R` on that directory.

Nothing is cleaned while a [server move](move-master.md) is open, and doctor does
not report it then.

### lock-held

`warning`. A reservation on the server is more than one hour old. It names what
is locked, since when, who took it and with which command. Other changes to the
same thing are refused until it ends.

How to fix it: run `2srv server lock` to see it. Make sure that the command or CI
job that took it has stopped, then follow
[crash recovery](locking.md#crash-recovery-and-compatibility). For a
`server move`, run `2srv server move status` and finish or roll back the move.

### access-outdated

`warning`. The server has [read-only keys](read-only-access.md), and the program
they run is from another release of the CLI.

How to fix it: with an operator connection, run
`2srv server access refresh --apply`.

### app-file

`warning`, only with `-f FILE`. The file has a choice that you should change
before the next deploy: a health path that renders a whole page, a healthcheck
that runs very often, or a `url-shortener` without `homeUrl`. `plan` and
`validate` print the same advice.

How to fix it: the finding says which field. Edit the file, preview with
`2srv plan -f FILE`, then `2srv deploy -f FILE --apply`.

## Not checked

The line names the check and why it could not look. Common cases:

| Reason | What to do |
| --- | --- |
| `... is not installed`, `... failed`, `... did not answer in time` | Run that program on the server. A stuck Docker or disk can cause it |
| `pending updates could not be listed (apt-get)` | Run `sudo apt-get -s dist-upgrade` on the server and read the error |
| `no backup metrics for NAME`, `the backup metrics for NAME are stale` | The one-minute collector of that database is not writing. On the server: `systemctl list-timers 'two-*-metrics*'` |
| `the active alerts of NAME could not be read` | Check the monitoring App: `2srv app NAME logs` |
| `this OS release is not in the support table` | 2server supports Debian 12 and 13, and Ubuntu 22.04 and 24.04 |

## Weekly message

The monitoring App can post the result of doctor to Discord once a week, so
nobody has to remember to run it. It is **off** unless you turn it on.

Add `digest` under `spec` of your monitoring App. It needs an enabled Discord
webhook in the same file:

```yaml
apiVersion: 2server.app/v1
kind: App
metadata: {name: metrics}
template: monitoring
spec:
  zone: example.com
  hostname: monitor.example.com
  passwordEnv: MONITORING_PASSWORD
  digest: {enabled: true, day: mon, hour: 1}
webhooks:
  - {name: ops, provider: discord, urlEnv: DISCORD_WEBHOOK_URL}
secrets:
  MONITORING_PASSWORD: {provider: vm, key: MONITORING_PASSWORD}
  DISCORD_WEBHOOK_URL: {provider: vm, key: DISCORD_WEBHOOK_URL}
```

Store the webhook URL once, from a private file with the line
`DISCORD_WEBHOOK_URL=...`, then deploy:

```sh
2srv secret set --app metrics --env-file /private/metrics.env --apply
2srv deploy -f platform/monitoring.yaml --apply
```

| Key | Values | Default |
| --- | --- | --- |
| `enabled` | `true`, `false` | `false` |
| `day` | `mon` `tue` `wed` `thu` `fri` `sat` `sun` | `mon` |
| `hour` | 0 to 23 | 8 |

**`day` and `hour` are in UTC.** For Monday 08:00 in Vietnam (UTC+7), use
`day: mon` and `hour: 1`. For Monday 06:00 there, use `day: sun` and `hour: 23`.
The UTC time does not move when your country changes its clocks.

See the message without sending it, or send it now:

```sh
2srv app metrics digest           # print it, send nothing
2srv app metrics digest --apply   # post it to Discord now
```

Both run on the server and take as long as doctor. `--apply` works once a deploy
has installed the webhook. Sending twice posts two messages. To see when the next
one goes out, run `systemctl list-timers 'two-*-digest.timer'` on the server.

The message says whether the server is healthy, lists the findings with the most
severe first, how many alert messages were sent in the last 7 days, and which
alerts were active longest. A healthy week still sends a short message. It goes
to the first enabled Discord webhook. A long list is cut to fit one Discord
message and says how many findings are left out. It names your server, Apps,
domains and failing checks, so send it to a private channel. It never contains a
secret or a webhook URL.

A failed post is not sent again. It shows as [`digest-failed`](#digest-failed).
If the server was off at the planned time, the message is sent when it is back,
and it can also be sent right after you change the day.

**After each upgrade of the CLI, deploy your monitoring App once.** The server
keeps its own copy of the checks for the weekly message. Without a new deploy it
runs the old ones, and can differ from `2srv doctor`.

Turning `enabled` off and deploying removes the timer. Removing the App removes
it too. `server move` takes it to the new VM.

## What doctor does not look at

- **Worker VMs, beyond the link and their App copies.** Their security settings,
  updates, restart, operating system and disk are not checked. Check them on each
  worker.
- **Containers that only the monitoring App watches** (`containers` and
  `upstreams` in its spec). One that stops is reported when its alert fires, after
  about 2 minutes.
- **New package lists.** Doctor writes nothing, so it does not run
  `apt-get update`. It reads the lists from the last automatic update.
- **Docker from your distribution** (`docker.io`): only the packages of Docker's
  own repository and `runc` count as `updates-container-runtime`.
- **Backups other than PostgreSQL.** Redis, NATS, Meilisearch and App volumes
  have no backup check. Restore drills appear only as monitoring alerts.
- **From outside:** DNS, Cloudflare, public HTTPS, your provider's firewall, and
  workloads that run on Cloudflare.
- **Memory and CPU**, and known holes inside images. Monitoring alerts cover
  memory and CPU.
- **Alerts without a monitoring App.** With none, there are no alerts to read.

Doctor was tested on simulated servers, in containers and on one real server
(Debian 12). The weekly message has not yet been sent to real Discord.
