#!/usr/bin/env bash
# Linux Wayland host end-to-end test (headless sway: GTK helper on Wayland, hook backend selection,
# XWayland fallback kill switch, portal + evdev error paths, mock GlobalShortcuts portal).
#   ./run.sh              build the image, run a private D-Bus + headless sway + e2e in Docker (native arch)
#   ./run.sh --no-docker  run directly on this machine (e.g. GitHub ubuntu-latest): apt-installs sway & co,
#                         uses the runner's rust + node. Needs sudo/root for apt (skip with SKIP_APT=1).
# Exits non-zero if any e2e check fails.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST_DIR="$(cd "$HERE/../../.." && pwd)"
PKGS_DIR="$(cd "$HOST_DIR/.." && pwd)"
IMAGE="${KNOWHOW_HOST_WAYLAND_E2E_IMAGE:-knowhow-host-wayland-e2e}"

if [ "${1:-}" = "--no-docker" ]; then
  if [ "${SKIP_APT:-0}" != "1" ]; then
    SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"
    $SUDO apt-get update -qq
    $SUDO apt-get install -y -qq --no-install-recommends sway foot wtype grim xwayland xterm xdotool x11-utils imagemagick wmctrl \
      dbus dbus-x11 libglib2.0-bin python3-dbus python3-gi procps \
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
  -v knowhow-host-wayland-e2e-target:/tmp/khhost-target \
  -e HOST_DIR=/src/knowhow-computer-host \
  -e GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:+/tmp/step-summary.md}" \
  "$IMAGE" bash /src/knowhow-computer-host/test/linux/wayland/inner.sh
