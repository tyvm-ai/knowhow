#!/usr/bin/env bash
# Shared by the Linux host e2e inner scripts: build the host (NO gtk feature: it must not link libgtk)
# and the GTK helper (--features gtk-helper) into $CARGO_TARGET_DIR, export the binary paths.
# Source it:  . build-host.sh   (needs HOST_DIR and CARGO_TARGET_DIR)
set -euo pipefail
echo "== building host + gui helper =="
( cd "$HOST_DIR" && cargo build --release --bin knowhow-computer-host && cargo build --release --features gtk-helper --bin knowhow-computer-gui )
export KNOWHOW_COMPUTER_HOST_BIN="$CARGO_TARGET_DIR/release/knowhow-computer-host"
export KNOWHOW_COMPUTER_GUI_BIN="$CARGO_TARGET_DIR/release/knowhow-computer-gui"
if ldd "$KNOWHOW_COMPUTER_HOST_BIN" | grep -qi 'libgtk\|libgdk\|libappindicator\|libayatana'; then
  echo "FAIL: the host binary links GTK (it must stay GTK-free so it starts on headless boxes)"; ldd "$KNOWHOW_COMPUTER_HOST_BIN"; exit 1
fi
echo "host binary is GTK-free (ldd ok)"
