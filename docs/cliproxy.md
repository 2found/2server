# AI gateway (CLIProxyAPI)

Give this prompt to a coding agent in the repository owning your infrastructure:

```text
Read the installed 2server docs/cliproxy.md. Prepare a named ai App from the
cliproxy template on my existing connected VM, with one client key per consuming
app and the model aliases they request. Show me the source manifest and the
exact operator commands. Do not apply, sign in accounts or print credential values.
```

The `cliproxy` template runs [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI),
a single Go binary that serves OpenAI-, Claude- and Gemini-compatible APIs over
provider accounts signed in with OAuth (Codex, Antigravity, Claude, xAI, Kimi).
Apps call it like any OpenAI-compatible endpoint; the gateway picks an account,
refreshes its tokens and retries another account when one fails.

The template pins `eceasy/cli-proxy-api:v8.0.29` and runs it unprivileged with a
read-only root and a 256 MiB limit. An idle instance uses about 20 MiB of memory
and no measurable CPU. Its file logs, request logs, usage statistics and
plugins are off; the official [CLIProxyAPI Management Center](https://github.com/router-for-me/Cli-Proxy-API-Management-Center)
Web UI (`/management.html`) and management API are gated by `CLIPROXY_MANAGEMENT_KEY`.

## Install on an existing VM

Prepare a private env file outside Git with two random single-line values of
20–72 characters from `A–Z a–z 0–9 _ . : + / = -`:

- `CLIPROXY_CLIENT_KEY`: the bearer key an app sends.
- `CLIPROXY_MANAGEMENT_KEY`: used by the `app` commands and the Management
  Center Web UI. Only its bcrypt hash reaches the container.

```sh
2srv init app ai --template cliproxy -o platform/ai.yaml
2srv validate -f platform/ai.yaml
2srv secret set --app ai --env-file /private/ai.env --apply
2srv plan -f platform/ai.yaml
2srv deploy -f platform/ai.yaml --apply
2srv app ai help
```

An example source with one key per consuming app and three aliases:

```yaml
apiVersion: 2server.app/v1
kind: App
metadata: {name: ai}
template: cliproxy
spec:
  clientKeyEnv: [AI_KEY_WEB, AI_KEY_WORKER]
  managementKeyEnv: CLIPROXY_MANAGEMENT_KEY
  routing: round-robin
  models:
  - {alias: fast, channel: antigravity, name: gemini-3.8-flash}
  - {alias: smart, channel: codex, name: gpt-5.6}
  - {alias: smart, channel: xai, name: grok-4.6}
  excludedModels:
  - {channel: antigravity, pattern: '*-image*'}
secrets:
  AI_KEY_WEB: {provider: vm, key: AI_KEY_WEB}
  AI_KEY_WORKER: {provider: vm, key: AI_KEY_WORKER}
  CLIPROXY_MANAGEMENT_KEY: {provider: vm, key: CLIPROXY_MANAGEMENT_KEY}
```

Each `clientKeyEnv` entry needs its own value, different from the management
key. Rotating one app's key is a `secret set` plus a deploy; the other apps keep
working. Accounts live in `/opt/2server/data/ai/auths` (mode 0700) and survive
redeploys; the config file is regenerated from the source on every deploy, so
edit the source, not the VM.

## Models and routing

Clients request upstream model names, or an `alias` you declare per channel.
`fork: true` keeps the upstream name requestable next to the alias.

- One alias resolves to one upstream model on each channel. Declaring it twice
  on the same channel is rejected.
- The same alias on several channels pools their accounts. A failing account is
  retried on the next one, up to `requestRetry` times.
- `routing: round-robin` spreads requests across the ready accounts of the
  highest priority. `fill-first` uses one account until it fails or hits its
  limit.
- Priority makes a fallback. Every account starts at 0; requests go to the
  highest priority that has a ready account, on any channel. Give the accounts
  of a slower or costlier model a lower priority and the alias uses them only
  while every higher one is cooling down or failing:

  ```sh
  2srv app ai priority xai-me.json -10 --apply
  ```

- An account that answers 429 or a quota error cools down until the time the
  provider gives. Cooldowns are saved beside the accounts, so a deploy or
  restart does not send requests to accounts whose quota is already spent.
- A stream that fails before its first byte reaches the client is retried on
  another account once (`streamBootstrapRetries`, default 1).
- Request bodies over `maxRequestBodyMb` (default 32) answer 413.

Upstream models differ in the request fields they accept. Before pointing an
alias at a new model, send it the shapes your apps use, such as
`response_format` or tools; a model that rejects one answers 400.

`app ai models` prints exactly what clients can request, aliases included.

### Native config file

Every CLIProxyAPI option (aliases, OpenAI-compatible API-key upstreams,
`payload` request overrides, routing, retries...) can be set directly in its own
[config format](https://github.com/router-for-me/CLIProxyAPI/blob/main/config.example.yaml)
through the App's [config files](source-config.md#config-files), without a
2server release for each new option. Mount the file over the template's config:

```yaml
configFiles:
- {source: cliproxy.yaml, mountPath: /run/secrets/config.yaml}
spec:
  clientKeyEnv: [AI_KEY_WEB, AI_KEY_WORKER]
  managementKeyEnv: CLIPROXY_MANAGEMENT_KEY
secrets:
  AI_KEY_WEB: {provider: vm, key: AI_KEY_WEB}
  AI_KEY_WORKER: {provider: vm, key: AI_KEY_WORKER}
  CLIPROXY_MANAGEMENT_KEY: {provider: vm, key: CLIPROXY_MANAGEMENT_KEY}
  CLIPROXY_MANAGEMENT_HASH: {provider: vm, key: CLIPROXY_MANAGEMENT_HASH}
  OPENCODE_API_KEY: {provider: vm, key: OPENCODE_API_KEY}
```

```yaml
# cliproxy.yaml: no secret values, only ${NAME} references
config-version: 8
server: {port: 8317}
access: {api-keys: ["${AI_KEY_WEB}", "${AI_KEY_WORKER}"]}
management: {allow-remote: true, secret-key: "${CLIPROXY_MANAGEMENT_HASH}"}
oauth: {auth-dir: /data/auths}
openai-compatibility:
- name: opencode
  base-url: https://opencode.ai/zen/go/v1
  headers: {x-opencode-session: my-gateway}
  api-key-entries: [{api-key: "${OPENCODE_API_KEY}"}]
  models: [{name: deepseek-v4.1-flash, alias: uncensored}]
payload:
  override:
  - models: [{name: uncensored}, {name: deepseek-v4.1-flash}]
    params: {thinking.type: disabled}
```

- Keep `clientKeyEnv` and `managementKeyEnv`: the readiness probe sends the
  first client key, and `app ai ...` commands use the management key.
- The file must carry the management key's bcrypt hash, never the key. Store it
  as its own VM secret and rotate it together with `CLIPROXY_MANAGEMENT_KEY`.
- Keep `oauth.auth-dir: /data/auths`, `server.port: 8317` and the
  `access.api-keys` of every consuming app; the file replaces the whole
  generated config.
- In v8, `antigravity-credits` lives under `oauth.providers`, not at the top
  level: `oauth: {providers: {antigravity: {antigravity-credits: true}}}`. A
  top-level `providers` block is an unrecognized section: the loader comments it
  out during migration and the switch has no effect. The template's
  `antigravityCredits: true` renders the correct nested block.
- A `payload` rule that matches no model is ignored silently. After a change,
  send the affected model a request and check the effect (for example, that
  `reasoning_tokens` is gone).
- Start from the config a running release renders: it is the template's output
  for your current spec. Replace each secret value with its `${NAME}`.

The template fields `models`, `excludedModels`, `openaiProviders`,
`payloadOverrides`, `antigravityCredits`, `routing`, `requestRetry`,
`maxRetryIntervalSeconds`, `streamKeepaliveSeconds`, `streamBootstrapRetries`
and `maxRequestBodyMb` render the same config for sources without a config
file. They are kept for compatibility, ignored when a config file is mounted,
and gain no new upstream options.

## Accounts, quota and Web UI

```sh
2srv app ai accounts                       # name, provider, label, state, throughput, cooldowns
2srv app ai quota [codex-me.json]          # live remaining upstream quota % and reset windows
2srv app ai reset-quota codex-me.json --apply # or --all --apply to clear active cooldown latches
2srv app ai login codex --apply            # also: antigravity, claude, xai, kimi
2srv app ai import --file /private/codex-me.json --apply
2srv app ai priority codex-me.json 5 --apply  # higher is tried first (default 0)
2srv app ai disable codex-me.json --apply  # stop routing, keep tokens
2srv app ai enable codex-me.json --apply
2srv app ai remove codex-me.json --apply   # delete the account and its tokens
```

`login` prints the provider's sign-in address. Codex, Antigravity, Claude and
Kimi then redirect the browser to `http://localhost:PORT/...`; the command
listens on that port on your machine and forwards the redirect to the gateway.
If the browser runs on another machine, or the port is taken, paste the address
the browser ends on (it may show a connection error). xAI uses a device code
instead, which the command prints. The command waits up to five minutes for the
gateway to store the account.

`import` uploads an auth file in CLIProxyAPI's format. The file must be private
(`chmod 600`), JSON with a provider `type`, and named `*.json`; an account with
the same name is replaced. Most providers rotate refresh tokens: an account
active in two gateways at once logs one of them out. Move an account (sign in
again, or import and then stop the old gateway), do not copy it.

`quota` queries live remaining quota percentages and reset windows through the
container's `/v0/management/api-call` token substitution (`$TOKEN$`), so raw
OAuth tokens never leave the container. When a Google Antigravity account needs
security verification (`403 VALIDATION_REQUIRED`), `quota` surfaces the
`validationUrl` to open in a browser. `reset-quota` clears active quota
cooldown latches (`POST /v0/management/reset-quota`) without restarting the
container. The official Management Center Web UI is stored in `/data/static`
and served at `/management.html` (and `/` when routed by your edge proxy).

The Management Center manages accounts and live state, but it cannot save
configuration: CLIProxyAPI persists every config change back to the file named
by `-config`, which is the release's read-only `config.yaml`. A save therefore
fails with `open /run/secrets/config.yaml: read-only file system` and reports
that only part of the change was applied. Configuration belongs in the App
source — the template's `spec` fields or its mounted config file — followed by a
deploy. Account commands (`login`, `import`, `priority`, `disable`, cooldown
resets) write separate files under `/data/auths` and do persist.

### Quota alert

`spec.quotaAlert` is opt-in. Deploying it adds a sidecar container,
`two-SERVER-NAME-quota-alert`, to the gateway's compose project. Every few
minutes it reads the gateway's live quota and posts to a Discord webhook when a
model's pool is nearly exhausted. Nothing of it runs on the VM host.

```yaml
spec:
  quotaAlert:
    webhookEnv: DISCORD_ALERTS_WEBHOOK_URL   # VM secret holding the Discord webhook URL
    models: [gemini-4-hydrogen-tiered-high]   # optional; default: every model with quota data
    thresholdPercent: 10                     # default 10
    intervalMinutes: 5                       # default 5
    repageMinutes: 120                       # default 120
    # image: oven/bun:1.4.4-distroless@sha256:...   # default; must be digest-pinned
secrets:
  DISCORD_ALERTS_WEBHOOK_URL: {provider: vm, key: DISCORD_ALERTS_WEBHOOK_URL}
```

```sh
2srv secret set --app ai --env-file /private/ai.env --apply   # adds DISCORD_ALERTS_WEBHOOK_URL
2srv deploy -f platform/ai.yaml --apply                       # adds the sidecar; removing the option removes it
2srv logs extension ai                                        # gateway logs; the sidecar: docker logs two-SERVER-ai-quota-alert
```

- **Same data as `quota`.** The sidecar calls the gateway's management API by
  its container name on the shared network, using the same probes as
  `app ai quota` (per account: provider, label, status, `quotas[]` with model,
  remaining percent and reset time, plus per-model cooldown state). `models`
  names those upstream model keys (`gemini-4-hydrogen-tiered-high`,
  `gemini-4-hydrogen-high`, `gemini-4-hydrogen-xhigh`, `gemini-3.8-flash-high`,
  `claude-sonnet-5-5-high`, `claude-opus-5-5-high`, `claude-opus-4-6-thinking`,
  `gpt-oss-120b-medium`, `codex-primary`), not client aliases.
- **A pool, not an account.** A model is low when the best remaining percent
  across its enabled accounts is at or below `thresholdPercent`; one exhausted
  account while another has quota does not alert. The message names the model,
  the best remaining percent, how many accounts are at 0% and the earliest reset
  time in UTC and Asia/Ho_Chi_Minh.
- **Capacity is lane-aware.** Hydrogen free lanes may expose no quota percentage
  at all; their failures appear as per-account, per-model cooldowns. For every
  watched model the alert therefore also computes how many enabled accounts can
  serve it. When that count reaches zero it pages once with the blocking cooldown
  or probe error and earliest retry time; recovery sends one message. A cooldown
  on another Hydrogen lane does not remove the account from this lane's pool.
- **Once per transition.** Low alerts once; while it stays low it is silent until
  `repageMinutes` pass, then re-pages ("still low"); recovery sends one
  "recovered" message. Models are tracked independently. State lives in
  `/opt/2server/extensions/NAME/quota-alert.d/state.json` and is only advanced
  after Discord accepts the message, so a failed post is retried on the next run.
- **Account trouble.** An enabled account that is unavailable without a quota
  cooldown, shows status `error` or fails its quota probe for two runs in a row
  is reported in one "accounts" message (labels such as emails are included;
  tokens, keys and response bodies never are). Accounts you disabled with
  `app ai disable` are only counted.
- **Accounts Google wants verified are taken out.** An enabled Antigravity
  account that answers `403 VALIDATION_REQUIRED` (to the quota probe, or as the
  error the gateway stored from a live request) cannot recover by waiting, and
  CLIProxy ends the request on every Antigravity 403 instead of falling through
  to the next channel: each time its cooldown lapsed, one request failed. The
  alert disables it through the management API and sends one "disabled"
  message. Sign in to that Google account, complete the verification, then
  re-enable it (`app ai enable`); re-enabling clears the stored error, so the
  account is judged by its next answer. Other 403s (a request the provider
  refuses, a ToS ban CLIProxy handles itself) are left alone.
- **Gateway trouble.** If the management API is unreachable or rejects the key
  for three runs in a row, one "gateway" message is sent, and one more when it
  answers again.

**Isolation.** The alert must assume the worst. If the gateway is compromised,
it controls every byte the alert reads. If the alert's own image is compromised,
it holds the management key and the webhook URL. Neither case reaches the host:

- The program (`quota-alert.ts`, plain TypeScript) runs on a distroless Bun
  image pinned by digest. The image has no shell or package manager. The
  container runs as its own uid `65533` (the gateway is `65532`), with a
  read-only root, `cap_drop: ALL` and `no-new-privileges`. Its limits are
  128 MB of memory, 0.1 CPU and 64 PIDs. It publishes no ports and has no
  Docker socket or host path except its own state directory.
- The management key and webhook URL reach it as one file in the release,
  `0400` and owned by uid `65533`, mounted read-only. They are never in the
  compose file, environment, arguments, logs or Discord messages. The program
  and its config are root-owned and read-only.
- Gateway data is parsed as data only:
  - Error texts are built from validated integers.
  - Every label or provider shown in Discord is put inside an inline code span,
    after control, bidi and backtick characters are removed and the text is
    capped.
  - Mentions are disabled, and a message is cut to 1900 characters.
  - Responses are capped at 4 MB, calls time out after 30 s and redirects are
    refused.
  - A forged antigravity endpoint that is not an `https://` host is replaced
    by the default.
- On the host, the deploy only creates the state directory and gives it to uid
  `65533` with `chown -h`, which never follows a link the sidecar planted. Root
  never reads what the directory holds.
- The worst a compromised sidecar can do is what the gateway's management key
  already allows, plus posting to the webhook. To recover, rotate both keys with
  `secret set` and run a deploy.

2server 0.2.32 and earlier ran this alert as a root systemd timer on the host.
Every deploy of a cliproxy app, with or without `quotaAlert`, removes those
units, their lock and their metrics file.

Without `--apply`, mutating commands print what they would do. With it, they
hold the instance's deploy lock, so they never interleave with a deploy of the
same app. Keys travel on stdin to a private temp directory on the VM, never in
arguments or the process list.

## Clients

No host port is published. Apps on the VM's 2server network bind the endpoint:

```yaml
bindings:
  AI_BASE_URL: {extension: ai, output: endpoint}
```

The endpoint is `http://two-SERVER_NAME-ai:8317`; OpenAI SDKs use
`$AI_BASE_URL/v1` with their client key. Internal traffic does not leave the VM.

For clients elsewhere, add an HTTPS Domain. The example server is named
`example`; substitute your server and zone:

```yaml
apiVersion: 2server.app/v1
kind: Domain
metadata: {name: ai}
spec:
  zone: example.com
  hosts: [ai.example.com]
  cache: app
  upstream: {kind: proxy, target: 'two-example-ai:8317'}
```

The OpenAI-compatible `/v1` API still needs a client key. The Management Center
at `/management.html` is gated by `CLIPROXY_MANAGEMENT_KEY`. If you expose the
App through a Domain, block `/v0/management/auth-files/download*` at the edge —
that path returns OAuth refresh tokens. `streamKeepaliveSeconds` (default 15)
sends SSE comments while a started stream is idle, so proxies with an idle
timeout (Cloudflare: 100 s) keep long streams open. A non-streaming request
that takes longer than such a timeout fails at the proxy; apps on the VM should
use the internal endpoint. After adding a Domain,
check one streaming request end to end.

## Upgrade and retirement

Bump `image` in the source and deploy; the release is verified with an
authenticated `GET /v1/models` before it becomes current, and the previous
release is restored if it fails. Restarting or deleting the App keeps its
accounts. `2srv app ai delete --purge --apply` removes everything, including
the accounts and the app's VM secrets; see
[extension purge](extensions.md#removing-an-app-completely). Delete or reroute
its Domain first.
