#!/usr/bin/env bash
# Runs the headless e2e. Expects the binaries already built (KNOWHOW_COMPUTER_HOST_BIN / _GUI_BIN or
# $CARGO_TARGET_DIR/release); builds them first when HEADLESS_BUILD=1 (CI / --no-docker).
set -euo pipefail
HOST_DIR="${HOST_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/tmp/khhost-target}"
if [ "${HEADLESS_BUILD:-0}" = "1" ]; then . "$HOST_DIR/test/linux/build-host.sh"; fi
unset DISPLAY WAYLAND_DISPLAY
cd "$HOST_DIR"
if ldconfig -p 2>/dev/null | grep -q 'libgtk-3.so.0'; then echo "(note: libgtk-3 IS installed here; the 'cannot load GTK' case is simulated by a fake helper)"; else echo "(libgtk-3 is not installed here)"; fi
exec node test/linux/headless-e2e.js
