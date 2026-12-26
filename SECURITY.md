# Security

## Report a vulnerability

Please report it privately. On [the repository](https://github.com/2found/2server),
open **Security** and choose **Report a vulnerability**.

If that button is missing, open an [issue](https://github.com/2found/2server/issues)
that only asks for a private channel. Leave out the details, host names and logs.

Say which version you run (`2srv --version`), what an attacker needs to have, what
they get, and the steps to reproduce it on a test VM. Never send real secrets,
connection files or control backups.

## Supported versions

Fixes go into the latest release on npm. Older versions get no patches. A global
npm install updates itself; `2srv upgrade` does it now, and
[Updating the CLI](docs/operator-guide.md#updating-the-cli) says how to turn it off.

## What 2server does not protect against

- Root, sudo and Docker administrators on your VMs can read every secret,
  including those of running containers.
- Apps on one server share the Docker network. 2server does not isolate them from
  each other on that network.
- A worker holds the secrets of the Apps placed on it, a copy of the master's
  registry logins and, with a Postgres reader, a full copy of that database. Anyone
  with root on it can read them.
- Error output is redacted, but redaction cannot recognise a secret it was never
  given. Treat error output like any other server log.
- The provider firewall, DNS account and registry account are yours to secure.
