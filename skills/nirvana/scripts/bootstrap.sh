#!/bin/sh
# bootstrap.sh — install the Nirvana-OS engine from the `nirvana` skill.
#
#   sh bootstrap.sh [--yes] [--dry-run] [--update] [--allow-unverified]
#
# The skill carries no engine. This script puts one on the machine without
# needing Node: it finds or installs Bun (a pinned version, in user space),
# downloads the engine release tarball from the official GitHub releases,
# verifies its sha256, checks every path in it, extracts it and runs the
# engine's own installer (scripts/install.ts --no-starter). Everything after
# that (nrv in ~/.local/bin, the PATH line, audit hooks, runtime links, the
# empty content roots, the registry index) is the installer's job, not this
# file's.
#
# Environment (all optional):
#   NIRVANA_ENGINE_TARBALL   local tarball, used instead of any download; it
#                            needs its <file>.sha256 sibling (or --allow-unverified)
#
# Release channel: with an engine already installed and no override above, the
# installed version's channel picks the release (engine-release.ts beside this
# file): a prerelease moves to the newest greater release, a stable engine to
# the newest greater stable, and an older version is never installed.
#   NIRVANA_DEV=1            engine development only: honours NIRVANA_ENGINE_REPO
#                            and NIRVANA_ENGINE_RELEASES_API, and lets a release
#                            asset come from somewhere other than the official
#                            GitHub releases. Without it, nothing redirects the source.
#   NIRVANA_BOOTSTRAP_YES=1  same as --yes
#   NIRVANA_SKIP_PATH_PERSIST, NIRVANA_HOME, SQUADS_DIR, BUSINESSES_DIR,
#   DNA_LIBRARY              passed through to the installer untouched
#
# Integrity: every release publishes nirvana-os-engine.tar.gz.sha256 beside the
# tarball. The checksum is required: a missing checksum, a missing hasher or a
# mismatch stops everything (exit 6) unless --allow-unverified is passed. The
# archive is then listed and refused if any path is absolute or climbs with "..".
#
# Exit codes: 0 engine present or installed · 2 usage · 3 no consent ·
#   4 missing prerequisite · 5 download failed · 6 checksum mismatch ·
#   7 installer failed
set -eu

YES="${NIRVANA_BOOTSTRAP_YES:-}"
UNVERIFIED_OK=""
DRY=""
UPDATE=""
for a in "$@"; do
  case "$a" in
    --yes) YES=1 ;;
    --dry-run) DRY=1 ;;
    --update) UPDATE=1 ;;
    --allow-unverified) UNVERIFIED_OK=1 ;;
    -h|--help) sed -n '2,36p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "bootstrap.sh: unknown option '$a' (accepted: --yes --dry-run --update --allow-unverified)" >&2; exit 2 ;;
  esac
done

HOME_DIR="${HOME:-$(cd ~ && pwd)}"
LOCAL_NRV="$HOME_DIR/.local/bin/nrv"
ENGINE_DIR="$HOME_DIR/.nirvana/skills/harness"
OFFICIAL_REPO="gutomec/nirvana-os-engine"
# Bun is pinned: the installer that runs is the one this version was tested with.
BUN_VERSION="1.4.5"
REPO="$OFFICIAL_REPO"
if [ "${NIRVANA_DEV:-}" = "1" ]; then
  REPO="${NIRVANA_ENGINE_REPO:-$OFFICIAL_REPO}"
else
  unset NIRVANA_ENGINE_RELEASES_API
fi
URL="https://github.com/$REPO/releases/latest/download/nirvana-os-engine.tar.gz"
PATH_LINE='export PATH="$HOME/.local/bin:$PATH"'
INSTALLED_VER="$(tr -d '[:space:]' < "$HOME_DIR/.nirvana/skills/VERSION" 2>/dev/null || true)"
HELPER="$(cd "$(dirname "$0")" && pwd)/engine-release.ts"

# 1. Already here?
if [ -z "$UPDATE" ] && [ -d "$ENGINE_DIR" ] && { command -v nrv >/dev/null 2>&1 || [ -x "$LOCAL_NRV" ]; }; then
  ver="$(cat "$HOME_DIR/.nirvana/skills/VERSION" 2>/dev/null || echo unknown)"
  echo "Nirvana-OS engine already installed (version $ver). Nothing to do; pass --update to reinstall."
  echo "$PATH_LINE"
  exit 0
fi

