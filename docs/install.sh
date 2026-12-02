#!/bin/sh
# Installs the claude-bridge command for the current user: bridge.ts and cli.ts from a GitHub
# release, checked against the release's SHA256SUMS. Optional OS packages may need sudo.
# Installing the bridge itself needs no root and creates no service; that is the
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

has() { command -v "$1" >/dev/null 2>&1; }

# Use the same argument lists for preview and execution, without evaluating shell text.
step() {
	if [ "$execute" = yes ]; then "$@"; else printf '  %s\n' "$*"; fi
}
plan() {
	if [ -n "$packages" ]; then
		# packages contains only the fixed package names selected below.
		case $manager in
			apt-get) step $sudo apt-get update; step $sudo apt-get install -y $packages ;;
			pacman) step $sudo pacman -S --needed $packages ;;
			dnf|yum) step $sudo "$manager" install -y $packages ;;
			brew) step brew install $packages ;;
		esac
	fi
	if [ -n "$npm_packages" ]; then step npm install --global --prefix "$prefix" $npm_packages; fi
	if [ -n "$brew_bun" ]; then step brew install oven-sh/bun/bun; fi
	if [ -n "$brew_claude" ]; then step brew install --cask claude-code; fi
}

dependencies() {
	missing= packages= npm_packages= brew_bun= brew_claude= manager= sudo= execute=no
	for cmd in curl bun claude; do has "$cmd" || missing="$missing $cmd"; done
	if ! has sha256sum && ! has shasum; then missing="$missing sha256sum"; fi
	os=$(uname -s)
	if [ "$os" = Linux ]; then
		if [ ! -s /etc/ssl/certs/ca-certificates.crt ] && [ ! -s /etc/pki/tls/certs/ca-bundle.crt ] && [ ! -s "${CURL_CA_BUNDLE:-${SSL_CERT_FILE:-/dev/null}}" ]; then missing="$missing ca-certificates"; fi
	fi
	[ -n "$missing" ] || return 0
	say "Missing dependencies:$missing. Existing tools on PATH will be kept."
	prefix=$HOME/.local
	case $os in
		Linux)
			ID=; if [ -r /etc/os-release ]; then . /etc/os-release; fi
			case $ID in
				ubuntu|debian) manager=apt-get ;;
				manjaro) manager=pacman ;;
				rhel|centos|rocky|almalinux|fedora) if has dnf; then manager=dnf; else manager=yum; fi ;;
			esac
			if [ "$(id -u)" = 0 ]; then prefix=/usr/local; else sudo=sudo; fi ;;
		Darwin) if has brew; then manager=brew; elif has npm; then manager=npm; fi ;;
	esac
	[ -n "$manager" ] || die "Install$missing yourself, add the tools to PATH, then rerun (macOS: Homebrew or npm)."
	for cmd in $missing; do
		case $cmd:$manager in
			bun:brew) brew_bun=yes ;;
			claude:brew) brew_claude=yes ;;
			bun:*) npm_packages="$npm_packages bun" ;;
			claude:*) npm_packages="$npm_packages @anthropic-ai/claude-code" ;;
			*:npm) die "npm cannot supply $cmd; install it yourself and rerun." ;;
			sha256sum:*) packages="$packages coreutils" ;;
			*) packages="$packages $cmd" ;;
		esac
	done
	if [ -n "$npm_packages" ] && ! has npm; then packages="$packages npm"; fi
	say 'Proposed dependency installation:'; plan
	[ -z "$dry" ] || { say 'Dry run: no packages installed or release downloaded.'; exit 0; }
	# stdin may still be the installer download (curl | sh); never read consent there.
	if ! ( : </dev/tty ) 2>/dev/null; then die "No terminal: install$missing yourself and rerun. No packages installed."; fi
	printf 'Install these dependencies now? [y/N] (No: install your own versions and rerun) ' >/dev/tty
	IFS= read -r answer </dev/tty || answer=
	case $answer in y|Y|yes|YES) ;; *) die 'No packages installed. Install your preferred versions and rerun.' ;; esac
	execute=yes; plan
	if [ -n "$npm_packages" ]; then PATH="$PATH:$prefix/bin"; export PATH; fi
	for cmd in curl bun claude; do has "$cmd" || die "$cmd is still missing; add it to PATH and rerun."; done
}

# A piped installer cannot export into its caller. Persist the path for new logins.
login_path() {
	case ":$initial_path:" in *":$1:"*) return ;; esac
	case ${SHELL##*/} in
		zsh) profile=${ZDOTDIR:-$HOME}/.zprofile ;;
		bash) profile=$HOME/.profile
			for f in "$HOME/.bash_profile" "$HOME/.bash_login"; do
				if [ -f "$f" ]; then profile=$f; break; fi
			done ;;
		sh|dash|'') profile=$HOME/.profile ;;
		*) say "Add $1 to PATH in your shell configuration (unsupported shell: $SHELL)."; return ;;
	esac
	# Quote as shell data even when a custom bin directory contains spaces or apostrophes.
	quoted=$(printf '%s' "$1" | sed "s/'/'\\\\''/g")
	line="case \":\$PATH:\" in *':$quoted:'*) ;; *) export PATH=\"\$PATH\":'$quoted' ;; esac"
	if ! grep -Fxq "$line" "$profile" 2>/dev/null; then
		printf '\n%s\n' "$line" >> "$profile"
		say "Updated $profile for future logins."
	fi
}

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

	initial_path=$PATH
	SHELL=${SHELL:-/bin/sh}
	dependencies
	bun=$(command -v bun)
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
	login_path "$bin"
	if [ -n "$npm_packages" ] && [ "$prefix/bin" != "$bin" ]; then login_path "$prefix/bin"; fi
	say 'Claude login is a separate, interactive step; no account was signed in.'
	say "Next, look at the plan, then run it without --dry-run:"
	say "  claude-bridge serve --dry-run    # or: claude-bridge service install --dry-run"
	say "An existing service keeps running the old bridge.ts until you rerun its install."
}

main "$@"
