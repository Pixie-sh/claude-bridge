#!/usr/bin/env bash
# Curl battery for the bridge. Needs only bash, curl and bun.
#
#   ./smoke.sh                 free rehearsal: drives fixtures/fake-cli.ts, no login, no spend
#   ALLOW_TURNS=1 ./smoke.sh   adds the §4 trial: at most six real turns, no retries
#
# Free mode proves everything that does not depend on the real CLI: routing, auth, input rejection,
# capacity, quota handling, SSE shape and error mapping. Live turns are opt-in because each one
# spends subscription quota.
set -uo pipefail
cd "$(dirname "$0")"

export BRIDGE_PORT="${BRIDGE_PORT:-8799}"
export BRIDGE_SECRET="${BRIDGE_SECRET:?run as: BRIDGE_SECRET=\$(openssl rand -hex 16) ./smoke.sh}"
export BRIDGE_CLI="${BRIDGE_CLI:-bun ./fixtures/fake-cli.ts}"
URL="http://127.0.0.1:${BRIDGE_PORT}"
BODY=$(mktemp); LOG=$(mktemp); DIR=$(mktemp -d)
FAILED=0
printf 'cli:    %s\nbridge: %s\nsecret: %s…\n\n' "$BRIDGE_CLI" "$URL" "${BRIDGE_SECRET:0:4}"

# Keep the oversized-body check tied to the default, not a deployment's override.
BRIDGE_MAX_BODY=32 bun bridge.ts >"$LOG" 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; wait $SERVER 2>/dev/null; rm -rf "$BODY" "$LOG" "$DIR"' EXIT
HEALTH=000
for _ in $(seq 50); do
  HEALTH=$(curl -s -o /dev/null -w '%{http_code}' "$URL/health" 2>/dev/null)
  [ "$HEALTH" = 200 ] && break
  sleep 0.1
done
# Without this the battery would silently test whatever else is listening on the port.
if ! kill -0 $SERVER 2>/dev/null || [ "$HEALTH" != 200 ]; then
  printf 'bridge did not start on %s (health %s):\n' "$URL" "$HEALTH"; cat "$LOG"; exit 1
fi

report() { # report <label> <want> <got>
  if [ "$3" = "$2" ]; then printf '  ok    %-44s %s\n' "$1" "$3"
  else printf '  FAIL  %-44s want %s got %s\n' "$1" "$2" "$3"; FAILED=$((FAILED+1)); fi
}
get() { # get <label> <want> <path>
  report "$1" "$2" "$(curl -s --max-time 20 -o "$BODY" -w '%{http_code}' "$URL$3")"
}
# api <label> <want> <body> [key]
api() {
  report "$1" "$2" "$(curl -s --max-time 20 -H 'Expect:' -o "$BODY" -w '%{http_code}' \
    -X POST "$URL/v1/messages" -H "x-api-key: ${4:-$BRIDGE_SECRET}" -H 'content-type: application/json' --data-binary "$3")"
}
# req <label> <want> <prompt> [extra json] — a haiku turn carrying <prompt> for the fixture
req() { api "$1" "$2" "{\"model\":\"haiku\",\"max_tokens\":32,\"messages\":[{\"role\":\"user\",\"content\":\"$3\"}]$4}"; }
show() { printf '        %s\n' "$(head -c 200 "$BODY" | tr -d '\n')"; }
events() { printf '        events: '; grep '^event:' "$BODY" | awk '{printf "%s ", $2}'; echo; }

echo "liveness and routing (free)"
get "GET /health" 200 /health
get "GET /health?probe=1 — query ignored" 200 "/health?probe=1"
get "GET /v1/messages — wrong method" 404 /v1/messages
get "unknown route" 404 /nope
get "path with an extra segment" 404 "/v1/messages/trailing"

echo; echo "auth and input rejection (free, spawns no child)"
report "missing key" 401 "$(curl -s --max-time 20 -o "$BODY" -w '%{http_code}' -X POST "$URL/v1/messages" -H 'content-type: application/json' -d '{}')"
api "wrong key" 401 '{}' "not-the-key"
api "malformed JSON" 400 '{oops'
api "unsupported model" 400 '{"model":"gpt-4","max_tokens":32,"messages":[{"role":"user","content":"hi"}]}'
api "missing max_tokens" 400 '{"model":"haiku","messages":[{"role":"user","content":"hi"}]}'
api "unsupported field (output_format)" 400 '{"model":"haiku","max_tokens":32,"messages":[{"role":"user","content":"hi"}],"output_format":{}}'
api "invalid document source" 400 '{"model":"haiku","max_tokens":32,"messages":[{"role":"user","content":[{"type":"document","source":{}}]}]}'
# Past the 32 MiB body cap. Sent from a file: a body this size does not fit on a command line.
{ printf '{"model":"haiku","max_tokens":32,"messages":[{"role":"user","content":"'; head -c 34000000 /dev/zero | tr '\0' 'x'; printf '"}]}'; } >"$DIR/big.json"
api "oversized body (34 MB)" 413 "@$DIR/big.json"; rm -f "$DIR/big.json"

