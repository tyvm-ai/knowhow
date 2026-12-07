#!/usr/bin/env bash
# Runs INSIDE the e2e environment (docker image or a prepared CI runner):
# build host + gui helper, start Xvfb + openbox, run test/linux/x11-e2e.js. Exits non-zero on failure.
# Env: HOST_DIR (default: repo's knowhow-computer-host), CARGO_TARGET_DIR, XVFB_SCREEN (default 1280x800x24),
#      E2E_OUT (screenshot dir)
set -euo pipefail
HOST_DIR="${HOST_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/tmp/khhost-target}"
. "$HOST_DIR/test/linux/build-host.sh"

echo "== starting Xvfb + openbox =="
export DISPLAY="${DISPLAY:-:99}"
unset WAYLAND_DISPLAY
Xvfb "$DISPLAY" -screen 0 "${XVFB_SCREEN:-1280x800x24}" -nolisten tcp >/tmp/xvfb.log 2>&1 &
XVFB_PID=$!
cleanup() { kill "${WM_PID:-}" "$XVFB_PID" 2>/dev/null || true; }
trap cleanup EXIT
for i in $(seq 1 50); do xdpyinfo >/dev/null 2>&1 && break; sleep 0.2; done
xdpyinfo >/dev/null 2>&1 || { echo "Xvfb failed to start"; cat /tmp/xvfb.log; exit 1; }
openbox >/tmp/openbox.log 2>&1 &
WM_PID=$!
sleep 1
xprop -root _NET_SUPPORTING_WM_CHECK >/dev/null 2>&1 || echo "warning: no EWMH window manager detected"

echo "== running host x11 e2e =="
cd "$HOST_DIR"
set +e
E2E_OUT="${E2E_OUT:-/tmp/khhost-shots}" node test/linux/x11-e2e.js
RC=$?
set -e
echo "x11 e2e exit code: $RC"
exit $RC
