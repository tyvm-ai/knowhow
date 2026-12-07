#!/usr/bin/env bash
# Headless host test: no display, no GUI helper, helper that cannot load GTK.
#   ./run.sh              Docker: build in the x11 image (GTK dev libs), run in a bare image WITHOUT GTK
#   ./run.sh --no-docker  build + run on this machine (needs rust + node; GTK dev libs for the helper build)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST_DIR="$(cd "$HERE/../../.." && pwd)"
PKGS_DIR="$(cd "$HOST_DIR/.." && pwd)"
if [ "${1:-}" = "--no-docker" ]; then
  export HEADLESS_BUILD=1 LANG=C.UTF-8 LC_ALL=C.UTF-8
  exec bash "$HERE/inner.sh"
fi
command -v docker >/dev/null || { echo "docker not found (use --no-docker)"; exit 1; }
BUILD_IMAGE="${KNOWHOW_HOST_X11_E2E_IMAGE:-knowhow-host-x11-e2e}"
RUN_IMAGE="${KNOWHOW_HOST_HEADLESS_E2E_IMAGE:-knowhow-host-headless-e2e}"
docker build -t "$BUILD_IMAGE" "$HERE/../x11"
docker build -t "$RUN_IMAGE" "$HERE"
# 1) build (host without gtk feature + helper with it) into the shared target volume
docker run --rm -v "$PKGS_DIR":/src -v knowhow-host-e2e-cargo:/usr/local/cargo/registry -v knowhow-host-e2e-target:/tmp/khhost-target \
  -e HOST_DIR=/src/knowhow-computer-host -e CARGO_TARGET_DIR=/tmp/khhost-target "$BUILD_IMAGE" \
  bash -c '. /src/knowhow-computer-host/test/linux/build-host.sh'
# 2) run in the GTK-less image
exec docker run --rm -v "$PKGS_DIR":/src -v knowhow-host-e2e-target:/tmp/khhost-target \
  -e HOST_DIR=/src/knowhow-computer-host -e CARGO_TARGET_DIR=/tmp/khhost-target \
  -e KNOWHOW_COMPUTER_HOST_BIN=/tmp/khhost-target/release/knowhow-computer-host \
  -e KNOWHOW_COMPUTER_GUI_BIN=/tmp/khhost-target/release/knowhow-computer-gui \
  -e GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:+/tmp/step-summary.md}" \
  "$RUN_IMAGE" bash /src/knowhow-computer-host/test/linux/headless/inner.sh
