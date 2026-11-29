#!/bin/sh
# Curl checks against a bridge that is already running, wherever it is deployed.
#
#   tests/deployment.sh [host] [port]                      default 127.0.0.1 8787
#   BRIDGE_SECRET=<key> tests/deployment.sh 10.0.0.5 8788   adds the checks that need the key
#   ALLOW_TURNS=1 BRIDGE_SECRET=<key> tests/deployment.sh   adds three real Haiku turns (spends quota)
#
# The key comes from the environment, never from an argument, which would show in the process
# list: BRIDGE_SECRET=$(claude-bridge key show --instance alice); curl reads the key header on
# stdin, from the shell's own printf, for the same reason. Unlike ../smoke.sh, this starts
# nothing and uses no fixture; it only talks to the address it is given.
set -u

HOST=${1:-${BRIDGE_HOST:-127.0.0.1}}
PORT=${2:-${BRIDGE_PORT:-8787}}
case $HOST in *:*) HOST="[$HOST]" ;; esac
URL="http://$HOST:$PORT"
KEY=${BRIDGE_SECRET:-}
BODY=$(mktemp)
trap 'rm -f "$BODY"' EXIT
FAILED=0
TURN='{"model":"haiku","max_tokens":64,"messages":[{"role":"user","content":"Reply with exactly: OK"}]'

report() { # report <label> <want> <got>
	if [ "$3" = "$2" ]; then printf '  ok    %-40s %s\n' "$1" "$3"
	else printf '  FAIL  %-40s want %s got %s\n' "$1" "$2" "$3"; FAILED=$((FAILED + 1)); fi
}
show() { printf '        %s\n' "$(head -c 240 "$BODY" | tr -d '\n')"; }
get() { # get <label> <want> <path>
	report "$1" "$2" "$(curl -s --max-time 10 -o "$BODY" -w '%{http_code}' "$URL$3")"
}
post() { # post <label> <want> <body> [key] [max seconds]
	report "$1" "$2" "$(printf 'x-api-key: %s\n' "${4-$KEY}" | curl -s --max-time "${5:-20}" -o "$BODY" -w '%{http_code}' -X POST "$URL/v1/messages" \
		-H @- -H 'content-type: application/json' --data-binary "$3")"
}
has() { # has <label> <text expected in the last reply>
	if grep -q -- "$2" "$BODY"; then printf '  ok    %s\n' "$1"
	else printf '  FAIL  %s\n' "$1"; show; FAILED=$((FAILED + 1)); fi
}

echo "bridge: $URL"
echo; echo "liveness and routing (no key, no quota)"
get "GET /health" 200 /health
has "health body is ok" '^ok$'
get "unknown route" 404 /nope
get "GET /v1/messages (wrong method)" 404 /v1/messages
post "no key" 401 '{}' ''
post "wrong key" 401 '{}' not-the-key

if [ -z "$KEY" ]; then
	echo; echo "keyed checks skipped: set BRIDGE_SECRET to the bridge key."
else
	echo; echo "input rejection (key, no quota: no CLI is started)"
	post "invalid JSON" 400 '{oops'
	post "unknown request field" 400 "$TURN,\"output_format\":{}}"
	post "unknown model" 400 '{"model":"not-a-model","max_tokens":32,"messages":[{"role":"user","content":"hi"}]}'
	post "missing max_tokens" 400 '{"model":"haiku","messages":[{"role":"user","content":"hi"}]}'

	if [ "${ALLOW_TURNS:-0}" = 1 ]; then
		echo; echo "live turns (spend quota)"
		post "plain turn" 200 "$TURN}" "$KEY" 120; show
		has "reply is a message" '"type":"message"'
		post "streamed turn" 200 "$TURN,\"stream\":true}" "$KEY" 120
		has "stream reached message_stop" '^event: message_stop'
		post "tool call" 200 '{"model":"haiku","max_tokens":256,"tools":[{"name":"get_weather","description":"Current weather for a city","input_schema":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}],"messages":[{"role":"user","content":"Use the get_weather tool for Lisbon."}]}' "$KEY" 120
		has "reply stops at the tool call" '"stop_reason":"tool_use"'
	else
		echo; echo "live turns skipped: set ALLOW_TURNS=1 to send three real Haiku turns."
	fi
fi

echo
if [ "$FAILED" -eq 0 ]; then echo "all checks passed"; else echo "$FAILED check(s) failed"; fi
[ "$FAILED" -eq 0 ]
