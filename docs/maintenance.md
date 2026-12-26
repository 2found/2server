# Maintenance page, DNS switch and boot image

## Maintenance page

Show a 503 page instead of published sites while Apps keep running.

```bash
2srv server maintenance on                                  # preview
2srv server maintenance on --apply                          # every published domain
2srv server maintenance on --domains web --retry-after 600 --page back-soon.html --apply
2srv server maintenance status
2srv server maintenance off --apply                         # or: off --domains web --apply
```

The command uses the saved connection, `--ssh`, `--connection` or `-f server.json`.
`on` and `off` take the `domains` reservation. It needs `edge.mode: managed`: it
refuses a server with an existing (adopted) Caddy, where only
[`server move`](move-master.md#an-existing-caddy-and-adopted-apps) shows the page.

- **What visitors get.** Every path and method answers `503` with `Retry-After`
  (1 to 86400 seconds, default 300), `Cache-Control: no-store` and
  `X-2server-Maintenance`. TLS and certificates are unchanged.
- **The page.** The built-in page is in English and Vietnamese, follows the
  visitor's light or dark setting and loads nothing else. `--page` takes one
  HTML file up to 64 KiB; inline its styles and images.
- **Which domains.** Names are Domain names, including those of extensions such
  as monitoring. Without `--domains`, `on` covers every published domain and
  `off` restores every one.
- **Running `on` again** adds domains. The latest `--retry-after` and `--page`
  apply to all held domains; leaving `--page` out restores the built-in page.
- **Deploys still work.** A domain deploy stores the new site and keeps the page
  up; `off` publishes the new site. Public and origin checks skip a held host and
  print a warning, so check the site yourself after `off`. Apps keep their own
  readiness checks during a rollout.
- **After `off`** the command reports what each restored host answers.

Some extension commands run their own public check, which fails while the page
is up. Turn maintenance off before deploying those.

On the VM, the active edge release keeps each held site in `live/` and serves a
maintenance site from `sites/`, with the held site appended as comments so that
retirement and purge checks still see its upstreams.

## Switching DNS to another origin

`server move` uses this; there is no separate command. The preview lists every
configured host, including extension domains. A record changes only when all of
these hold:

- it is an `A` record,
- its comment is `2server:<server>:<domain>`,
- it points at the old address.

Other records are listed and left alone. The switch stops before any write when
a record of a configured host has our comment but points somewhere else, or points
at the old address without our comment. A record of any other host that points at
the old address does not stop the switch: the preview and the `dns` step name it,
and you change it yourself. The rest of the zone is counted by type. Each zone changes in one Cloudflare batch; if
a zone fails, all records return to the old address. TTL and the proxy setting
are not touched.

## Boot image

| Provider | Variable | Default |
| --- | --- | --- |
| GCP | `image` | `debian-cloud/debian-12` |
| AWS | `ami_id` | none; set a Debian 12 or 13, or Ubuntu 24.04, amd64 AMI |

For a new GCP VM on Debian 13:

```hcl
image = "debian-cloud/debian-13"
```

Changing `image` on an existing VM makes Terraform replace the VM and its boot
disk. Keep the value you created it with.
