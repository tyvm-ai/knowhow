#!/usr/bin/env bash
# Linux X11 host end-to-end test (GTK windows, tooltips, dialogs, hotkeys, kill switch).
#   ./run.sh              build the image, run Xvfb + openbox + e2e in Docker (native arch: arm64 on Apple silicon)
#   ./run.sh --no-docker  run directly on this machine (e.g. GitHub ubuntu-latest): apt-installs the X tools + GTK
#                         dev libs, uses the runner's rust + node. Needs sudo/root for apt (skip with SKIP_APT=1).
# Exits non-zero if any e2e check fails.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST_DIR="$(cd "$HERE/../../.." && pwd)"
PKGS_DIR="$(cd "$HOST_DIR/.." && pwd)"
IMAGE="${KNOWHOW_HOST_X11_E2E_IMAGE:-knowhow-host-x11-e2e}"

if [ "${1:-}" = "--no-docker" ]; then
  if [ "${SKIP_APT:-0}" != "1" ]; then
    SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"
    $SUDO apt-get update -qq
    $SUDO apt-get install -y -qq --no-install-recommends xvfb openbox xdotool x11-utils x11-apps imagemagick wmctrl procps \
      build-essential pkg-config libxkbcommon-dev libgtk-3-dev libayatana-appindicator3-dev libxdo-dev
  fi
  command -v cargo >/dev/null || { echo "cargo not found"; exit 1; }
  command -v node >/dev/null || { echo "node not found"; exit 1; }
  export LANG=C.UTF-8 LC_ALL=C.UTF-8
  exec bash "$HERE/inner.sh"
fi

command -v docker >/dev/null || { echo "docker not found (use --no-docker)"; exit 1; }
docker build -t "$IMAGE" "$HERE"
exec docker run --rm \
  -v "$PKGS_DIR":/src \
  -v knowhow-host-e2e-cargo:/usr/local/cargo/registry \
  -v knowhow-host-e2e-target:/tmp/khhost-target \
  -e HOST_DIR=/src/knowhow-computer-host \
  -e GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:+/tmp/step-summary.md}" \
  "$IMAGE" bash /src/knowhow-computer-host/test/linux/x11/inner.sh
