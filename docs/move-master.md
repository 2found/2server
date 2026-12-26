# Move a server to a new VM

`server move` moves a running server to another VM: Apps, templates, volumes,
secrets, certificates, domains and DNS records. Use it to change the operating
system, machine size, region or provider. The server keeps its name and settings.

Most data is copied while Apps run. Visitors then see a 503 maintenance page
while the last changes are copied and DNS switches. The old VM keeps its data,
locked, until you run `server move finish`.

## Is a move what you need?

| You want | Do this |
| --- | --- |
| A newer OS, another size, region or provider, with the data | `server move`, below |
| More room on the same VM's data disk | [Grow the disk](operator-guide.md#separate-persistent-disks) |
| More capacity for stateless Apps | [Add a worker](cluster.md) |
| A server for a VM that is already gone | [Restore from backups](control-state.md#when-the-old-vm-is-gone) |

## Before you start

- A new, empty VM with Debian 12/13 or Ubuntu 22.04/24.04 and the same CPU
  architecture, reachable over SSH with passwordless sudo.
- A bootstrap manifest for it, from `init server` or `provision --output`. Only
  `ssh`, `originIp`, `vm` and `disks` are read; its `name` is ignored.
- Every data disk of the old server attached and mounted at the same path.
- One SSH key that both VMs accept: `status`, `rollback` and `finish` reach both
  with the key of your saved connection.
- Outbound UDP 51820 allowed on both VMs. The copy runs through a WireGuard link
  between them. If your provider blocks replies, also allow it inbound from the
  other VM's address.

The command installs `rsync` and `wireguard-tools` on both VMs.

## Run the move

```sh
2srv server move --to new.server.json                       # preview, changes nothing
2srv server move --to new.server.json --copy-only --apply   # copy while Apps run
2srv server move --to new.server.json --apply               # move
```

The preview lists what moves, the DNS records that change, those that stay and
why, and everything that cannot move. Each blocker names its fix, and nothing
changes until all are solved.

Containers and Caddy hosts that 2server does not manage block the move until you
name them: `--leave-behind host:legacy.example.com,container:cron-runner`.
A domain that is configured but not served also blocks the move, because the move
waits until every domain answers.

A check that has to run on the new VM, such as reading the pgBackRest repository
from there, waits until you pass `--apply`. It still runs before anything stops.

`--copy-only` is optional. It touches no App, can run days earlier and prints the
expected downtime. Before a first copy the preview cannot know it.

| Step | What happens | Visitors |
| --- | --- | --- |
| `prepare` `copy` `images` | New VM is set up, data and images are copied | See no change |
| `freeze` | Server lock, maintenance page, everything on the old VM stops, old VM is locked | Maintenance page |
| `sync` | Last changes are copied, then changed files are compared by checksum | Maintenance page |
| `start` | Postgres (read-only), Redis and other engines start on the new VM | Maintenance page |
| `dns` | Records switch; waits until public HTTPS reaches the new VM | Maintenance page |
| `open` | The new VM becomes the server; Apps, timers and jobs start | Normal again |
| `verify` | Every domain, App and template is checked | Normal |

The command ends with the measured downtime. It updates your saved connection
file if that file points at the old VM. Update CI and other machines with the
printed `2srv connect` command.

App rollback history starts again on the new VM. To return to an earlier image,
deploy it by digest.

## Read-only keys

[Read-only keys](read-only-access.md) move with the server, with their names.

- Before anything stops, the preview and the move check that the new VM would
  admit them: its SSH settings, and no key that already opens a shell there. Each
  problem is a `read-key` blocker.
- They are installed at `open`, after the new VM has the server's state. Before
  that they open nothing there, and a key the new VM held from an earlier life is
  removed. A rollback removes them from the new VM. If that VM does not answer, it
  keeps them until you delete it.
- A key that you revoke on the new VM stays revoked after a rollback. If the new VM
  does not answer, the rollback cannot know, and names the keys to check. A key that
  you added on the new VM is gone; the rollback names it.
- The old VM keeps its copy and answers no more reads. `finish` neither lists nor
  deletes it.
- The new VM has its own host key, so each holder needs a new connection file.
  The move ends with the command that prints it:
  `2srv server access show NAME`.
- Should the new VM refuse a key after it opened, the move still finishes and
  prints the command that adds that key by hand.

## An existing Caddy and adopted Apps

A server with `edge.mode: existing` and [adopted Compose Apps](operator-guide.md)
moves with the same command.

**Caddy.** The Compose project around `edge.container` moves: its project
directory, named volumes and images. Every Compose file (included ones too), env
file and bind mount must be inside that directory (or `/opt/2server`), and the directory must not be
a home or system directory. Upstream files of adopted Apps belong in it too.
Caddy must log to stderr, not to a file in data that moves. Caddy starts on the
new VM before the switch; other services of the project start once it opens.

**Adopted Apps** start from the template saved at adoption, with its external
volumes and networks, and only the colour that serves. An App whose running image,
route or colour differs from that template blocks the move: deploy it again first.
`app rollback` has no previous generation on the new VM until the next deploy.

**Visitors.** Only declared Domains show the maintenance page. A site you wrote by
hand has none, so it fails while the Apps behind it are stopped. The preview names
such hosts. Declare each as a [Domain](operator-guide.md) (`adoptDns` takes over
its DNS record), or leave it behind: its file moves with the Caddy project, but
its DNS record is not changed, so point it at the new VM yourself before
`finish`.

`finish` empties the Caddy project directory on the old VM with the other data.

## When a step fails

Run the same command again. It continues where it stopped, also after a lost SSH
connection or a closed terminal. To see where a move stands:

```sh
2srv server move status
```

Exit code 5 means the move is unfinished, 3 that it was refused and nothing
changed. With `--json`, `error.step` names the step, `error.details.cause` the
reason and `error.details.opened` whether the new VM already accepts writes
(`null`: it does not answer, so it may).

A failed DNS switch returns the records to the old VM. The maintenance page stays
until you continue or go back. If the locked old VM reboots in between, visitors
get no page at all until then; `server move status` says so.

The move shows its own maintenance page and removes it when it opens. A page you
turned on earlier ends with it, also after a rollback.

Until the maintenance page goes up you can still change the server; the next run
copies it again. From then on other changes are refused until the move ends, and
`server unlock` does not release the move's lock. Finish the move or roll it back.

`2srv history` on the server that serves then lists the failed runs, the
rollback and `finish` ([History](control-state.md#history)).

## Go back

```sh
2srv server move rollback           # preview
2srv server move rollback --apply
```

| When | What you lose |
| --- | --- |
| Before `open` | Nothing. The old VM starts again and the records return. |
| After `open` | Everything written on the new VM since it opened. The command lists the changes per service and asks for the exact time: `rollback --discard-since TIME --apply`. |
| After `finish` | There is no way back; the old VM holds no data of the server. |

To go back after `open` and keep the new data, run `finish`, then move again with
the old VM's manifest as `--to`. A finished old VM is accepted as a target.

A rollback that stops part way must be completed: run it again. Until then the
move cannot continue. If Cloudflare does not accept the old records, the old VM
starts all the same and the command names the records. Set them by hand or fix the
token, then run it again.

If the new VM does not answer after the DNS switch, a rollback needs the same
confirmation and leaves that VM alone. Shut it down yourself: its Apps start again
if it comes back.

## The old VM

After the move the old VM refuses every 2server command, from this CLI and from
older ones. Its Apps and templates are stopped with restart policy `no` and their
timers are off, so a reboot starts nothing. Caddy keeps showing the maintenance page
there until a reboot or `finish`. It still holds all data and secrets.

```sh
2srv server move finish --ssh deploy@OLD_ADDRESS           # preview
2srv server move finish --ssh deploy@OLD_ADDRESS --apply
```

`finish` works only after `verify` passed and while the new VM serves. It deletes
secrets, certificates, App env files, data directories, volumes and the containers
that were part of the server. Disks stay mounted. The
[host baseline](operator-guide.md) stays until you delete the VM: `2server-metadata-events`
(it keeps containers off the cloud metadata API), fail2ban and two timers.

Some data is never copied: volumes of Apps you deleted, kept data of removed
templates, unnamed volumes (also those of an existing Caddy),
and containers that 2server does not manage and that were stopped before the move.
It would be lost with the old VM, so `finish` lists it with sizes and deletes
nothing until you name every item. Copy what you still need first.

```sh
2srv server move finish --discard volume:two-prod-old-files-blue,path:/opt/2server/data/old --apply
```

Without the names it exits 3 with `E_CONFIRM`, prints the full command, and
`error.details.uncopied` holds the list. Names must match exactly; a name that is
not in the list is refused. `finish` lists again when it runs, so data that
appeared since the preview stops it too. Data of containers you left behind is
shown separately: `finish` keeps it, but it is gone once you delete the VM.

After an interruption run the same command again. Deleted files can remain in disk
blocks and provider snapshots, so delete the VM, its disk and its snapshots too.

## Limits

- The DNS switch was tested against a simulated Cloudflare API, not yet on a real
  zone. Check the listed records after the move.
- Volumes with another driver than `local` cannot move yet.
- `server maintenance` is not available with an existing Caddy. The move shows the
  page itself.
- Workloads that run outside the VM, such as Cloudflare Workers, stay where they
  are. The preview lists them.
- If the old VM is lost between `freeze` and `open`, restore from your
  [backups](postgres.md) instead.
