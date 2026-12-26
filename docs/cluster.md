# Worker nodes

A server is a cluster: one master VM and optional workers. A plain server is a cluster of one. The
master runs Caddy, the databases, monitoring and all control state. Workers run App replicas you place
on them, and hold only what those Apps need, plus a copy of the master's registry logins. No 2server agent or control process runs on any node.
Like every VM set up by 2server, a worker gets the [host baseline](operator-guide.md) services:
`2server-metadata-events`, which keeps containers off the cloud metadata API, `fail2ban` for SSH, and two
timers (metadata refresh, daily image prune). They also stay on a VM you remove, because other containers
may still run there.

Upgrade every operator machine and CI job **before the first `node add`**. A CLI older than this
feature refuses a server that has workers.

## Do you need one?

| The problem | Usually the better fix |
| --- | --- |
| The VM runs short of RAM or CPU and the database is the reason | A larger VM: [move the server](move-master.md) |
| Releases do not fit because an App runs twice during a release | A larger VM, or place some replicas on a worker |
| Stateless Apps need more CPU, or must survive losing one VM | A worker, with `spec.placement` |
| Reads fill the database CPU and the App can use a second URL | A [Postgres reader](postgres.md#readers) on a worker |

A worker does not protect against losing the master. Start with a larger VM when
one is enough; [sizing](reliability.md#sizing-the-vm) has the arithmetic. A worker
needs `replicas × memoryMb` twice for the Apps placed on it, plus Docker.

## Add a worker

Describe the new VM in a file with the same `ssh` and `originIp` fields as a server manifest:

```json
{"ssh": {"kind": "ssh", "host": "203.0.113.11", "user": "deploy"}, "originIp": "203.0.113.11"}
```

```sh
2srv node add worker-1 --to worker-1.json          # preview, changes nothing
2srv node add worker-1 --to worker-1.json --apply
```

Connect to a new VM once with `ssh` and check its host key first; 2server never accepts an unknown key.
The VM must run Debian 12 or 13, or Ubuntu 22.04 or 24.04, with passwordless sudo, and must not
already be a 2server server. The key path (`identityFile`) in the file is used for this command only
and is not saved; later commands use your connection's key, SSH agent or `~/.ssh/config`. `node add` installs the same base packages and host hardening as
`server setup` without the public edge, creates the `edge` Docker network, copies the master's
registry logins (only the `auths` entries; the preview names the registries), and links the VM to the
master.

The link is WireGuard on `10.213.0.0/24`, UDP 51820. The master is `10.213.0.1` and workers are `.2`
to `.250`. Each host makes its own key, which never leaves it. If no handshake arrives within 30
seconds the command stops with `E_LINK_DOWN` and names the UDP rule to allow; run it again afterwards.
Running `node add` again for an existing node with the same target repairs its link and starts what a
move left stopped.

For a VM created with the Terraform roots, set `worker = true` to leave ports 80 and 443 closed.

Place App replicas with `spec.placement`, described in
[source configuration](source-config.md#replicas-on-several-nodes).

## Reach a database from a worker

No database port is public. An App on the master reaches a service by container name. For an App on a
worker, the service must opt in, beside `spec` in its App or Service file:

```yaml
expose: {cluster: 5432}
```

This publishes the port on the master's cluster address `10.213.0.1` only, and restarts the service
once; `plan` says so. Removing it while an App on a worker binds to the service is refused. A
published port is reachable by every container on every node, so passwords still matter. Without
`expose`, a binding from a worker fails with `E_NOT_EXPOSED`.

## See the nodes

```sh
2srv node list
2srv node status            # or: 2srv node status worker-1
```

`node status` shows each node's link age, running Apps and, for a node that does not answer, the Apps
affected. It exits 0 even with a dead node; with `--json` the state is in the data.

Monitoring records `two_node_handshake_age_seconds` for every node and raises `ClusterNodeSilent` after
180 seconds. Monitoring installed before this feature needs its App applied again to collect it.

## Remove or replace a worker

```sh
2srv node remove worker-1                  # preview
2srv node remove worker-1 --apply
2srv node replace worker-1 --to new.json --apply
```

`remove` takes the worker's replicas out of traffic, waits the longest `drainSeconds` of its Apps for
open requests, then removes this server's containers, App env
files, copied registry logins and link from it. Replicas are not recreated elsewhere; other nodes keep
serving. Volumes, images, other containers and the host baseline stay on the VM. Then take the node out of `placement` in
the App files it names.

An App with no running replica on another node is refused with `E_LAST_REPLICA`, naming the Apps. A
node that is down or runs none does not count, even if `placement` names it. Give the App
a replica elsewhere, or accept the outage by naming exactly those Apps:

```sh
2srv node remove worker-1 --allow-outage api --apply
```

For a VM that is gone, add `--lost`. It never contacts that host and says what stays there: wipe or
delete that VM. If it is still on, its containers keep running, without traffic; a `kind: worker` App
keeps doing work there until you do.

`replace` sets up the new VM under the same node name with a new address, moves App by App (start,
switch traffic, drain the old one), then cleans the old host. The previous release an App keeps for
`app rollback` moves too. App files do not change.

A run that stops part way reports `E_PARTIAL` with what moved and what is left. Run the same command
again.

## What a release leaves behind

A deploy that fails removes its own containers. If a node stops answering before that, or the command
is killed, they may stay there and Docker starts them again with the node. They get no traffic, but a
`kind: worker` App would do its work twice. `2srv node status` lists them per node, also for a node that
does not answer, with the command that removes them. Nothing removes them on its own; the next deploy
of the App that uses the node, or deleting the App, does. The previous release of a normal deploy is
also shown while it drains; leave it, `app rollback` starts it again.

## When a worker dies

Caddy's health checks take its replicas out within about 10 seconds. An App with replicas elsewhere
keeps serving; requests already waiting on the dead host can time out. An App whose replicas are all on
that node is down. Nothing moves automatically: replace the node, or remove it with `--lost` and edit
`placement`.

## Move the master

[`server move`](move-master.md) works with workers attached. Workers keep their address and learn the
new master's endpoint and key at the switch; their Apps stop for the switch and start after it. A
worker that does not answer before the link is prepared blocks the move. One lost later is reported
and does not stop it: repair it with `node add` using the same name and target; the node keeps the
endpoint it was added with unless you pass `--endpoint`.
`server move rollback` returns the workers to the old master. An App deployed on the new master in the
meantime does not start on its workers again; the command names it, deploy it from the old master.
