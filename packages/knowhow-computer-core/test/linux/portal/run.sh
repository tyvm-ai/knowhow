#!/usr/bin/env bash
# Linux Portal (xdg-desktop-portal) end-to-end test (headless GNOME Shell).
#   ./run.sh              build the image, run headless GNOME + e2e in Docker (native arch: arm64 on Apple silicon)
#   ./run.sh --no-docker  run directly on this machine (e.g. GitHub ubuntu-latest): apt-installs gnome-shell/foot/
#                         wl-clipboard, uses the runner's rust + node. Needs sudo/root for apt (skip with SKIP_APT=1).
# Exits non-zero if any e2e check fails.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORE_DIR="$(cd "$HERE/../../.." && pwd)"
PKGS_DIR="$(cd "$CORE_DIR/.." && pwd)"
IMAGE="${KNOWHOW_PORTAL_E2E_IMAGE:-knowhow-portal-e2e}"

if [ "${1:-}" = "--no-docker" ]; then
  if [ "${SKIP_APT:-0}" != "1" ]; then
    SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"
    $SUDO apt-get update -qq
    $SUDO apt-get install -y -qq --no-install-recommends gnome-shell mutter xdg-desktop-portal xdg-desktop-portal-gnome pipewire wireplumber gsettings-desktop-schemas libglib2.0-bin dbus dbus-x11 python3-dbusmock python3-gi gir1.2-glib-2.0 procps foot wl-clipboard build-essential pkg-config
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
  -v knowhow-portal-e2e-cargo:/usr/local/cargo/registry \
  -v knowhow-portal-e2e-target:/tmp/khpt-target \
  -e CORE_DIR=/src/knowhow-computer-core \
  -e GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:+/tmp/step-summary.md}" \
  "$IMAGE" bash /src/knowhow-computer-core/test/linux/portal/inner.sh
