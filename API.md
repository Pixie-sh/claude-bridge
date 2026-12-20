# HTTP API

The bridge serves a small Anthropic Messages look-alike. This page is the overall schema; the
field-by-field behavior is in the README's [Wire contract](README.md#wire-contract). A
machine-readable OpenAPI 3.1 document is printed by `claude-bridge openapi --json`.

## Routes

| Method & path | Auth | Purpose |
|---|---|---|
| `GET /health` | none | Liveness only. Returns `ok`. Not a login or quota check. |
| `GET /v1/models` | `x-api-key` | Model discovery. Spends no quota. |
| `POST /v1/messages` | `x-api-key` | Inference in the Anthropic Messages format. |
| `POST /mcp/<uuid>` | the unguessable path | Internal. Lists the client's tools to one running CLI child; exists only while that turn runs. |
| anything else | — | `404 not_found_error` |

Auth is `x-api-key: <BRIDGE_SECRET>` only, compared in constant time. `Authorization: Bearer` is
not read. Routes match the URL path, so a query string does not change routing.

## `GET /v1/models`

```json
{"data":[{"type":"model","id":"claude-opus-5-5","display_name":"opus5.5","created_at":"1970-01-01T00:00:00Z"}],
 "first_id":"claude-haiku-5-5","last_id":"claude-fable-5-2","has_more":false}
```

The catalog is fixed (`MODELS` in `bridge.ts`): one page, all models. It does not check which
models the account is entitled to use.

## `POST /v1/messages` — request

| Field | Accepted |
|---|---|
| `model` | Required. `opus`, `sonnet`, `haiku`, `fable` or the same with a `claude-` prefix (the CLI's current model of that family), or any `claude-[a-z0-9.-]+`, passed through as written. |
| `messages` | Required, non-empty. Roles `user` / `assistant`. Content is a string or `text`, `image`, `document`, `tool_use`, `tool_result` blocks; `thinking` / `redacted_thinking` are accepted and dropped. One user message goes through as is; a longer history is replayed as a tagged transcript. |
| `max_tokens` | Required, positive safe integer. |
| `system` | Optional string or text blocks. |
| `stream` | Optional boolean. |
| `thinking` | Optional `{type: enabled \| disabled \| adaptive, budget_tokens?, display?: summarized \| omitted}`. Default `disabled`. |
| `output_config` | Optional, `{effort: low \| medium \| high \| xhigh \| max}` only. |
| `tools` | Optional custom tools: `name` (`[A-Za-z0-9_-]{1,64}`), `description`, `input_schema`. |
| `tool_choice` | `{type: "none"}` withholds the tools; anything else behaves as `auto`. |
| `temperature`, `top_p`, `top_k`, `stop_sequences`, `metadata` | Accepted and ignored. |
| any other field | `400 Unsupported request field` |

Attachments are inline base64 only (`image`: JPEG, PNG, GIF, WebP; `document`: PDF, Office, text,
or a `text/plain` text source). No URLs, file IDs or citations.

Limits: 32 MiB body by default (`BRIDGE_MAX_BODY`, in MiB; and 32 MiB unpacked from Office files),
16 turns running, a queue of up to 32 (`BRIDGE_MAX_QUEUE`, 0–32), 600 s per turn (`BRIDGE_TURN_TIMEOUT`).

## `POST /v1/messages` — response

- **Non-streaming:** one Anthropic `message` object, with `usage`.
- **Streaming (SSE):** `message_start`, `content_block_start` / `_delta` / `_stop`, `message_delta`,
  `ping`, `message_stop`.
- **Blocks:** `text`, `thinking`, `redacted_thinking`, `tool_use` (client tool names, without the
  `mcp__bridge__` prefix).
- **One message per turn:** a tool call ends the reply with `stop_reason: "tool_use"`; the client
  runs the tool and sends a follow-up request.
- **Rotation is invisible:** no header says which account answered, its quota or its reset.

## Errors

Body: `{"type":"error","error":{"type":…,"message":…}}`. After SSE headers have gone out, the
status stays `200` and the error arrives as an SSE `error` event.

| Status | Type | When |
|---|---|---|
| 400 | `invalid_request_error` | Validation failed |
| 401 | `authentication_error` | Wrong or missing `x-api-key` |
| 404 | `not_found_error` | Unknown route or method |
| 413 | `request_too_large` | Body over the cap |
| 429 | `rate_limit_error` | `Bridge busy` (`retry-after: 1`), or every account cooled down (`retry-after` = earliest reset) |
| 502 | `api_error` | CLI failure, failed login, malformed or incomplete output |
| 503 | `api_error` | No usable login left |
| 504 | `api_error` | Turn deadline passed |

A rate limit or failed login on one account moves the turn to the next account, as long as the
client has seen nothing of it yet.

## Side channel: the request log

Not part of the API. Each request writes one JSON line to stdout:
`{model, status, aborted, ms, first_text_ms?, in_tokens?, out_tokens?, cache_read?, cache_write?, utilization?, account?, error?, timeout?}`.
Warnings (`login_expiring`, `quota_notice`) go to the same stream. `claude-bridge usage` reads
this log; it never calls the API.

## Design boundaries

- The inference API stays two authenticated routes and keeps no history.
- Per-account usage reporting belongs in the CLI (`claude-bridge usage`), read from the log.
- If live pool state is ever needed, it goes on a separate, non-`/v1` admin route behind its own
  secret, not on the inference key.
- Forwarding rate-limit headers on `/v1/messages` is the only change that would touch this API.
