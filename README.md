# claude-bridge

A single-file Bun server that exposes a logged-in **Claude Code CLI** subscription as an
Anthropic-compatible `POST /v1/messages` endpoint. One CLI child process per accepted turn.

```
HTTP client → claude-bridge (shared key) → claude CLI (subscription login) → Anthropic
```

It exists for one narrow job: let a component that speaks the Messages wire format — an LLM
gateway, an internal tool, a script — reach a subscription login that only the official CLI can
use, without handing that login to every caller.

**Read [LIMITS.md](LIMITS.md) before relying on this.** It is short and lists what is not true
about this bridge. In particular: conversation history is replayed as text, one shared subscription, no per-caller budgets, and
using a subscription this way is a terms-of-service question you have to settle yourself.

## Install the command

```sh
curl -fsSL https://pixie-sh.github.io/claude-bridge/install.sh | sh
```

This puts `bridge.ts` and `cli.ts` from the latest release in `~/.local/share/claude-bridge`,
checked against the release's `SHA256SUMS`, and the `claude-bridge` command in `~/.local/bin`. It
needs Bun and curl, and uses no root and installs no service; that is the separate
`claude-bridge service install` below. To read it first, download
[`install.sh`](https://pixie-sh.github.io/claude-bridge/install.sh), read it, and run `sh install.sh`.
`--dry-run` downloads and verifies but writes nothing; `CLAUDE_BRIDGE_VERSION=v0.1.0` pins a release.

## Quickstart

Requires [Bun](https://bun.sh) and a `claude` CLI on `PATH` that is already logged in
(`claude auth login`). No runtime dependencies.

```sh
export BRIDGE_SECRET="$(openssl rand -hex 32)"
bun bridge.ts
```

Binds `127.0.0.1:8787`. Check it is alive without spending quota:

```sh
curl -s http://127.0.0.1:8787/health   # → ok
```

One turn:

```sh
curl --fail-with-body -N http://127.0.0.1:8787/v1/messages \
  -H "x-api-key: $BRIDGE_SECRET" -H 'content-type: application/json' \
  -d '{"model":"haiku","max_tokens":32,"messages":[{"role":"user","content":"Say hello"}],"stream":true}'
```

Every authenticated messages request can spend subscription quota. Some models, notably Fable,
can use paid Claude usage credits depending on your plan and settings. Headless Claude Code may
use those credits without prompting. Check your account's usage settings before enabling a model.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `BRIDGE_SECRET` | — (required) | Shared key callers send in `x-api-key`. Must not start with `sk-ant-oat` (that prefix is treated as an OAuth bearer by upstream tooling and tends to get mishandled). |
| `BRIDGE_HOST` | `127.0.0.1` | Bind address. Keep it loopback unless something in front of it authenticates. |
| `BRIDGE_PORT` | `8787` | Bind port. |
| `BRIDGE_MAX_QUEUE` | `32` | Waiting requests per instance (`0` to `32`); up to 16 turns run at a time. |
| `BRIDGE_MAX_BODY` | `32` | Maximum request body in MiB (positive integer). Image-heavy histories may need a higher per-instance value. |
| `BRIDGE_TURN_TIMEOUT` | `600` | Seconds a turn may run after admission before the child is killed and the turn fails (`504`, or an SSE `error` once streaming). |
| `BRIDGE_EMPTY_SYSTEM` | off | Send an empty system prompt when the client omits one. Intended to cut prompt-cache tokens for workloads that don't want the CLI's default prompt; the saving is unmeasured. |

| `BRIDGE_CLI` | `claude` | Command used for each turn, split on spaces. Intended for rehearsing against a stand-in (see `./smoke.sh`) — pointing it at something else is how you test, not how you run in production. |

The child receives only `PATH`, `HOME`, `USER` (the macOS keychain lookup needs it),
optional `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS` and two switches that turn off
deferred tool loading and claude.ai connectors. It does not inherit `BRIDGE_SECRET`,
`ANTHROPIC_API_KEY`, or provider override environment variables. The CLI reads its own stored
login for the service user; the gateway never gets that login.

Run it in a clean working directory under a dedicated OS user or profile. The bridge passes
`--tools '' --setting-sources '' --strict-mcp-config --no-session-persistence --permission-prompts none`
and disables auto-memory, so the child loads no built-in tools, settings, hooks, plugins,
`CLAUDE.md`, sessions or approvals, and the only MCP server it sees is the bridge's own (below) —
but a clean directory and a dedicated identity are what actually bound the blast radius.

## Wire contract

The overall API schema (routes, errors, what is out of scope) is in [API.md](API.md);
`claude-bridge openapi --json` prints it as an OpenAPI 3.1 document.

`GET /health` → `ok`, unauthenticated liveness only (not a login or quota check).

`GET /v1/models` lists the pinned Haiku, Sonnet, Opus and Fable model IDs used by the gateway
command. It requires the bridge `x-api-key`, returns the whole catalog in one Anthropic-style
page, and spends no quota. It does not check which models your account is entitled to use.
The `created_at` field uses the Unix epoch because the bridge does not track model release dates.
`POST /v1/messages` → the request fields below; anything else 404s. Routes match the URL path, so
a query string does not change routing.

| Field | |
|---|---|
| `model` | `opus`, `sonnet`, `fable`, `haiku` (or the same with a `claude-` prefix) select the CLI's current model of that family. Any other `claude-…` id is passed to the CLI as written, so `claude-sonnet-5-5` pins that model. |
| `max_tokens` | Required, positive safe integer. Sets the CLI's output-token ceiling. |
| `messages` | Required, non-empty. `user`/`assistant` only. Content is a string or `text`, `image`, `document`, `tool_use`, `tool_result` blocks; `thinking` blocks are accepted and dropped. |
| `system` | Optional string or text blocks. |
| `stream` | Optional boolean. |
| `tools` | Optional custom tools (`name`, `description`, `input_schema`). `tool_choice` `none` withholds them; `auto` is the only other behavior, so `any` and a named tool are treated as `auto`. |
| `thinking` | Optional. `disabled` (also the default when the field is absent, as on the API), `adaptive`, or `enabled` with `budget_tokens`; `display` may be `summarized` or `omitted`. |
| `output_config` | Optional, `{"effort": "low" \| "medium" \| "high" \| "xhigh" \| "max"}` only. Passed to the CLI as `--effort`. The bridge keeps no per-model table, so a level the CLI or model refuses comes back as `502`. |
| `temperature`, `top_p`, `top_k`, `stop_sequences`, `metadata` | Accepted and **ignored**: the CLI has no control for them. They are on the list because gateways send them. |

`cache_control` on a block is accepted and ignored; the CLI places its own cache breakpoints.
Any other field, including `output_format` (structured outputs), is **rejected with 400** naming
the field, not silently dropped.

**Attachments.** Use a `source` with `type: "base64"`, `media_type` and padded base64 `data`.
`image` accepts JPEG, PNG, GIF and WebP. `document` accepts PDF, DOCX, XLSX, PPTX, any text file
in UTF-8 or UTF-16 with a byte order mark (CSV, Markdown, JSON, source code and so on), or a
`{"type": "text", "media_type": "text/plain"}` source, with optional `title` and `context`. Files
are recognized by their content, whatever the `media_type`, except images, which go by it. Other
binary files, including audio, video and the older `.doc`, `.xls` and `.ppt`, are a `400`. The
bridge does not fetch URLs or accept file IDs, paths or citations. Attachments count toward the
32 MiB request cap by default (`BRIDGE_MAX_BODY`) and are also subject to Claude's model limits.

Office files reach the model as text only: Word paragraphs, tables, headers, footers and notes;
slides in show order with speaker notes; and every sheet, hidden ones included, as tab-separated
rows with dates as ISO text. Images, charts, comments and number formats other than dates are
lost, and a formula without a saved value is shown as the formula. One request may unpack at most
32 MiB from Office files, counted again for each time history repeats them.

**History.** The CLI takes one user turn, not a structured conversation. A request with a single
user message is passed through as is. Anything longer is replayed as one message holding a
transcript: a `<turn-XXXXXXXX role="…">` per message, earlier tool calls and results as tagged text, and attachments
in place. `XXXXXXXX` is a random marker chosen per request, so content cannot close its own tag and
pose as another turn. The model reads a record of the conversation, not protected role boundaries.

**Tools.** The client's tools are offered to the child through a small MCP endpoint the bridge
serves on its own port, at a random path that exists only while that turn runs. When the model
calls a tool, the reply ends there with `stop_reason: "tool_use"` and ordinary `tool_use` blocks
under the client's own tool names; the child is killed before it can act on the call. The client
runs the tool and sends the usual follow-up request with a `tool_result`, which starts a new child
and replays the history. The bridge never executes a tool.

**Reply.** The first complete message from the CLI is the whole reply, streamed as the usual
Messages SSE events or returned as one JSON message. Thinking blocks are relayed. The child is
killed right after, because a CLI left running starts further requests on its own: it tries to
run the tool, or asks again when a reply was cut at `max_tokens`.

Up to 16 children run at a time and 32 requests may wait by default; anything past that gets
`429 Bridge busy` with `Retry-After: 1`. An idle instance can admit a burst of 48.
A deeper queue does not increase throughput: long turns can make callers time out while waiting.
For sustained agent workloads, limit concurrent calls to 16 per instance.
Before SSE headers, failures use real HTTP statuses (`400` invalid input,
`401` wrong key, `404` unknown route, `413` body over the configured cap (32 MiB by default), `429` busy or cooled down, `502`
failed or incomplete CLI response, `504` child deadline passed). When the CLI itself reports a
failed request, such as an unknown model id, its error line is the `502` message. After headers the status stays `200` and
the failure arrives as an SSE `error` event instead of `message_stop`. A quota `rejected` notice
sets a process-local cooldown from its `resetsAt`, capped at one hour so a misread timestamp can't
park traffic indefinitely; an `allowed_warning` is logged and does not block traffic. A turn that
outlives the child deadline (`BRIDGE_TURN_TIMEOUT`, default 600 s) is cut there and reported as `504` (logged with `timeout: true`),
which is also what bounds the damage if a CLI descendant keeps the stdout pipe open after its parent exits.

## Installing as a service

The quickstart above runs the bridge in a terminal. To keep it running, install it with the
`claude-bridge` command that ships in this repository as `cli.ts`. Every install command takes
`--dry-run`, which prints each file it would write and each command it would run, and changes
nothing.

### Linux (systemd)

This is the path the bridge is run on in practice: a dedicated `claude-bridge` user with its own
Claude login, so the bridge never touches a personal account's files.

1. **Install Bun** ([bun.sh](https://bun.sh)) and get this repository onto the host.

2. **Put the Claude Code CLI where a service user can run it.** A CLI inside your home directory is
   out of reach of another user. If yours is the single-file native build, copy it out:

   ```sh
   sudo install -m 755 "$(readlink -f "$(command -v claude)")" /usr/local/bin/claude
   /usr/local/bin/claude --version
   ```

   That copy does not update itself; repeat the step to move to a newer CLI.

3. **Look at the plan, then install.** Run from the repository directory:

   ```sh
   sudo "$(command -v bun)" cli.ts service install --cli /usr/local/bin/claude --dry-run
   sudo "$(command -v bun)" cli.ts service install --cli /usr/local/bin/claude
   ```

   This creates the `claude-bridge` user (home `/var/lib/claude-bridge`), copies Bun, `bridge.ts`
   and `cli.ts` to `/opt/claude-bridge`, generates the bridge key, writes and starts
   `claude-bridge.service`, and links the command into `/usr/local/bin`. The bridge listens on
   `127.0.0.1:8787` unless you pass `--host` and `--port`.

4. **Sign the service user in**, once. The CLI prints a link to open in any browser and asks for
   the code it gives you:

   ```sh
   sudo -u claude-bridge env HOME=/var/lib/claude-bridge /usr/local/bin/claude auth login --claudeai
   ```

   Sign in as that user; don't copy a credential file from another account into its home.

5. **Check it.** All three lines should be good, and none of this spends quota:

   ```sh
   sudo claude-bridge status
   # service:  systemd — active (enabled)
   # endpoint: http://127.0.0.1:8787 — healthy (3 ms)
   # login:    logged in (claude.ai, max)
   ```

6. **Send one turn**, which does spend quota, using the generated key:

   ```sh
   curl --fail-with-body http://127.0.0.1:8787/v1/messages \
     -H "x-api-key: $(sudo claude-bridge key show)" -H 'content-type: application/json' \
     -d '{"model":"haiku","max_tokens":32,"messages":[{"role":"user","content":"Say hello"}]}'
   ```

7. **Connect a gateway**, if you use one: see [Behind LiteLLM](#behind-litellm).

**Upgrading** is step 3 again from an updated checkout. The key, address and port are kept, and
the service restarts, which cuts off turns in flight. **Host-specific settings** such as memory
limits or start ordering belong in a drop-in, which an upgrade leaves alone:

```ini
# /etc/systemd/system/claude-bridge.service.d/site.conf
[Unit]
After=docker.service      # when the bridge binds a Docker network address
[Service]
MemoryMax=768M
CPUQuota=75%
```

The unit runs with `ProtectSystem=strict`, a private `/tmp` and no access to home directories; only
`/var/lib/claude-bridge` is writable. **To remove it:** `systemctl disable --now claude-bridge`,
then delete `/etc/systemd/system/claude-bridge.service`, `/opt/claude-bridge`,
`/usr/local/bin/claude-bridge` and, with `userdel -r claude-bridge`, the user and its login.

### macOS (launchd)

On macOS the login is in your keychain, so the bridge runs as you, as an agent that is active while
you are logged in. Sign in with `claude auth login` first, then, without `sudo`:

```sh
bun cli.ts service install --dry-run
bun cli.ts service install
```

Files go to `~/.local/share/claude-bridge`, including `bridge.log`, which nothing rotates. This
path has not been run on a real Mac yet; see [LIMITS.md](LIMITS.md).

### Docker

Docker is a runtime of `serve`, not a separate install: the instance is the same directory in
`~/.config/claude-bridge/<id>/`, and `--runtime docker` only changes what runs `bridge.ts`.

```sh
claude-bridge serve --instance alice --runtime docker --dry-run
claude-bridge auth --instance alice --runtime docker      # sign in, inside a throwaway container
claude-bridge serve --instance alice --runtime docker --detach
claude-bridge status
```

This writes a `Dockerfile` and `compose.yaml` into the instance directory, builds the image and
starts the container `claude-bridge-alice`, published on `127.0.0.1` at the instance's port. The
container runs as your user and mounts the instance's `login/` directory, so the login is the same
one a local run of that instance uses, and it never enters the build context or an image layer.
Without `--detach` the container runs in the foreground and Ctrl-C stops it. A gateway in another
container reaches the bridge through an address on a shared Docker network, not through loopback.

The image itself is covered by `fixtures/docker-e2e/run.ts`, and `auth` and `serve --runtime docker`
through Compose by `fixtures/docker-e2e/compose.ts`, with a stub in place of the CLI. Signing in to
a real account inside the container has not been tested; see [LIMITS.md](LIMITS.md).

An install made by the earlier `docker install` command (its own directory, login in a named
volume) keeps working: pass `--dir <its directory>` and the `--instance` it was installed with to
`status`, `logs`, `key` and `auth`. Two such installs were run side by side on Linux and reached
liveness with distinct keys and login volumes; signing in with two separate Claude accounts was
not tested.

### Pi as a direct client

Add providers like these to an isolated Pi `models.json` (the Anthropic API base URL has **no**
`/v1` suffix). Give each instance its own bridge-key environment variable; don't put login
credentials in Pi's provider config.

```json
{
  "providers": {
    "bridge-a": {
      "baseUrl": "http://127.0.0.1:8787",
      "api": "anthropic-messages",
      "apiKey": "$BRIDGE_KEY_A",
      "models": [{"id": "claude-haiku-5-5", "input": ["text", "image"], "contextWindow": 1000000, "maxTokens": 128000}]
    },
    "bridge-b": {
      "baseUrl": "http://127.0.0.1:8788",
      "api": "anthropic-messages",
      "apiKey": "$BRIDGE_KEY_B",
      "models": [{"id": "claude-haiku-5-5", "input": ["text", "image"], "contextWindow": 1000000, "maxTokens": 128000}]
    }
  }
}
```

```sh
export BRIDGE_KEY_A=$(bun cli.ts key show --instance a)
export BRIDGE_KEY_B=$(bun cli.ts key show --instance b)
PI_CODING_AGENT_DIR=/path/to/isolated/pi pi --list-models bridge
PI_CODING_AGENT_DIR=/path/to/isolated/pi pi --model bridge-a/claude-haiku-5-5 @photo.png 'Describe the image.'
```

The bridge's native PDF blocks can be sent over `POST /v1/messages`; Pi's `input` list advertises
text and images, not PDF attachments.

### Several accounts on one host

Run one instance per Claude account, each on its own port with its own key and its own login, and
let a gateway route between them. The id is yours to choose (`alice`, `bob`, `carol`, …). Starting
or stopping one instance never affects another.

```sh
claude-bridge auth --instance alice         # sign in with the account for alice, once
claude-bridge auth --instance bob --runtime docker   # and with the account for bob, in its container
claude-bridge serve --instance alice --port 8787 --cli /usr/local/bin/claude
claude-bridge serve --instance bob --runtime docker --detach
claude-bridge status                     # every instance: runtime, health and login
claude-bridge key show --instance bob
```

`--instance` does the separation; `--runtime local|docker` (default `local`) only decides whether
the instance runs as a process in your terminal or in a container. Everything lives in
`~/.config/claude-bridge/` (`$XDG_CONFIG_HOME` if set):

```
config.json            {"defaults": {"host": …, "cli": …},
                        "instances": {"alice": {"port": 8787}, "bob": {"port": 8788, "runtime": "docker"}}}
<instance>/bridge.env  that instance's key, mode 0600; never in config.json
<instance>/login/      its own Claude login (CLAUDE_CONFIG_DIR; mounted into the container)
<instance>/work/       the empty directory its CLI runs in
<instance>/Dockerfile, compose.yaml, bridge.ts   docker runtime only
```

Flags given to `serve` are saved in `config.json` once the bridge is up, so the next start needs
only `--instance`, and a start that fails saves nothing. A running instance refuses a second
`serve` and any change to its settings; stop it first. A name is one bridge on the host: `serve`,
`auth` and `service install` refuse a name that a bridge of another kind already has (the unnamed
service counts as `default`), so a command can never act on the wrong account.
Without `--instance` the instance is called `default`, and it too has its own login rather than
yours in `~/.claude`. A new instance takes the first port from 8787 that no other instance claims;
a `--port` another instance claims is refused, even while that instance is stopped. Each bridge
keeps its own queue and quota cooldown, so one account hitting its limit does not block the others.

To spread traffic, register each bridge under the same model name; LiteLLM balances across them,
and moves off a bridge that is down or answers `429`:

```sh
claude-bridge ai-gateway litellm --apply --instance alice
claude-bridge ai-gateway litellm --apply --instance bob
```

`--apply` skips a model only when the same name already points at the same bridge, so the second
command adds a second deployment beside the first.

Every instance belongs to you, so each can read the others' login files. For separation between
accounts by OS user, use `sudo claude-bridge service install --instance bob --port 8788` on Linux,
which gives the instance its own `claude-bridge-bob` user, home and unit under `/opt` and
`/var/lib` instead of `~/.config`, and `sudo claude-bridge auth --instance bob` to sign it in.
Local instances and services run the `bridge.ts` beside the command; a docker instance builds from
its own copy. Either way new code reaches an instance only when it is started again.

**macOS:** several instances are untested there. The CLI keeps its login in the macOS keychain,
and it is not known whether `CLAUDE_CONFIG_DIR` keeps two accounts apart in it, so
`service install --instance` is refused on macOS. The bridge is mainly meant for Linux servers.

### Tested deployment

Run on 2026-11-26 on a fresh, unprivileged Ubuntu 26.04 LXC container (2 cores, 4 GiB), with
Bun 1.4.5 and Claude Code 2.1.330, as a non-root user:

1. `install.sh` installed the command from a local copy of the release files
   (`CLAUDE_BRIDGE_URL=file://…`), dry run first. The download from a GitHub release was not part
   of this run.
2. `claude-bridge serve --instance alice --dry-run` and `--instance bob --dry-run` printed their plans
   and wrote nothing; `serve --instance alice` refused to start without a login and named the
   `auth` command.
3. `claude-bridge auth --instance alice` signed the instance in to a Max subscription, and `status`
   reported it as logged in.
4. `claude-bridge serve --instance alice --host <LAN address>` served on port 8787. Bound to loopback,
   as it is by default, it was unreachable from another machine, as intended.
5. From another machine, `tests/deployment.sh <LAN address> 8787` passed every check: the six
   keyless ones (health, routing, missing and wrong key), the four input rejections with the key,
   and with `ALLOW_TURNS=1` three real Haiku turns: a plain reply, a streamed reply that reached
   `message_stop`, and a tool call that ended with `stop_reason: "tool_use"`.

Not covered by this run: a second instance signed in to a second account (`bob` was created but
never signed in), the docker runtime, a gateway in front of the instance, and macOS.

## The `claude-bridge` command

`cli.ts` installs the bridge, reports on it and prepares a gateway for it. The bridge itself stays
the single file `bridge.ts` and does not need the command to run. Until it is installed, call it as
`bun cli.ts …`; a service install puts `claude-bridge` in `/usr/local/bin`.

| Command | What it does |
|---|---|
| `claude-bridge serve [--instance <id>] [--runtime local\|docker]` | Runs an instance with its settings from `~/.config/claude-bridge`: a process in this terminal, or a container (`--detach` for the background). See [Several accounts on one host](#several-accounts-on-one-host). |
| `claude-bridge auth [login\|logout\|status]` | Signs an instance in to its own Claude account, wherever it keeps its login: its `login/` directory for a `serve` instance of either runtime, its user for systemd (as root). Shows no email address. |
| `claude-bridge status` | Service state, a `/health` probe of the endpoint, and whether the service user is logged in. Exits non-zero when the endpoint is not answering. Spends no quota. |
| `claude-bridge usage [--live] [-n 10000] [--format json]` | Requests and tokens per model, read back from the instance's log. `--live` adds each rotation account's current quota (5-hour session and weekly windows with reset times), asked of Anthropic's undocumented `/api/oauth/usage` endpoint the way Claude Code's `/usage` does. It reads each account's stored access token and never refreshes it, so an expired token shows as such until the bridge's next turn. Needs read access to the logins (root for a systemd service). Spends no model quota. |
| `claude-bridge openapi --json` | Prints the bridge's HTTP API as an OpenAPI 3.1 document (see [API.md](API.md)). Needs no install and no login. |
| `claude-bridge logs [-f] [-n 50]` | The service's log, optionally following. |
| `claude-bridge service install` | Linux: a systemd service under a dedicated `claude-bridge` user, run as root. macOS: a launchd agent that runs as you, because the login is in your keychain. |
| `claude-bridge key show` / `key rotate` | Prints the bridge key, or replaces it and restarts the bridge. |
| `claude-bridge ai-gateway litellm` | Asks for the bridge address, models, alias prefix and access group, then prints the LiteLLM configuration. With `--apply` it adds the missing models through LiteLLM's `/model/new` instead. Each answer can be given as a flag instead (`--api-base`, `--models`, `--prefix`, `--access-group`, `--litellm-url`). LiteLLM is the one gateway supported so far. |

Every command takes `--instance <id>` to act on one of several bridges on the host, and `--dry-run`, which prints each file it would write and each command it would
run and changes nothing. Read that output before installing on a host that already runs a bridge:
an install replaces the service definition and the installed `bridge.ts`, and keeps an existing key.

An install generates the key and stores it in `bridge.env` (mode `0600`) next to a `bridge.conf`
holding the address, port and CLI path: `/opt/claude-bridge` for the systemd service,
`~/.local/share/claude-bridge` for launchd (`--dir` changes it). A `serve` instance keeps its key
in `~/.config/claude-bridge/<id>/bridge.env` and the rest in `config.json`. Set the address with
`--host` and `--port`; for the docker runtime these are the published address, loopback by default.

Nothing signs you in for you: `claude-bridge auth --instance <id>` does, and `serve` refuses to
start an instance that has no login. A Docker image is built from `bridge.ts` alone, so neither
the key nor a login can end up in an image layer. `--apply` reads the LiteLLM master key from `LITELLM_MASTER_KEY` or a
prompt, never from a flag, skips models that already exist, and asks before adding anything.

## Behind LiteLLM

`claude-bridge ai-gateway litellm` produces the configuration described here.

Register the bridge as an Anthropic deployment. The base URL has no `/v1/messages`; the adapter
appends it. LiteLLM's upstream `api_key` is the **bridge shared secret**, not an Anthropic API key.
Loopback works only if LiteLLM shares the bridge's network namespace. For a containerized gateway,
use an address reachable from the gateway container on a private network; keep the bridge off the
public interface and restrict who can reach it.

```yaml
model_list:
  - model_name: claude-bridge/sonnet5.5
    litellm_params:
      model: anthropic/claude-sonnet-5-5
      api_base: http://127.0.0.1:8787
      api_key: os.environ/BRIDGE_SECRET
    model_info:
      mode: chat
      supports_vision: true
      max_input_tokens: 1000000
      max_output_tokens: 128000
      max_tokens: 128000
```

Use a model id LiteLLM knows (`anthropic/claude-sonnet-5-5`), not a bare alias
(`anthropic/claude-sonnet`): LiteLLM decides from the id which parameters a model supports, and
for an id it does not know it refuses `reasoning_effort` itself, before the bridge is asked.
`--apply` only adds missing deployments. To advertise vision on an existing deployment, set
`model_info.supports_vision: true` in its YAML config or update its metadata through the LiteLLM
admin UI if it is database-backed. Rerunning `--apply` will not modify it.

| Example client alias | LiteLLM upstream model | Live chat smoke test |
| --- | --- | --- |
| `claude-bridge/haiku5.5` | `anthropic/claude-haiku-5-5` | Passed |
| `claude-bridge/opus5.5` | `anthropic/claude-opus-5-5` | Passed |
| `claude-bridge/sonnet5.5` | `anthropic/claude-sonnet-5-5` | Passed |
| `claude-bridge/fable5.2` | `anthropic/claude-fable-5-2` | Registration only; no inference call |

[Anthropic lists](https://platform.claude.com/docs/en/models/overview) a **1,000,000-token context
window** (input and output combined), **128,000 maximum output tokens**, and **image input** for all
four models. These are model specs, not a bridge capacity guarantee; the full window was not load-tested.
LiteLLM 1.109.1 reported stale limits for Fable 5.2 (200K input / 64K output) before overriding
the deployment metadata as shown above. Short live chat calls passed through LiteLLM on Linux
with Bun 1.4.5 and Claude Code 2.1.330 using a Max subscription login.

To trial the bridge without touching existing providers, use a separate, loopback-only LiteLLM
instance with the same version and no shared database. On an existing proxy with database-backed
model management enabled, add new aliases via `/model/new` rather than replacing the config or
restarting the proxy. Scope the aliases to explicitly authorized client keys; check for wildcard
or all-model keys before adding a quota-spending route. Verify `/v1/models` with both an admin
key and an intended client key. An admin listing alone does not prove client access. For a live
check, send one short Haiku request through `/v1/chat/completions`; check the reply, not just the
status. Avoid automatic retries during the trial: a retry can spend subscription quota again.

Checked on 2026-11-23 with LiteLLM 1.109.1 and CLI 2.1.311 through `/v1/chat/completions`, on
`claude-haiku-5-5` and `claude-sonnet-5-5`: plain and streaming replies, a system prompt with a
multi-turn history, image input, single and parallel tool calls, tool results, `reasoning_effort`
with reasoning text, a reply cut at `max_tokens`, and five-step agent loops with fourteen tools
and a 60 KB system prompt.

## Monitoring

Probe `GET /health` from the network where the gateway runs. It should return `200` with `ok`
without a key or quota spend. This is liveness only: it does not check login, model access,
or remaining quota. For a systemd service named `claude-bridge`, use:

```sh
systemctl is-active claude-bridge
journalctl -u claude-bridge -n 50 -f -o cat
```

The bridge writes JSON turn logs with `model`, `status`, `aborted`, `timeout` (only when set), `ms`, and, when available,
`first_text_ms` and `error`. Watch for `429` (queue full or quota cooldown), `502` (CLI or upstream
failure), and `quota_notice` warnings. Count a turn with an `error` as a failure even if its HTTP
status is `200`: a stream can fail after headers are sent. Clients should check for the SSE
`error` event or a missing `message_stop` before treating a stream as complete.

For Prometheus and Grafana, run the sidecar beside the bridges:

```sh
claude-bridge serve-metrics [--instance <id>] [--host 127.0.0.1] [--port 9464]
```

It follows each bridge's log (the journal, `docker logs` or `bridge.log`, read the same way
`usage` reads it) and serves `GET /metrics` in Prometheus text format. The bridge itself is
unchanged. Series, all labelled with `instance`:

| Metric | Labels | |
|---|---|---|
| `claude_bridge_up` | | 1 when `/health` answers at scrape time |
| `claude_bridge_requests_total` | `model`, `status` | turns answered |
| `claude_bridge_failed_requests_total` | `model` | status ≥ 400, or an `error` after a 200 stream started |
| `claude_bridge_tokens_total` | `model`, `type` (`in`, `out`, `cache_read`, `cache_write`) | tokens the CLI reported |
| `claude_bridge_request_duration_seconds` | `model` | histogram of whole turns |
| `claude_bridge_first_text_seconds` | `model` | histogram of time to first text |
| `claude_bridge_quota_utilization_percent` | `account` | last observed session quota |
| `claude_bridge_quota_notices_total` | `status` | quota warnings |

Counters start at zero when the sidecar starts, and only new log lines are counted, so use
`rate()`/`increase()`. Reading the journal needs root (or the `systemd-journal` group). An
instance run with `claude-bridge serve` keeps no log, so only `claude_bridge_up` is reported for it.
The endpoint has no authentication: keep it on loopback or a trusted network.

Start with a liveness probe and journal-based error and latency monitoring. If you need a signal
that the subscription still works, add a low-frequency, opt-in Haiku probe through the gateway
with a scoped key. That check spends quota; keep it separate from liveness and leave Fable out.

## Benchmark

These runs predate tools and the stream-json input. The bridge now answers on the first
`message_stop`, slightly earlier than the `result` row measured below.

Two informal runs on 2026-11-22: macOS, Bun 1.4.0, Claude Code CLI 2.1.311, a subscription login,
short real turns in sequence. The request was fixed (`Reply with exactly: OK`, `max_tokens` 32,
`haiku`, 4 output tokens). Two or three samples per row, so read these as indications, not as
guarantees; network and API latency dominate, moved between the two runs, and will differ for you.

**Run 1** was taken while the bridge still waited for the CLI process to exit:

| Scenario | To first text | To end of response |
|---|---|---|
| CLI called directly, same flags | ~1.16 s | ~1.88 s |
| Through the bridge, streaming | ~1.19 s | ~1.90 s |
| CLI started 3 s ahead (`--input-format stream-json`), then sent the prompt | ~0.91 s | ~1.63 s |
| Through the bridge with `BRIDGE_EMPTY_SYSTEM=1` | 1.8–3.7 s | 2.5–4.4 s |

It showed that the CLI emits its `result` row and then takes about 0.7 s more to exit. The bridge
now ends the response on the `result` row and kills the child.

**Run 2** was taken after that change, alternating direct and bridged calls (the API was slower
than in run 1):

| Scenario | Time |
|---|---|
| CLI called directly: `result` row | 1.92–2.20 s |
| CLI called directly: process exit | 2.61–2.90 s |
| Through the bridge, non-streaming: full response | 1.56–2.01 s |
| Through the bridge, streaming: first text to end of response | 15–30 ms |

What the numbers say:

- **The bridge adds about 30 ms**, which is inside the noise. The cost of a turn is the CLI and the
  API, not the HTTP layer.
- **Answering on `result` removes about 0.7 s from every turn** and frees the slot that much
  sooner. A bridged response now completes before the directly called CLI has exited.
- **CLI startup is about 0.22 s** (spawn to its `init` row). Starting the process ahead of time
  saved roughly 0.25 s to first text. The bridge does not do this; each turn starts a new process.
- **An empty system prompt was slower, not faster,** in three samples, although it cut cached
  input tokens from 2684 to 603. The cause is unknown, so the latency effect of
  `BRIDGE_EMPTY_SYSTEM` should be treated as unmeasured.

What else the runs confirmed about the real CLI, and what is still open, is in
[LIMITS.md](LIMITS.md). The measurements came from an ad hoc script that is not part of this
repository.

## Development

```sh
bun install    # dev types only; the bridge itself has no dependencies
bun test
bun run check  # tsc --noEmit
BRIDGE_SECRET=$(openssl rand -hex 16) ./smoke.sh
bun fixtures/docker-e2e/run.ts  # Docker access required; set DOCKER_SUDO=1 if needed
bun fixtures/docker-e2e/compose.ts  # auth and serve --runtime docker through Compose, same requirement
```

To check a bridge that is already deployed, `tests/deployment.sh [host] [port]` runs curl checks
against it (default `127.0.0.1 8787`) and starts nothing itself. With `BRIDGE_SECRET` set it adds
the input-rejection checks, and with `ALLOW_TURNS=1` three real Haiku turns, which spend quota:

```sh
tests/deployment.sh 10.0.0.5 8788
BRIDGE_SECRET=$(claude-bridge key show --instance bob) ALLOW_TURNS=1 tests/deployment.sh 127.0.0.1 8788
```

`smoke.sh` is the same checks from the outside, driven by `curl` against a real server on a real
port: routing, auth, every rejection path, both response modes, SSE event order, a tool call, the
capacity limit, and the quota warning-versus-denial distinction. It spends nothing, because by default it drives
`fixtures/fake-cli.ts` instead of a CLI with a login.

`bridge.test.ts` drives the real HTTP server on loopback against `fixtures/fake-cli.ts`, so the
whole suite runs offline in about two seconds — no credentials, no subscription calls. The fixture
stands in for the CLI's stream-json output, including tool calls, quota notices, malformed output,
hangs and failures, and it talks to the bridge's MCP endpoint the way the CLI does. New behavior needs a test here; see [CONTRIBUTING.md](CONTRIBUTING.md).

`cli.test.ts` covers the command the same way: generated files, dry runs of each install, `status`
against a live bridge, and `--apply` against a stand-in LiteLLM.

The Docker E2E builds the deployment image and verifies that two instances with independent keys
forward actual PNG and PDF bytes through the pinned Claude CLI to an Anthropic API stub, covering
JSON and streaming replies. CI runs it without a Claude login. The stub's replies are canned;
this checks transport, not whether a live model can interpret the attachments.

What the suite cannot prove is stated in [LIMITS.md](LIMITS.md) and is not hidden by a green run.

## Security

Report vulnerabilities privately — see [SECURITY.md](SECURITY.md). Threat model and the sharp
edges that are design choices rather than bugs are in [LIMITS.md](LIMITS.md).

## Credits

claude-bridge stands on other people's work:

- **[Anthropic](https://www.anthropic.com)** for [Claude Code](https://docs.anthropic.com/en/docs/claude-code),
  which does the real work on every turn; for the [Messages API](https://docs.anthropic.com/en/api/messages),
  whose wire format the bridge speaks; and for the [Model Context Protocol](https://modelcontextprotocol.io),
  which carries the client's tools to the CLI.
- **[Bun](https://bun.sh)** for the runtime, HTTP server, process spawning and test runner that let
  the bridge be a single file with no runtime dependencies.
- **[LiteLLM](https://github.com/BerriAI/litellm)** by BerriAI for showing how one
  OpenAI/Anthropic-compatible gateway can sit in front of many providers. It inspired the bridge's
  shape and is the gateway `claude-bridge ai-gateway` configures.

claude-bridge is an independent project and is not affiliated with, endorsed by or sponsored by
Anthropic, Bun or BerriAI. "Claude" and "Claude Code" are trademarks of Anthropic.

## License

MIT — see [LICENSE](LICENSE).
