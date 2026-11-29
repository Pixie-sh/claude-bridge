#!/bin/sh
# Installs the claude-bridge command for the current user: bridge.ts and cli.ts from a GitHub
# release, checked against the release's SHA256SUMS. No root and no service; that is the
# separate, explicit `claude-bridge serve` or `claude-bridge service install`.
#
#   curl -fsSL https://pixie-sh.github.io/claude-bridge/install.sh | sh
#   curl -fsSL https://pixie-sh.github.io/claude-bridge/install.sh | sh -s -- --dry-run
#
# CLAUDE_BRIDGE_VERSION=v0.1.0   pin a release (default: the latest)
# CLAUDE_BRIDGE_DIR, _BIN        where the files and the command go
# CLAUDE_BRIDGE_URL              download from a mirror instead of GitHub releases
set -eu

say() { printf '%s\n' "$*"; }
die() { printf 'claude-bridge install: %s\n' "$*" >&2; exit 1; }

# Everything runs from here, called on the last line, so a download cut short runs nothing.
main() {
	dry=
	for a in "$@"; do
		case $a in --dry-run) dry=1 ;; *) die "unknown option: $a" ;; esac
	done
	repo=https://github.com/pixie-sh/claude-bridge
	version=${CLAUDE_BRIDGE_VERSION:-latest}
	if [ "$version" = latest ]; then url=$repo/releases/latest/download; else url=$repo/releases/download/$version; fi
	url=${CLAUDE_BRIDGE_URL:-$url}
	dir=${CLAUDE_BRIDGE_DIR:-$HOME/.local/share/claude-bridge}
	bin=${CLAUDE_BRIDGE_BIN:-$HOME/.local/bin}

	bun=$(command -v bun) || die "Bun is required and was not found: https://bun.sh"
	command -v curl >/dev/null || die "curl is required"
	if command -v sha256sum >/dev/null; then sum="sha256sum"
	elif command -v shasum >/dev/null; then sum="shasum -a 256"
	else die "sha256sum or shasum is required"; fi

	tmp=$(mktemp -d)
	trap 'rm -rf "$tmp"' EXIT
	for f in SHA256SUMS bridge.ts cli.ts; do
		curl -fsSL --proto-redir '=https' -o "$tmp/$f" "$url/$f" || die "could not download $url/$f"
	done
	# Both files must be listed, or a checksum file naming only one would pass the check.
	for f in bridge.ts cli.ts; do
		grep -q "  $f\$" "$tmp/SHA256SUMS" || die "SHA256SUMS does not list $f"
	done
	(cd "$tmp" && $sum -c SHA256SUMS >/dev/null) || die "checksum mismatch; nothing was installed"

	if [ -n "$dry" ]; then
		say "verified $url"
		say "would write $dir/bridge.ts, $dir/cli.ts and $bin/claude-bridge"
		return 0
	fi
	mkdir -p "$dir" "$bin"
	cp "$tmp/bridge.ts" "$tmp/cli.ts" "$dir/"
	printf '#!/bin/sh\nexec "%s" "%s/cli.ts" "$@"\n' "$bun" "$dir" >"$bin/claude-bridge"
	chmod 755 "$bin/claude-bridge"

	say "Installed $bin/claude-bridge ($version)."
	case ":$PATH:" in *":$bin:"*) ;; *) say "Add $bin to your PATH to run it by name." ;; esac
	command -v claude >/dev/null || say "No claude CLI on PATH: a service install needs one, signed in (claude auth login)."
	say "Next, look at the plan, then run it without --dry-run:"
	say "  claude-bridge serve --dry-run    # or: claude-bridge service install --dry-run"
	say "An existing service keeps running the old bridge.ts until you rerun its install."
}

main "$@"