# 2. What this will change. Printed always, so a dry run and a real run show
# the same list and the user (or the agent on the user's behalf) reads it once.
cat <<LIST
Nirvana-OS bootstrap will change this machine:
  - Bun in user space ($HOME_DIR/.bun) if it is missing, no sudo
  - the engine in $HOME_DIR/.nirvana (skills + shared node_modules)
  - the nrv launcher in $HOME_DIR/.local/bin, plus one PATH line in the shell rc
  - audit hooks in the settings of the agent runtimes it finds (~/.claude, ~/.codex, ~/.gemini/config for Antigravity)
  - runtime skill links in ~/.claude/skills, ~/.codex/skills, ~/.gemini/config/skills, ~/.pi/agent/skills, ~/.agents/skills
  - the empty content roots ~/squads, ~/businesses, ~/businesses/_library/dna
  Source: ${NIRVANA_ENGINE_TARBALL:-$URL}
  Reversible with: nrv uninstall --engine
LIST
if [ -n "$DRY" ]; then echo "(dry run: nothing changed)"; exit 0; fi

# 3. Consent. An agent's shell is not a TTY, so without --yes this stops here
# and the agent has to come back with the user's go-ahead.
if [ -z "$YES" ] && [ -t 0 ]; then
  printf 'Proceed? [y/N] '
  read -r ans
  case "$ans" in y|Y|yes|YES|s|S|sim|SIM) YES=1 ;; esac
fi
if [ -z "$YES" ]; then
  echo "No consent given. Re-run with --yes (or NIRVANA_BOOTSTRAP_YES=1) to install." >&2
  exit 3
fi

# 4. Prerequisites.
command -v tar >/dev/null 2>&1 || { echo "tar not found; install it and re-run." >&2; exit 4; }
fetch() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then wget -qO "$2" "$1"
  else echo "neither curl nor wget found; install one and re-run." >&2; return 4; fi
}

# 5. Bun, found or installed in user space (never `npm install -g bun`: EACCES
# in /usr/local; never `bunx @nirvana-os/cli`: its bin has a node shebang).
find_bun() {
  if command -v bun >/dev/null 2>&1; then command -v bun; return 0; fi
  if [ -x "$HOME_DIR/.bun/bin/bun" ]; then echo "$HOME_DIR/.bun/bin/bun"; return 0; fi
  return 1
}
BUN="$(find_bun || true)"
if [ -z "$BUN" ]; then
  # Bun's official installer, saved to a file first (never piped into a shell)
  # and asked for the pinned version.
  echo "Bun not found; installing Bun $BUN_VERSION in user space ($HOME_DIR/.bun, no sudo)..."
  BUN_SETUP="$(mktemp "${TMPDIR:-/tmp}/bun-install-XXXXXX")"
  if fetch "https://bun.sh/install" "$BUN_SETUP" && bash "$BUN_SETUP" "bun-v$BUN_VERSION"; then
    BUN="$(find_bun || true)"
  fi
  rm -f "$BUN_SETUP"
fi
if [ -z "$BUN" ]; then
  echo "Bun could not be installed. Install Bun $BUN_VERSION (https://bun.sh) and re-run." >&2
  exit 4
fi
PATH="$(dirname "$BUN"):$PATH"; export PATH

# 5b. The release, by the installed engine's channel. "current" means nothing
# greater exists: --update stops there, and a repair (engine folder present, nrv
# missing) reinstalls the installed version from its own release. When the
# release list cannot be read, "latest" is downloaded and installed only if it
# is newer (GUARD, checked after extraction).
GUARD=""
if [ -n "$INSTALLED_VER" ] && [ -z "${NIRVANA_ENGINE_TARBALL:-}" ] && [ -f "$HELPER" ]; then
  OUT="$("$BUN" "$HELPER" plan --installed "$INSTALLED_VER" --repo "$REPO" || true)"
  PLAN="$(printf '%s\n' "$OUT" | sed -n 1p)"
  REASON="$(printf '%s\n' "$OUT" | sed -n 2p)"
  [ -n "$REASON" ] && echo "Release: $REASON"
  set -f; set -- $PLAN; set +f
  case "${1:-}" in
    install) URL="$3" ;;
    current)
      if [ -n "$UPDATE" ]; then
        echo "Nirvana-OS engine $INSTALLED_VER kept: nothing newer to install."
        echo "$PATH_LINE"
        exit 0
      fi
      URL="$3" ;;
    fallback) URL="${3:-$URL}"; GUARD=1 ;;
    *) GUARD=1 ;;
  esac
fi
# The asset comes from the official GitHub releases, whatever the plan said.
case "$URL" in
  "https://github.com/$OFFICIAL_REPO/releases/"*) ;;
  *) if [ "${NIRVANA_DEV:-}" != "1" ]; then
       echo "Refusing to download the engine from $URL: only https://github.com/$OFFICIAL_REPO/releases/ is accepted." >&2
       exit 5
     fi ;;
esac

