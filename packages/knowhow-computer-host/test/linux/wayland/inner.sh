#!/usr/bin/env bash
# Runs INSIDE the e2e environment (docker image or a prepared CI runner):
# build host + gui helper, start a private D-Bus session + headless sway (+ XWayland), run test/linux/wayland-e2e.js.
# Env: HOST_DIR (default: repo's knowhow-computer-host), CARGO_TARGET_DIR, E2E_OUT (screenshot dir)
set -euo pipefail
HOST_DIR="${HOST_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/tmp/khhost-target}"
# One private session bus for the whole run (the portal scenarios need a bus; sway/GTK are happier with one too).
if [ -z "${KH_IN_DBUS:-}" ]; then
  export KH_IN_DBUS=1
  exec dbus-run-session -- bash "${BASH_SOURCE[0]}" "$@"
fi
. "$HOST_DIR/test/linux/build-host.sh"

echo "== starting headless sway =="
export XDG_RUNTIME_DIR="$(mktemp -d /tmp/khhw-xdg-XXXXXX)"
chmod 700 "$XDG_RUNTIME_DIR"
export WLR_BACKENDS=headless WLR_LIBINPUT_NO_DEVICES=1 WLR_RENDERER=pixman WLR_RENDERER_ALLOW_SOFTWARE=1
export WLR_HEADLESS_OUTPUTS="${WLR_HEADLESS_OUTPUTS:-1}"
export XDG_CURRENT_DESKTOP=sway XDG_SESSION_TYPE=wayland
export SWAYSOCK="$XDG_RUNTIME_DIR/sway-ipc.sock"
unset WAYLAND_DISPLAY DISPLAY
sway --unsupported-gpu -c "$HOST_DIR/test/linux/wayland/sway.conf" >/tmp/khhw-sway.log 2>&1 &
SWAY_PID=$!
cleanup() { kill "$SWAY_PID" 2>/dev/null || true; rm -rf "$XDG_RUNTIME_DIR"; }
trap cleanup EXIT
SOCK=""
for i in $(seq 1 100); do
  SOCK="$(find "$XDG_RUNTIME_DIR" -maxdepth 1 -name 'wayland-*' -type s 2>/dev/null | head -1)"
  [ -n "$SOCK" ] && [ -S "$SWAYSOCK" ] && break
  sleep 0.2
done
export WAYLAND_DISPLAY="$(basename "${SOCK:-wayland-1}")"
echo "WAYLAND_DISPLAY=$WAYLAND_DISPLAY"
if ! swaymsg -t get_outputs >/dev/null 2>&1; then echo "sway failed to start"; cat /tmp/khhw-sway.log; exit 1; fi
# sway opens the XWayland socket lazily (/tmp/.X11-unix/X<n>) and starts the server on the first X client.
XS="$(ls -t /tmp/.X11-unix/ 2>/dev/null | grep '^X[0-9]' | head -1 || true)"
export KH_XWAYLAND_DISPLAY="${XS:+:${XS#X}}"
echo "XWayland DISPLAY=${KH_XWAYLAND_DISPLAY:-<none>}"

echo "== running host wayland e2e =="
cd "$HOST_DIR"
set +e
E2E_OUT="${E2E_OUT:-/tmp/khhost-shots-wl}" node test/linux/wayland-e2e.js
RC=$?
set -e
echo "wayland e2e exit code: $RC"
if [ "$RC" -ne 0 ]; then echo "--- sway log ---"; tail -30 /tmp/khhw-sway.log; fi
exit $RC
