# Quick start: from an empty VM to a release and a backup

You end with an app released twice, rolled back once, and an encrypted backup of
the server's configuration off the VM.

## What you need

- **A VM** with Debian 12 or 13, or Ubuntu 22.04 or 24.04, with Python 3, SSH by
  key and passwordless sudo. 2 GB of RAM is a good start
  ([sizing](reliability.md#sizing-the-vm)).
- **On your machine:** Bun 1.3 or newer, Node 20 or newer, `ssh`, and
  [`age`](https://github.com/FiloSottile/age) for the backup.
- **A container image** in a registry. It must serve HTTP and have a path that
  answers 2xx when it is ready.
- **For public HTTPS:** a domain whose zone uses Cloudflare nameservers, and
  ports 80 and 443 of the VM open to Cloudflare. Without a domain the app runs on
  the server with no public address; skip the steps marked *domain*.

```sh
npm install -g @2server/cli
2srv --version
```

Run everything below from your app's repository. Every command that changes the
server needs `--apply`; without it you see what would happen.

## 1. Set up the VM

Connect once with plain SSH and compare the host key with what your provider
shows. 2server never accepts an unknown host key.

```sh
ssh deploy@203.0.113.10 true
2srv init server my-server -o server.local.json
```

Edit `server.local.json` and add it to `.gitignore`. It is created with an example
address and `"user": "ubuntu"`: put your VM's address and your SSH user there.

```json
{
  "version": 1,
  "name": "my-server",
  "ssh": {"kind": "ssh", "host": "203.0.113.10", "user": "deploy"},
  "edge": {"mode": "managed"}
}
```

| Field | When you need it |
| --- | --- |
| `ssh.port` (a number, such as `2222`), `ssh.identityFile` | SSH is not on port 22, or the key is not one your SSH agent or `~/.ssh/config` offers |
| `originIp` | *domain:* the public IPv4 address differs from `ssh.host` |

For GCP through IAP, see [the connection object](control-state.md#machine-b-only-the-connection).

*Domain:* put a [Cloudflare token](cloudflare-tokens.md) in a private file
outside the repository:

```sh
umask 077
printf 'CLOUDFLARE_API_TOKEN=%s\n' "$TOKEN" > ../server.env
```

Set up the VM. Add `--env-file ../server.env` to both commands if you made that
file.

```sh
2srv server bootstrap -f server.local.json           # says what it will do
2srv server bootstrap -f server.local.json --apply
```

Bootstrap installs Docker and Caddy, hardens SSH and
the kernel ([what changes](operator-guide.md#host-security-baseline)), stores the server's
state on the VM and saves the SSH connection in `.2server/`, which Git ignores.
Every later command uses that connection.

Commands that change the server also print lines starting `[2srv lock]`. They
report the [lock](locking.md) being taken and freed, and are not errors.

**Check:** the command ends with `Server ready`.

On another machine, or for a VM that 2server already manages, do not bootstrap
again: run `2srv connect --ssh deploy@203.0.113.10`.

### Private registry

The VM pulls images as root. For a private image, log in there once. The token
goes over stdin, so it stays out of the process list and shell history:

```sh
ssh deploy@203.0.113.10 'sudo docker login ghcr.io -u YOUR_USER --password-stdin' < ../registry-token
```

## 2. First release

```sh
2srv init app api -o api/2server/deploy.yaml
```

Edit the generated file so it looks like this, with your app's values. The `env`
and `secrets` blocks are not generated: add them if your app needs them.

```yaml
apiVersion: 2server.app/v1
kind: App
metadata: {name: api}
spec:
  image: ghcr.io/your-org/api:1.0.0
  port: 8080            # the port your app listens on
  healthPath: /healthz  # answers 2xx when ready
  memoryMb: 256
  cpus: 0.5
  isolated: true        # other Apps cannot reach it; see below
  env:
    NODE_ENV: production
  secrets:              # remove this block if the app needs no secret
    API_TOKEN: {provider: vm, key: API_TOKEN}
domains:                # remove this block for an app without a domain
  - name: api
    zone: example.com
    hosts: [api.example.com]
    upstream: {kind: import, name: up_two_api}
```

`isolated: true` gives the app a network of its own: only the web server and the
services you name under `bindings` share it. Remove the line if another App must
call this one by container name, or if it runs on workers. See
[network isolation](source-config.md#network-isolation).

Apps run with every Linux capability dropped. Listening on a port such as 80
still works. An image whose program carries a file capability (Caddy's does) fails
to start unless you add `capabilities: [NET_BIND_SERVICE]` under `spec`; see
[restricted capabilities](source-config.md#restricted-capabilities).

If the app has secrets, store their values on the VM from a private file outside
the repository, one `NAME=value` per line:

```sh
umask 077
printf 'API_TOKEN=%s\n' "$API_TOKEN" > ../api.env
2srv secret set --app api --env-file ../api.env --apply
2srv secret list --app api
```

Preview, then release:

```sh
2srv validate -f api/2server/deploy.yaml
2srv plan -f api/2server/deploy.yaml
2srv deploy -f api/2server/deploy.yaml --apply
```

`deploy` pins the image to its digest, starts it, waits for `healthPath`,
switches traffic and then handles the domain. The text output shows what
changes and ends with `Deployed App/api` and the image. Add `--json`
for a one-object result with the digest and the colour now serving.

**Check:**

```sh
2srv app api get          # the image digest the server holds
2srv get pod              # containers and their state; names end in -blue or -green
2srv app api logs
curl -I https://api.example.com/     # domain
```

`get pod` also lists the stopped containers of the previous release, kept for
rollback. Right after a release both can show `Up` while the old one finishes.

Without a domain there is no address to request from your machine. A release that
succeeded has already had a 2xx from `healthPath` on the VM, and a missing secret
stops `plan` before anything changes.

## 3. Second release

Change `spec.image` in the file and deploy it again. Or keep the file and pass
the image you just built:

```sh
2srv deploy -f api/2server/deploy.yaml --image ghcr.io/your-org/api:1.1.0 --apply
```

The new version starts beside the old one. Traffic moves once, after it is ready;
the old one finishes its open requests and stops.

**Check:** `2srv app api get` shows a new digest.

### When a release fails

The command exits 1 with `E_ROLLOUT_UNHEALTHY`, the container state and the app's
last log lines. The version that was serving keeps serving. Check `port`,
`healthPath`, the secrets and the logs, then deploy again. Log lines that mention
passwords, tokens or keys are hidden
([what errors show](cli-contract.md#what-errors-show)).

A failed release also removes the previous release that was kept for rollback.
There is nothing to roll back to until the next release succeeds.

*Domain:* a deploy handles the domain after the traffic switch. When only that
part fails, the command exits with another code, such as `E_DNS_VERIFY` or
`E_CLOUDFLARE_AUTH`, and the new version already serves. Fix the cause and deploy
again, or roll back.

## 4. Roll back

```sh
2srv app api rollback --apply
```

Traffic returns to the release before the current one, with its image and
settings. It needs one: an app released only once has nothing to return to. Right
after a release the command can wait about `drainSeconds` (70 by default) while
the old version finishes, without printing anything. It ends with
`Rolled back App/api to` and the image.

**Check:** `2srv app api get` shows the first digest again.

Rollback does not undo database migrations, and it does not change your file: the
next `deploy` of the file releases what the file says.

## 5. Back up

The backup holds the server's configuration, secrets and certificates, encrypted
to a key you keep. Make the key once, store it outside the repository and keep a
copy in your password manager. Without it the backup cannot be read.

```sh
age-keygen -o ../recovery.agekey
age-keygen -y ../recovery.agekey > ../recipients.txt
2srv server backup --output ../server.age --recipient-file ../recipients.txt
```

**Check** that the file can be read back. The restore preview decrypts and
validates it and changes nothing:

```sh
2srv server restore -f server.local.json --backup ../server.age \
  --backup-identity ../recovery.agekey
```

It passed if it exits 0 and prints `The backup of my-server is readable.` A wrong
key or a damaged file fails instead. `--apply` is for a replacement VM: a server
that already has state of its own refuses it (`E_CONFIRM`).

Copy `server.age` off your machine and the VM, and repeat the backup after you
change configuration or secrets.

**It does not contain** database data, volumes, images or Terraform state. For a
database, turn on [PostgreSQL backups](postgres.md#backup-configuration). To
rebuild a lost server, see
[restore on a replacement VM](control-state.md#when-the-old-vm-is-gone).

## Next

| You want to | Read |
| --- | --- |
| Add Postgres, Redis or another service | [Apps from templates](source-config.md#apps-from-templates) |
| Release from GitHub Actions | adapt [the example workflow](../examples/ci/release.yml) |
| Move to a new VM or operating system | [Move a server](move-master.md) |
| Run the app on a second VM | [Worker nodes](cluster.md) |
| Show a maintenance page | [Maintenance](maintenance.md) |