echo; echo "turns through the fake CLI (free)"
req "non-streaming turn" 200 hello ""
printf '        body: '; show
req "streaming turn" 200 hello ',"stream":true'
events
api "multi-block text content" 200 '{"model":"haiku","max_tokens":32,"messages":[{"role":"user","content":[{"type":"text","text":"a"},{"type":"text","text":"b"}]}]}'
TOOLS='"tools":[{"name":"get_weather","description":"Get weather","input_schema":{"type":"object","properties":{"city":{"type":"string"}}},"type":"custom"}]'
req "gateway fields (sampling, thinking, effort)" 200 hello ',"temperature":0.2,"top_p":0.9,"stop_sequences":["X"],"metadata":{"user_id":"u"},"thinking":{"type":"adaptive","display":"summarized"},"output_config":{"effort":"high"}'
req "tool call ends the turn" 200 tooluse ",$TOOLS"
printf '        body: '; show
req "…streaming" 200 tooluse ",$TOOLS,\"stream\":true"
events
api "history with tool result" 200 "{\"model\":\"haiku\",\"max_tokens\":32,$TOOLS,\"messages\":[{\"role\":\"user\",\"content\":\"weather?\"},{\"role\":\"assistant\",\"content\":[{\"type\":\"tool_use\",\"id\":\"c1\",\"name\":\"get_weather\",\"input\":{\"city\":\"Lisbon\"}}]},{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"c1\",\"content\":\"sunny\"}]}]}"

echo; echo "CLI failure handling (free)"
req "CLI exits mid-message" 502 truncated ""
req "…same failure while streaming" 200 truncated ',"stream":true'
if grep -q '^event: error' "$BODY" && ! grep -q '^event: message_stop' "$BODY"; then
  printf '  ok    %-44s %s\n' "SSE carries error instead of message_stop" "as expected"
else
  printf '  FAIL  %-44s\n' "SSE should carry error, not message_stop"; FAILED=$((FAILED+1))
fi
req "malformed CLI stdout" 502 garbage ""
req "tool call nobody offered" 502 nontext ""
req "CLI reports a failed request" 502 error_result ""
printf '        body: '; show

echo; echo "capacity (free): 16 active, 32 queued, 49th busy"
CPIDS=()
for i in $(seq 49); do
  curl -s --max-time 20 -o /dev/null -w '%{http_code}\n' -X POST "$URL/v1/messages" \
    -H "x-api-key: $BRIDGE_SECRET" -H 'content-type: application/json' \
    -d '{"model":"haiku","max_tokens":32,"messages":[{"role":"user","content":"slow"}]}' >"$DIR/$i" &
  CPIDS+=($!)
done
# Wait on the curls only — a bare `wait` would also wait for the server, which never exits.
for p in "${CPIDS[@]}"; do wait "$p"; done
echo "  statuses: $(cat "$DIR"/* | sort | uniq -c | tr '\n' ' ')"
if [ "$(cat "$DIR"/* | sort | tr -d '\n')" = "$(printf '200%.0s' {1..48})429" ]; then
  printf '  ok    %-44s %s\n' "48 accepted, 1 busy" "as expected"
else
  printf '  FAIL  %-44s\n' "expected 48 responses with status 200 and one 429"; FAILED=$((FAILED+1))
fi

echo; echo "quota behavior (free, kept last: a rejection cools down the whole process)"
req "warning does not block this turn" 200 quota_warning ""
api "…nor the next call" 200 '{"model":"haiku","max_tokens":32,"messages":[{"role":"user","content":"hi"}]}'
req "rejected quota fails this turn" 429 quota ""
api "cooldown blocks the next call too" 429 '{"model":"haiku","max_tokens":32,"messages":[{"role":"user","content":"hi"}]}'
printf '        retry-after: '; curl -s --max-time 20 -D - -o "$BODY" -X POST "$URL/v1/messages" \
  -H "x-api-key: $BRIDGE_SECRET" -H 'content-type: application/json' \
  -d '{"model":"haiku","max_tokens":32,"messages":[{"role":"user","content":"hi"}]}' | grep -i '^retry-after' | tr -d '\r'

if [ "${ALLOW_TURNS:-0}" = 1 ]; then
  echo; echo "§4 live trial: six real turns, sequential, no retries. Each spends subscription quota."
  # live <label> <alias> <stream true|false>
  live() {
    local extra=''
    [ "$3" = true ] && extra=',"stream":true'
    local out; out=$(curl -s --max-time 180 -o "$BODY" -w 'status %{http_code}  time %{time_total}s' \
      -X POST "$URL/v1/messages" -H "x-api-key: $BRIDGE_SECRET" -H 'content-type: application/json' \
      -d "{\"model\":\"$2\",\"max_tokens\":64,\"messages\":[{\"role\":\"user\",\"content\":\"Reply with exactly one short sentence.\"}]$extra}")
    printf '  %-26s %s\n' "$1" "$out"
    if [ "$3" = true ]; then events
    else
      printf '        %s  %s\n' "$(grep -o '"stop_reason":"[^"]*"' "$BODY" | head -1)" "$(grep -o '"usage":{[^}]*}' "$BODY" | head -1)"
    fi
  }
  live "haiku non-streaming" haiku false
  live "haiku streaming" haiku true
  live "sonnet" sonnet false
  live "fable" fable false
  live "opus" opus false
  api "haiku tool call (sixth turn)" 200 "{\"model\":\"haiku\",\"max_tokens\":256,$TOOLS,\"messages\":[{\"role\":\"user\",\"content\":\"What is the weather in Lisbon? Use the tool.\"}]}"
  printf '        %s  %s\n' "$(grep -o '"stop_reason":"[^"]*"' "$BODY" | head -1)" "$(grep -o '"name":"[^"]*"' "$BODY" | head -1)"
else
  echo; echo "live turns skipped — set ALLOW_TURNS=1 to run the §4 six-call trial against a real login."
fi

echo
[ "$FAILED" = 0 ] && echo "all free-mode checks passed" || echo "$FAILED check(s) failed"
if [ -s "$LOG" ]; then echo; echo "bridge log (last 12 lines):"; tail -12 "$LOG"; fi
exit "$FAILED"
