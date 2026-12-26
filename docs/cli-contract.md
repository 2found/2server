# CLI contract

What a script, CI job or agent can rely on. `2server` is a compatibility alias of
`2srv`.

## Version, help and typos

- `2srv --version` (also `-v`, `version`) prints the package version.
- `--help` or `-h` after any command, or `2srv help COMMAND`, prints that
  command's forms and runs nothing.
- An unknown command, subcommand, resource or template name exits 2 and names the
  closest ones.

## Exit codes

| Exit | Meaning |
|---|---|
| 0 | Done, or a preview that changed nothing. For `doctor`: it could look, with or without findings |
| 1 | The operation failed |
| 2 | Wrong usage, or a file that is not valid |
| 3 | Refused by the state of the server; nothing was changed by this run |
| 4 | Cannot connect, or not allowed |
| 5 | Partly applied; the message says what to run next |

## `--json`

`--json` works with every command. Stdout then carries exactly one JSON object;
progress and prose go to stderr, also the line that says the CLI
[updated itself](operator-guide.md#updating-the-cli). Without `--json` the text on stdout is unchanged.
A command that would ask a question does not ask under `--json`.

```json
{"schema":"2server.cli/v1","ok":true,"command":"deploy","server":"prod","data":{},"warnings":[]}
{"schema":"2server.cli/v1","ok":false,"command":"deploy","server":"prod","warnings":[],
 "error":{"code":"E_LOCKED","message":"…","hint":"…","retryable":true,"step":"lock","details":{}}}
```

`server` is absent when a command failed before it knew the server. `hint`, `step`
and `details` are absent when there is nothing to say. `retryable` means the same
command may succeed later without a change.

### `data`

| Command | `data` |
|---|---|
| `validate` | `{valid, kind, name, config}` |
| `plan`, `deploy -f` | `{revision, resource, changes: [{path, action}], domains: [{host, action}], restarts: []}`; Apps and templates add `image`, `previous` |
| an applied App deploy or rollback | adds `generation`, the colour now serving, `image`, `previous` |
| `get`, `describe` | the objects the text output prints |
| `doctor` | `{server, checkedAt, healthy, checked: [], findings: [{id, severity, subject, summary, fix, firingSince?}], unchecked: [{id, reason}]}` |
| `upgrade` | `{previous, version}`; `--check`: `{current, latest, automatic}`; `--auto`: `{automatic}` |
| `node …`, `server move …`, `server maintenance …` | the state of the node, move or maintenance page |
| commands of a template (`app NAME …`) and others that print | `{output}`: their text, parsed when it is JSON |

`action` is `add`, `change` or `remove` for a field, and `add`, `change` or `keep`
for a domain host. `changes` names fields and never carries values.

### `doctor`

`2srv doctor` exits 0 when it could look, also when it found problems, so read
`data.healthy`. It is `false` with any `critical` or `warning` finding, or when
`unchecked` is not empty. It exits 2 for wrong usage or a file that is not valid,
3 for a server that has moved, 4 when it cannot connect or the VM does not answer
in time, and 1 when 2server does not manage the VM or the check does not finish.

`findings` are sorted by severity (`critical`, `warning`, `info`), then `id` and
`subject`. An `id` keeps its meaning and new ids can appear; [doctor](doctor.md#findings)
lists them. `fix` is a command, a command with a value to fill in, or a page: do
not run it without reading it. `firingSince` is there when a monitoring alert
reports the same problem. `checked` names the checks that looked at all they
should; a part that the server does not have is in neither list. The wording of
`summary`, `reason` and `fix` is not part of the contract.

## Error codes

| Exit | Codes |
|---|---|
| 1 | `E_FAILED`, `E_ROLLOUT_UNHEALTHY`, `E_IMAGE_PULL`, `E_DNS_VERIFY`, `E_LINK_DOWN`, `E_TERRAFORM`, `E_BACKUP` |
| 2 | `E_USAGE`, `E_UNKNOWN_COMMAND`, `E_UNKNOWN_TEMPLATE`, `E_INVALID_FILE`, `E_MISSING_SECRET`, `E_UNKNOWN_NODE`, `E_NOT_EXPOSED` |
| 3 | `E_LOCKED`, `E_SERVER_CHANGED`, `E_SERVER_MOVED`, `E_CLI_TOO_OLD`, `E_MOVE_BLOCKED`, `E_MOVE_OPENED`, `E_LAST_REPLICA`, `E_NODE_IN_USE`, `E_DNS_NOT_OWNED`, `E_CONFIRM` |
| 4 | `E_SSH_UNREACHABLE`, `E_SSH_AUTH`, `E_SSH_HOST_KEY`, `E_SUDO`, `E_CLOUD_AUTH`, `E_CLOUDFLARE_AUTH`, `E_NODE_UNREACHABLE`, `E_NOT_CONNECTED` |
| 5 | `E_MOVE_INCOMPLETE`, `E_STATE_SAVE`, `E_PARTIAL` |

One code has two exits: `E_MOVE_INCOMPLETE` is 5 when this run stopped partway, and 3 when
an unfinished move refuses another command, which then changed nothing.

A code keeps its meaning. A new code can appear, so branch on the exit code for a
code you do not know. A failure without a code of its own is `E_FAILED`.

## What errors show

A failing tool (SSH, a script on the server, Docker, Terraform) is reported with
its cause, or the last lines of its error output: at most 20 lines and 4 KiB.
Before anything is printed, the secret values the session knows (also base64 and
URL-encoded), private key blocks, `Bearer` tokens, passwords in URLs and
`password=`/`token=` values are replaced by `[redacted]`. When a
release fails, the last lines of the App's own log are quoted, each starting with
`| `. In those lines any 8 characters in a row that also occur in a secret of the
session are hidden too. Lines that mention a password (also `passwd`,
`passphrase`, `pwd`, `_pass`), secret, token, credential, cookie, API, access or
signing key, `authorization` or `bearer` are not quoted, because an App can log a
value that 2server was never given. Their number stands in their place, and in
`error.details.hiddenLogLines` with `--json`. So `password authentication failed`
or `JWT_SECRET is not set` shows up only in that number. The failed container is
removed and `2srv app NAME logs` shows the serving release: to read the full log,
run the image with the same settings elsewhere. Redaction cannot recognise a secret it was never given
and that has none of these shapes, nor one that the App encrypted, split or
encoded in an unusual way, so treat error output like any other server log.

## What counts as breaking

A release that changes any of these says so in the [changelog](../CHANGELOG.md):

- the meaning of an exit code or of an error code;
- a field of the envelope, or of `data` in the table above, that is removed,
  renamed or changes type;
- a command or option that is removed or changes what it does.

New commands, options, error codes and fields can appear in any release. The
wording of messages, hints and text output is not part of the contract: read
`--json` in scripts. Before 1.0 a breaking change can come in a minor release, so
pin the CLI version in CI.

## CI

[examples/ci/release.yml](../examples/ci/release.yml) releases on a push to
`main`, `stg` or `dev`, each to its own server. Its steps were run by hand, not yet
on GitHub: try it on `dev` first.
