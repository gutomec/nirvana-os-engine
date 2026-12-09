#!/usr/bin/env bash
# Nirvana-OS: one-command installer (macOS and Linux).
#
#   curl -fsSL https://gutomec.github.io/nirvana-os-engine/install.sh | bash
#
# Installs Bun (user space, in ~/.bun, NO sudo) when missing, downloads the
# latest engine from GitHub and runs its installer with that Bun. Idempotent.
#
# Node.js is NOT required. The engine runs on Bun by design, and this script only
# uses what every machine already has: curl (or wget) and tar.
#
# Variables:
#   NIRVANA_ENGINE_REPO      alternative repo (default: gutomec/nirvana-os-engine)
#   NIRVANA_ENGINE_URL       direct tarball URL
#   NIRVANA_ENGINE_TARBALL   local .tar.gz, to install offline
#
# Arguments are passed through to the engine installer:
#   curl -fsSL .../install.sh | bash -s -- --no-starter
set -euo pipefail

REPO="${NIRVANA_ENGINE_REPO:-gutomec/nirvana-os-engine}"
URL="${NIRVANA_ENGINE_URL:-https://github.com/$REPO/releases/latest/download/nirvana-os-engine.tar.gz}"

say() { printf '%s\n' "$*"; }
die() { printf '✗ %s\n' "$*" >&2; exit 1; }

# ── 1. Bun ──────────────────────────────────────────────────────────────────
find_bun() {
  if command -v bun >/dev/null 2>&1; then command -v bun; return 0; fi
  [ -x "$HOME/.bun/bin/bun" ] && { echo "$HOME/.bun/bin/bun"; return 0; }
  return 1
}

BUN="$(find_bun || true)"
if [ -z "${BUN:-}" ]; then
  say "Bun not found: installing it (user space, in ~/.bun, no sudo)…"
  # NEVER suggest 'npm install -g bun': it fails with EACCES on /usr/local.
  curl -fsSL https://bun.sh/install | bash \
    || die "Could not install Bun. Install it from https://bun.sh and run this again."
  BUN="$(find_bun || true)"
  [ -n "${BUN:-}" ] || die "Bun is installed but not on PATH. Open a new terminal and run this again."
fi
# Put bun on THIS session's PATH: the engine installer calls it too.
export PATH="$(dirname "$BUN"):$PATH"
say "Bun: $("$BUN" --version) ($BUN)"

# ── 2. Engine ───────────────────────────────────────────────────────────────
# Cleanup with a double check: an `rm -rf` that returns 0 does not prove removal (a
# file without write permission survives). The loop confirms with [ -d ] on every
# attempt and only gives up after forcing permissions. It never fails: `return 0` on
# every path, otherwise `set -e` would abort the install over leftover litter.
cleanup() {
  [ -n "${WORK:-}" ] || return 0
  for _ in 1 2 3; do
    rm -rf "$WORK" 2>/dev/null || true
    [ -d "$WORK" ] || return 0
    chmod -R u+w "$WORK" 2>/dev/null || true
  done
  printf '⚠ Could not remove the temporary folder: %s (nothing broke; delete it when you can)\n' "$WORK" >&2
  return 0
}

# Leftovers from earlier installs: versions up to 0.1.73 did not clean up, and each
# run left ~14 MB behind. Only folders older than one hour, so an install running
# in parallel never has the rug pulled from under it.
find "${TMPDIR:-/tmp}" -maxdepth 1 -type d -name 'nrv-engine-*' -mmin +60 -exec rm -rf {} + 2>/dev/null || true

WORK="$(mktemp -d "${TMPDIR:-/tmp}/nrv-engine-XXXXXX")"
trap cleanup EXIT INT TERM

if [ -n "${NIRVANA_ENGINE_TARBALL:-}" ]; then
  [ -f "$NIRVANA_ENGINE_TARBALL" ] || die "NIRVANA_ENGINE_TARBALL does not exist: $NIRVANA_ENGINE_TARBALL"
  say "Engine local: $NIRVANA_ENGINE_TARBALL"
  cp "$NIRVANA_ENGINE_TARBALL" "$WORK/engine.tar.gz"
else
  say "Downloading the engine: $URL"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$URL" -o "$WORK/engine.tar.gz" \
      || die "Could not download the engine. Check your internet connection, or download the .tar.gz and use NIRVANA_ENGINE_TARBALL=…"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$WORK/engine.tar.gz" "$URL" || die "Could not download the engine (wget)."
  else
    die "curl or wget is needed to download the engine."
  fi
fi

mkdir -p "$WORK/src"
# cd + RELATIVE paths: an absolute Windows path (C:\…) has a ":" and Git Bash's
# GNU tar treats it as a remote host. Relative works with both GNU tar and bsdtar.
( cd "$WORK" && tar -xzf engine.tar.gz -C src ) || die "Could not extract the engine ('tar' is required)."

# The asset extracts flat (scripts/ at the root); a source archive comes wrapped
# in a single directory. Accept both.
ROOT="$WORK/src"
if [ ! -f "$ROOT/scripts/install.ts" ]; then
  only="$(find "$WORK/src" -mindepth 1 -maxdepth 1 -type d | head -2)"
  if [ "$(printf '%s\n' "$only" | wc -l)" -eq 1 ] && [ -f "$only/scripts/install.ts" ]; then
    ROOT="$only"
  fi
fi
[ -f "$ROOT/scripts/install.ts" ] || die "Invalid engine asset (no scripts/install.ts)."

# No `exec`: it replaces the process and the EXIT trap would never run, leaving the
# extracted engine (~14 MB) behind in /tmp on every install.
"$BUN" "$ROOT/scripts/install.ts" "$@"
