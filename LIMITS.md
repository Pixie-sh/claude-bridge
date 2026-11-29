# What this bridge is not

Read this before putting traffic behind it. Each item is either verified, or explicitly labelled
as not verified.

## Must be settled by you

- **Terms of service.** This routes a Claude *subscription* login through the official CLI so other
  components can use it. Whether that is permitted for your account and your use is a question for
  your plan's terms and Anthropic. Using the official CLI does not by itself settle it. Nothing in
  this repository is a legal opinion, and neither is silence from anyone here.
- **Blast radius.** One subscription, one shared credential. Everyone behind this bridge spends the
  same quota pool and appears identical to the account.

## Design choices, not bugs

- **History is a transcript, not a conversation.** The CLI takes one user turn. A request with
  more than one message is replayed as a single user message with a `<turn-XXXXXXXX role="…">` per message
  (a random marker per request), and earlier tool calls and results as tagged text. Anything relying on system/assistant
  separation for safety will not get it here: the marker stops content from forging a turn tag, but
  the model still reads one user turn, and thinking blocks from earlier turns are dropped rather
  than replayed.
- **The CLI adds context of its own.** After a supplied system prompt it appends an environment
  section (the bridge's working directory, platform, shell, date), and it attaches the email
  address of the subscription login to the conversation. Neither can be switched off. A caller can
  ask the model for both, and an agent whose own system prompt does not state its working directory
  may take the bridge's. Without a supplied system prompt the model gets the CLI's full default one.
- **Tools are offered, never run.** The reply ends at the model's tool call and the client runs
  it. `tool_choice` cannot force a call. Only custom tools are accepted; server tools are a `400`.
- **Sampling fields are ignored.** `temperature`, `top_p`, `top_k`, `stop_sequences` and
  `metadata` are accepted because gateways send them, and change nothing. `cache_control` is
  ignored too; the CLI caches on its own terms.
- **No structured outputs.** `output_format` and any other unknown field is a `400`.
- **Inline attachments only: images, PDFs, DOCX, XLSX, PPTX and text.** Audio, video and other
  binary files are a `400`. The bridge does not resolve URLs, file IDs or paths, and does not relay
  citations. The Docker test verifies PNG and PDF bytes through the real CLI against a local API
  stub, not live model interpretation.
- **Office files are read as text by a small parser, not by Office.** Images, charts and comments
  are dropped, numbers are shown as stored (`0.25`, not `25%`), and unusual files may be refused
  or read incompletely. Unpacking happens on the bridge's one thread, so a very large file delays
  other requests while it is read.
- **Thinking is best effort.** With no `thinking` field the bridge asks the CLI to disable it, as
  the API would. Sonnet 5.5 still spent a few dozen thinking tokens in that mode. Thinking spends
  the `max_tokens` budget first, so a small `max_tokens` can come back with an empty thinking block
  and `stop_reason: "max_tokens"`.
- **One shared secret.** There is no per-caller identity, budget, rate limit or audit trail. The
  bridge counts overlapping requests, not usage; it does not know who called. A gateway in front of
  it is what provides per-key policy.
- **Loopback by default.** If you set `BRIDGE_HOST` to something routable, you are exposing a
  quota-spending endpoint protected by one shared key. Put authentication in front of it.
- **A supplied `system` prompt is written to a temporary file** (mode 0600, removed when the turn
  ends) that the child reads. It is not in the argument list.
- **The tool endpoint is guarded by its path alone.** `/mcp/<random UUID>` needs no key, exists
  only while its turn runs, and discloses that turn's tool definitions to anyone who has the path.
  The path appears in the child's argument list, so it is visible to local process inspection.
- **Quota cooldown is deliberately narrow.** Only a `rejected` notice blocks traffic; an
  `allowed_warning` is logged. A warning still has usable quota, and cooling down on it would idle
  a working subscription for the rest of the window.

## Checked against a real login

Runs on 2026-11-22 and 2026-11-23 (macOS, Claude Code CLI 2.1.311, `haiku` and `sonnet` 5.5, the
second day through LiteLLM 1.109.1). Observations on one machine, not guarantees; a CLI update can
change any of them, and several rest on flags the CLI does not list in its help:

- `resetsAt` is Unix seconds, and the quota notice arrives right after `message_stop`. Only the
  `allowed` status was seen.
- Left running after `message_stop`, the CLI starts more requests by itself: after a tool call it
  denies the call and asks the model again, and after a reply cut at `max_tokens` it asked again
  three more times before reporting an error. This is why the bridge answers on the first
  `message_stop` and kills the child.
- `--safe-mode` drops MCP servers given with `--mcp-config`. `--setting-sources ''` with
  auto-memory off produced the same prompt size as safe mode and ran no user hooks or plugins.
- In print mode the CLI waited for the MCP endpoint to connect (13 ms) before its first request.
- The model sometimes names a tool without the `mcp__bridge__` prefix after reading a transcript.
  The bridge accepts either spelling when the name is one the client offered.
- `--thinking`, `--max-thinking-tokens` and `--thinking-display` are accepted. `summarized` returns
  reasoning text; without it thinking blocks come back empty with a signature.
- `CLAUDE_CODE_MAX_OUTPUT_TOKENS` caps output: 20 produced `stop_reason: "max_tokens"`. 128000,
  what LiteLLM sends by default, was accepted for `haiku` and `sonnet`.
- A prompt cache hit was reported on the second and later requests of a growing conversation.
- No CLI process was left behind after the kill, including after a client disconnected mid-stream.
- On macOS the child needs `USER` in its environment, or the CLI reports that it is not logged in.

## Not verified — treat as open questions

- The `rejected` and `allowed_warning` status names. No quota denial or warning has been observed,
  so the cooldown path is tested only against the fixture. The one-hour cap is what limits the
  damage if the names or the timestamp differ on that path.
- Whether a quota denial is still reported when the bridge kills the child 100 ms after the reply.
- `opus` beyond a short chat turn through LiteLLM, `fable`, which has had no inference call, and
  which effort levels each model accepts (there is no per-model check, so a refused level surfaces
  as a `502` a gateway may retry).
- The CLI falling back from streaming to a non-streamed reply. The bridge reads stream events only,
  so such a turn would end as a `502`.
- Very large tool sets or tool descriptions, and tool schemas with a top-level `anyOf`/`oneOf`,
  which other bridges report the CLI truncates or drops.
- Whether a real `claude` process tree can leave descendants alive after the kill in general. The
  child runs in its own process group and the `SIGKILL` goes to the whole group. On Linux with CLI
  2.1.330, no CLI process was left after two short turns; that is two turns, not a guarantee. A
  descendant that moves itself to another group or session is out of the kill's reach.
- How a gateway retries a `502` or `429`. Retries can multiply subscription spend.
- Why an empty system prompt was slower in the benchmark.

## Known rough edges

- Cooldown state is in-memory and process-local. A restart clears it; replicas don't share it. It is
  also capped at one hour however far ahead `resetsAt` points, so a real multi-hour window presents
  itself again after an hour rather than being trusted for its full length.
- A long turn holds its slot for up to 600 s (the child deadline), and the queue is FIFO-ish at
  that scale. There is no priority, streaming resume, or partial-output replay.
- Logs carry model, HTTP status, an abort flag and timings per request, a fixed internal reason
  (a parser state or exit code) on a failed turn, plus a `{"quota_notice":…}` line
  whenever the CLI reports a quota status that is neither `allowed` nor `rejected`. That line carries
  the status string from the CLI and nothing else. No prompts, response bodies, keys or environment
  values are logged. A logged `200` after SSE headers started is not proof the stream completed — an
  SSE `error` also arrives over a `200`.
- Bun only, with no binaries or packages: a release is `bridge.ts`, `cli.ts` and `SHA256SUMS`.
  `serve --runtime docker` generates the Dockerfile and
  Compose file in the instance directory; the login is the instance's `login/` directory, mounted
  into the container, and must never come from a build context or an image layer.
- The systemd install was run once, on 2026-11-24, as an upgrade of a host that already had the
  service user and its login; creating the user from nothing has only been seen as a dry run. The
  launchd install has not been run. Two fresh installs by the earlier `docker install` command reached liveness on Linux with
  distinct keys and login volumes, and the image runs two isolated instances in
  `fixtures/docker-e2e`. `serve --runtime docker`, which replaced that command, and `auth`
  through a container run through Docker Compose in `fixtures/docker-e2e/compose.ts`, with a stub
  in place of the CLI. Real account login in a container was not tested.
  `ai-gateway litellm --apply` was run once against a live LiteLLM (`main-stable`, 2026-11-24): one
  model added, found again on a rerun, and answered a Haiku turn.
- The Dockerfile pins Claude Code 2.1.330 by default; changing the pin can change CLI behavior.
- The launchd agent's log file is never rotated.
- Several instances on one host have run only on Linux, with one Claude account behind both.
  On macOS the login is in the keychain, and whether `CLAUDE_CONFIG_DIR` keeps two accounts apart
  there is unknown; `service install --instance` is refused on macOS. `serve` instances of either runtime all belong to
  the same user, so each can read the others' logins; a systemd `--instance` gets its own user.