# 6-7. The tarball, extracted with RELATIVE paths: an absolute Windows path
# carries a ":" and the GNU tar of Git Bash reads it as a remote host.
WORK="$(mktemp -d "${TMPDIR:-/tmp}/nrv-engine-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT INT TERM
cd "$WORK"
local_tb="${NIRVANA_ENGINE_TARBALL:-}"
local_tb="${local_tb#file://}"
EXPECTED=""
if [ -n "$local_tb" ]; then
  [ -f "$local_tb" ] || { echo "NIRVANA_ENGINE_TARBALL not found: $local_tb" >&2; exit 5; }
  cp "$local_tb" engine.tar.gz
  [ -f "$local_tb.sha256" ] && EXPECTED="$(cut -c1-64 < "$local_tb.sha256")"
else
  echo "Downloading $URL ..."
  if ! fetch "$URL" engine.tar.gz; then
    echo "Download failed. Behind a proxy or offline? Fetch the tarball by hand and re-run with NIRVANA_ENGINE_TARBALL=/path/to/nirvana-os-engine.tar.gz" >&2
    exit 5
  fi
  if fetch "$URL.sha256" engine.tar.gz.sha256 2>/dev/null; then EXPECTED="$(cut -c1-64 < engine.tar.gz.sha256)"; fi
fi
# The checksum is required. Without one (or without a hasher) nothing is
# installed unless the person passed --allow-unverified.
unverified() {
  if [ -n "$UNVERIFIED_OK" ]; then echo "$1; installing anyway (--allow-unverified)." >&2; return 0; fi
  echo "$1. Nothing was installed. Re-run with --allow-unverified only if you trust this tarball." >&2
  exit 6
}
if [ -n "$EXPECTED" ]; then
  if command -v sha256sum >/dev/null 2>&1; then ACTUAL="$(sha256sum engine.tar.gz | cut -c1-64)"
  elif command -v shasum >/dev/null 2>&1; then ACTUAL="$(shasum -a 256 engine.tar.gz | cut -c1-64)"
  elif command -v openssl >/dev/null 2>&1; then ACTUAL="$(openssl dgst -sha256 -r engine.tar.gz | cut -c1-64)"
  else ACTUAL=""; fi
  if [ -z "$ACTUAL" ]; then
    unverified "No sha256 tool found (sha256sum, shasum or openssl); the checksum cannot be verified"
  elif [ "$ACTUAL" != "$EXPECTED" ]; then
    echo "Checksum mismatch: the engine tarball is not the one the release published." >&2
    echo "  expected $EXPECTED" >&2
    echo "  got      $ACTUAL" >&2
    echo "Nothing was installed. Download again, or verify the source." >&2
    exit 6
  else
    echo "Checksum verified (sha256 $EXPECTED)."
  fi
else
  unverified "No checksum found for this tarball"
fi
# Every path in the archive stays inside it: no absolute path, no "..".
BAD="$(tar -tzf engine.tar.gz | grep -E '^/|^[A-Za-z]:|(^|/)\.\.(/|$)' | head -1 || true)"
if [ -n "$BAD" ]; then
  echo "Refusing the engine tarball: it contains the path '$BAD', which would land outside the install folder." >&2
  exit 5
fi
mkdir -p src
tar -xzf engine.tar.gz -C src
ROOT="$WORK/src"
if [ ! -f "$ROOT/scripts/install.ts" ]; then
  # The release asset extracts flat; a source archive comes wrapped in one dir.
  for d in "$ROOT"/*/; do [ -f "${d}scripts/install.ts" ] && ROOT="${d%/}"; done
fi
[ -f "$ROOT/scripts/install.ts" ] || { echo "Invalid engine asset (no scripts/install.ts)." >&2; exit 5; }
if [ -n "$GUARD" ]; then
  NEW_VER="$(tr -d '[:space:]' < "$ROOT/skills/VERSION" 2>/dev/null || true)"
  if [ -n "$UPDATE" ]; then EQ=""; else EQ="--allow-equal"; fi
  if ! "$BUN" "$HELPER" may-replace "${NEW_VER:-unknown}" "$INSTALLED_VER" $EQ; then
    echo "The latest release (${NEW_VER:-unknown version}) is not newer than the installed engine ($INSTALLED_VER); nothing changed."
    echo "$PATH_LINE"
    exit 0
  fi
fi

# 8. The engine's own installer, run from HOME so its post-install index builds
# the GLOBAL registry (from inside a project it would anchor to <project>/.nirvana/).
cd "$HOME_DIR"
unset NIRVANA_PROJECT_ROOT
if ! "$BUN" "$ROOT/scripts/install.ts" --no-starter; then
  echo "The engine installer failed (see above)." >&2
  exit 7
fi

# 9. Work dirs left by interrupted runs, older than one hour.
find "${TMPDIR:-/tmp}" -maxdepth 1 -name 'nrv-engine-*' -type d -mmin +60 -exec rm -rf {} + 2>/dev/null || true

echo
echo "Nirvana-OS engine installed. New shells find nrv on PATH; for this one:"
echo "$PATH_LINE"
