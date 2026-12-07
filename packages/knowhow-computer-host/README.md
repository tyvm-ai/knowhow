# knowhow-computer-host

Resident per-user host for knowhow computer-use automations: global kill switch
(`Ctrl+Alt+Esc`), one keyboard hook for all automations' hotkeys, a worker
process supervisor, a local IPC server and a tray / menu-bar icon.

```bash
cargo build --release
./target/release/knowhow-computer-host                 # detach, tray + IPC
./target/release/knowhow-computer-host --foreground    # stay attached
./target/release/knowhow-computer-host --no-tray       # headless
./target/release/knowhow-computer-host --print-keys    # print key names as pressed
# --node <exe> --runner <worker.js>: how approved automations are spawned (the CLI passes these)
cargo test
```

Config: `~/.knowhow/computer.json` → `{ "killSwitch": "ctrl+alt+esc" }`.
Protocol: see [PROTOCOL.md](./PROTOCOL.md).
macOS needs Accessibility + Input Monitoring for the binary (or its terminal).

## Linux

`cargo build --release` builds the host (no GTK dependency; it starts on headless
servers). The GUI + tray are a separate GTK3 helper binary:
`cargo build --release --features gtk-helper --bin knowhow-computer-gui`
(needs `libgtk-3-dev libayatana-appindicator3-dev libxdo-dev pkg-config`). The host
spawns it next to itself (`KNOWHOW_COMPUTER_GUI_BIN` overrides; `index.js` exports
`guiHelperPath()`), and falls back to no GUI/tray with a log line when there is no
display, no helper or no GTK. Global hotkeys / kill switch: XRecord on X11; on Wayland
the GlobalShortcuts portal, then evdev, then XWayland (`KNOWHOW_HOOK_BACKEND` forces
one). Details, limits and the helper protocol: PROTOCOL.md → "Linux".
Tests (Docker, or `--no-docker` on a runner): `test/linux/{x11,headless,wayland}/run.sh`.

Runtime packages (end users; the host itself runs without them, minus GUI/tray):
Debian/Ubuntu `sudo apt install libgtk-3-0 libayatana-appindicator3-1 zenity`,
Fedora `sudo dnf install gtk3 libayatana-appindicator-gtk3 zenity`,
Arch/Omarchy `sudo pacman -S gtk3 libayatana-appindicator zenity`. Whatever fails is
reported in `status` as `guiError` (no display / helper / GTK), `trayError`
(AppIndicator missing or no tray host) and `hookError` (no portal and no `input`
group), each with a fix hint; the CLI prints them on `computer host start`,
`run-automation` and `doctor`. The desktop compatibility table (X11, Hyprland/
Omarchy and other wlroots compositors, GNOME, KDE, COSMIC) is in the
[computer-use README → Linux](../knowhow-module-computer-use/README.md#linux).

## Security (local connection hardening)

The host only starts **approved** automations (`start {automationPath, args?}`:
path-based approval store `~/.knowhow/computer-use/approvals.json` (canonical path;
native dialog "Allow once / Always allow / Deny" for unknown paths; no content
hashing — see PROTOCOL.md; no client-supplied argv), an append-only audit log
`~/.knowhow/computer-use/audit.log`), authenticates control
clients (`~/.knowhow/computer-use/host.token`, rotated each start) and workers
(per-worker `KNOWHOW_CU_WORKER_TOKEN`), checks the unix peer uid, restricts the
Windows pipe, keeps its files 0600, and the kill switch is a **latch** that blocks
new starts until explicitly re-armed. Details and limits: PROTOCOL.md →
"Kill switch" and "Local connection security". `KNOWHOW_CU_NO_UI=1` denies every
dialog (headless / tests).
