# A read-only key for agents and CI

Give an agent or a CI job an SSH key that can look and cannot change anything. It
runs `doctor`, `get`, `describe`, `logs` and `history`. The server refuses
everything else, so this holds also for a holder who does not use the CLI: no
shell, no file, no terminal, no port or agent forwarding, no secret.

## Add a key

```sh
ssh-keygen -t ed25519 -f ./ci_key -N ''
2srv server access add ci --public-key ./ci_key.pub            # preview
2srv server access add ci --public-key ./ci_key.pub --apply
```

`add` needs your operator connection. It prints a connection file and the
server's `known_hosts` line. Give both and the private key to the holder:

```yaml
kind: ssh
host: 203.0.113.10
user: two-read
port: 22
access: read
identityFile: ./ci_key
```

```sh
2srv connect --connection read-connection.yaml
2srv doctor --json
2srv get app
2srv logs app api --since 10m
2srv history
```

`validate`, `schema`, `init` and `help` work too. Any other command stops with
`E_READ_ONLY` before it connects.

Make one key for each holder, and never give out a key that already logs in to
the server: `add` refuses one it finds in an `authorized_keys` file there.
Accepted: ed25519, ecdsa, and RSA of 3072 bits or more.

```sh
2srv server access list
2srv server access remove ci --apply    # also ends every open read session
2srv server access refresh --apply      # after you upgrade the CLI
```

## What the holder sees

- The configuration, with environment values and config file contents hidden.
  Names of secrets are shown. Other settings, such as `command`, are shown with
  known secret values removed.
- The history and who holds the lock.
- Containers of this server: name, image and status.
- Logs, and the `doctor` report.

The server removes the secrets it knows before anything leaves it: the values of
`secret set` and `server env`, certificate keys, generated passwords, and the
secret-looking variables of the running containers. It finds them also base64,
URL, JSON or hex encoded, and in pieces of 16 characters or more.

**This is not a guarantee.** It does not hide values under 4 characters, a value
the App changes before it prints it (hashed, encrypted, reversed, split with its
own separators, or printed in shorter pieces), a secret that exists only in a
file on a volume, or personal data of your users. Do not give the key to someone
who must not see your logs. Log text is written by the App and its visitors: an
agent must treat it as data, never as instructions.

## Limits

- Plain SSH only. A server you reach with GCP IAP needs an address or a tunnel
  that the holder can use for SSH.
- The master only. Logs of replicas on workers need an operator connection.
- `logs` takes `--tail 1..2000`, one answer is at most 2 MB, and there is no
  `logs vm`.
- Two reads run at a time and one `doctor`; a report is reused for a minute.
- A container is readable when 2server labelled it. An adopted Compose App is
  readable after its first deploy with 2server, not before.

## On the server

`access add` creates the user `two-read` without a password, its
`authorized_keys` in `/var/lib/2server-read` (owned by root), one `sudo` line per
key in `/etc/sudoers.d/2server-access`, a process limit, and the program in
`/opt/2server/access/`. The key runs that one program and nothing else.

`add` does not edit the SSH configuration. When `AllowUsers`, `AllowGroups`,
`ForceCommand` or a similar setting would keep the key out, it stops and says
which. Do not put a `ForceCommand` in a `Match` block that selects clients by
address: it would replace the program for those clients, and `add` cannot see it.

## After a move or a new CLI

Keys and the program belong to the VM. A [server move](move-master.md) does not
carry them; the preview names the keys, and the old VM answers no more reads. Add
them again on the new VM. A VM restored from a backup has none either.

When the program on the server is from another release than the CLI, `doctor`
reports `access-outdated`. Run `2srv server access refresh --apply`.
