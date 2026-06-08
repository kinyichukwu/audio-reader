#!/usr/bin/env bash
#
# Auditory Architect — macOS / Linux starter.
#
# Ensures a known-good Node is available (using the system one when it is a
# tested version, otherwise downloading a portable Node 20 LTS into ./.runtime
# — no admin rights, no global install), then hands off to scripts/launch.mjs
# which installs dependencies, starts both servers and opens the browser.
#
# Run it from a terminal with `./start.sh`, or just double-click Start-Mac.command.

set -euo pipefail
cd "$(dirname "$0")"

NODE_VERSION="20.18.1"        # LTS — matches what the project's CI tests against
RUNTIME_DIR=".runtime"
GOOD_MAJORS=" 18 20 22 "      # system Node majors we trust to install cleanly

say() { printf '\033[1;36m▶ %s\033[0m\n' "$1"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$1" >&2; exit 1; }

need_portable=1
if command -v node >/dev/null 2>&1; then
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  case "$GOOD_MAJORS" in *" $major "*) need_portable=0 ;; esac
  [ "$need_portable" -eq 1 ] && say "System Node $(node -v) is untested here — fetching a portable Node ${NODE_VERSION}."
fi

if [ "$need_portable" -eq 1 ]; then
  case "$(uname -s)" in
    Darwin) os="darwin" ;;
    Linux)  os="linux" ;;
    *) die "Unsupported OS. Please install Node ${NODE_VERSION}+ from https://nodejs.org and re-run." ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) arch="arm64" ;;
    x86_64|amd64)  arch="x64" ;;
    *) arch="x64" ;;
  esac

  pkg="node-v${NODE_VERSION}-${os}-${arch}"
  target="${RUNTIME_DIR}/${pkg}"

  if [ ! -x "${target}/bin/node" ]; then
    say "Downloading Node.js ${NODE_VERSION} (${os}-${arch}) — one-time, ~30MB…"
    mkdir -p "$RUNTIME_DIR"
    url="https://nodejs.org/dist/v${NODE_VERSION}/${pkg}.tar.gz"
    if command -v curl >/dev/null 2>&1; then
      curl -fL --progress-bar "$url" -o "${RUNTIME_DIR}/node.tar.gz"
    elif command -v wget >/dev/null 2>&1; then
      wget -q --show-progress -O "${RUNTIME_DIR}/node.tar.gz" "$url"
    else
      die "Neither curl nor wget is available to download Node. Install Node ${NODE_VERSION}+ from https://nodejs.org and re-run."
    fi
    tar -xzf "${RUNTIME_DIR}/node.tar.gz" -C "$RUNTIME_DIR"
    rm -f "${RUNTIME_DIR}/node.tar.gz"
  fi

  export PATH="$PWD/${target}/bin:$PATH"
fi

say "Using Node $(node -v)"
export AR_BOOTSTRAPPED=1   # tell launch.mjs not to re-bootstrap Node
exec node scripts/launch.mjs "$@"
