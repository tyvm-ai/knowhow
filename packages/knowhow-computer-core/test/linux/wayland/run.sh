#!/usr/bin/env bash
# Linux Wayland end-to-end test (headless sway).
#   ./run.sh              build the image, run headless sway + e2e in Docker (native arch: arm64 on Apple silicon)
#   ./run.sh --no-docker  run directly on this machine (e.g. GitHub ubuntu-latest): apt-installs sway/foot/
#                         wl-clipboard, uses the runner's rust + node. Needs sudo/root for apt (skip with SKIP_APT=1).
# Exits non-zero if any e2e check fails.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORE_DIR="$(cd "$HERE/../../.." && pwd)"
PKGS_DIR="$(cd "$CORE_DIR/.." && pwd)"
IMAGE="${KNOWHOW_WAYLAND_E2E_IMAGE:-knowhow-wayland-e2e}"

if [ "${1:-}" = "--no-docker" ]; then
  if [ "${SKIP_APT:-0}" != "1" ]; then
    SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"
    $SUDO apt-get update -qq
    $SUDO apt-get install -y -qq --no-install-recommends sway foot wl-clipboard dbus procps build-essential pkg-config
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
  -v knowhow-wayland-e2e-cargo:/usr/local/cargo/registry \
  -v knowhow-wayland-e2e-target:/tmp/khwl-target \
  -e CORE_DIR=/src/knowhow-computer-core \
  -e GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:+/tmp/step-summary.md}" \
  "$IMAGE" bash /src/knowhow-computer-core/test/linux/wayland/inner.sh
