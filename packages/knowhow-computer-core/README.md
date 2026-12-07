# @tyvm/knowhow-computer-core

The Knowhow-owned, cross-platform **computer-use engine** (mouse / keyboard /
screen), built as a [`napi-rs`](https://napi.rs) native addon. This is the
**primary driver** for `@tyvm/knowhow-module-computer-use`.

We build and own this core ourselves rather than depending on `nut.js` (whose
upstream relicensed to a commercial model). The adapter pattern in the module
still stands — this is simply the **first and canonical adapter**, and the one we
can freely modify to fit Knowhow's needs (permissions, capture pipeline, key
vocabulary, Wayland, etc.).

## Status

| Platform      | Backend                          | State |
|---------------|----------------------------------|-------|
| macOS         | CoreGraphics (`CGEvent` / `CGDisplay`) | ✅ implemented & smoke-tested |
| Windows       | `SendInput` / BitBlt (`windows` crate) | 🚧 stub (Phase 1 follow-up) |
| Linux X11     | XTEST / GetImage / EWMH / selections (`x11rb`, pure Rust) | ✅ implemented; verified end-to-end under Xvfb + openbox (`test/linux/x11/run.sh`, 21 checks) |
| Linux Wayland | wlroots protocols (`wlr-screencopy`, `wlr-virtual-pointer`, `virtual-keyboard`, `wlr-foreign-toplevel`, `wlr-data-control`), pure Rust (`wayland-client`) | ✅ implemented for wlroots compositors (sway…); verified under headless sway (`test/linux/wayland/run.sh`, 21 checks). GNOME/KDE: see the portal backend below |
| Linux portal  | `xdg-desktop-portal` RemoteDesktop + Clipboard + Screenshot over D-Bus (`zbus`, pure Rust, no libpipewire) | ✅ implemented for GNOME/KDE Wayland; verified under headless GNOME Shell (`test/linux/portal/run.sh`); KDE untested |

Unsupported platforms compile to a `StubBackend` that reports zero capabilities,
so the TS layer cleanly falls back to the CLI-adapter driver instead of crashing.

## Architecture

```
JS/TS  ──►  ComputerCore (#[napi] class, src/lib.rs)
                 │  narrow, OpenAI-style verb surface
                 ▼
            Backend trait (src/backend.rs)   ← the platform seam, in Rust
                 │
   ┌─────────────┼──────────────┬──────────────┐
   ▼             ▼              ▼              ▼
 macos.rs   windows.rs     linux_x11.rs    linux_wayland/      (Linux: picked at runtime, see below)
```

- `src/types.rs` — shared `#[napi(object)]` types (Point/Size/Region/Display/
  Capabilities/PermissionsStatus/RawImage). One vocabulary for the napi surface
  and every backend.
- `src/keys.rs` — the unified key vocabulary (`Key` enum + string parser with
  aliases like `ctrl`/`cmd`/`esc`). Each backend maps `Key` → native keycode.
- `src/backend.rs` — the `Backend` trait with sensible default `click`/`hotkey`
  compositions.
- `src/platform/` — per-OS backends + compile-time selection in `mod.rs`.

Screenshots return **raw RGBA8** (`RawImage`) — the TS layer (`ComputerService`
+ `sharp`) handles PNG/JPEG encoding, scaling, and cropping so the native core
stays small and codec-free.

## Build

Requires the Rust toolchain (stable) and `@napi-rs/cli`.

```bash
npm install
npm run build          # release build -> knowhow-computer-core.<triple>.node + index.js/.d.ts
npm run build:debug    # faster, unoptimized
node test/smoke.js     # read-only smoke test (safe: no synthetic input)
```

## JS API

```ts
import { ComputerCore } from "@tyvm/knowhow-computer-core";

const core = new ComputerCore();
core.capabilities();          // { input, capture, windows, reason? }
core.permissionsStatus();     // { platform, inputOk, captureOk, fix? }

core.screenSize();            // { width, height }
core.getDisplays();           // Display[]
const img = core.screenshot();// { width, height, data: Buffer(RGBA) }
core.pixelColor(x, y);        // "#RRGGBB"

core.moveMouse(x, y);
core.click("left");           // "left" | "right" | "middle"
core.mouseButton("left", true /* down */);
core.scroll(dx, dy);

core.typeText("hello");
core.pressKey("enter");
core.hotkey(["control", "c"]);
```

## Linux backend selection and X11 notes

On Linux the backend is chosen **at runtime** (`create_linux_backend()` in `src/platform/mod.rs`):

1. `KNOWHOW_COMPUTER_BACKEND=x11 | wayland | portal | stub` forces a backend (`stub` = capabilities all false).
2. `WAYLAND_DISPLAY` set → wlroots Wayland backend (`linux_wayland`: screencopy v3, virtual-pointer v2,
   virtual-keyboard v1, foreign-toplevel v3, data-control v2, xdg-output v3 — all implemented by Hyprland
   (Omarchy), sway, niri, river, labwc, Wayfire; only sway is CI-tested); if its protocols are missing (GNOME/KDE) → the **portal** backend if `org.freedesktop.portal.Desktop` is on the session bus and exposes RemoteDesktop; if that fails too and `DISPLAY` is set, X11/XWayland is used and `capabilities().reason` records why,
3. otherwise `DISPLAY` set → X11 backend (`linux_x11::X11Backend`),
4. otherwise a stub whose `capabilities().reason` says `no DISPLAY or WAYLAND_DISPLAY`.

If the X server can't be reached the stub's reason carries the connection error. `backendName()` returns
`"linux-x11"` for the X11 backend.

**X11 backend** (`src/platform/linux_x11.rs`, no libX11 link dependency, so the `.node` loads on any glibc box):

- input: XTEST. `typeText` types characters that are not in the layout by temporarily binding a spare keycode
  (xdotool-style); `key()` adds Shift automatically for shifted symbols; scroll uses buttons 4-7.
- capture: `GetImage` on the root window (any 16/24/30/32 bpp TrueColor visual), displays from RandR monitors.
- windows: EWMH (`_NET_CLIENT_LIST_STACKING`, `_NET_ACTIVE_WINDOW`, `_NET_WM_NAME`, `_NET_WM_PID`,
  `_NET_FRAME_EXTENTS`); bounds include the WM frame. Needs an EWMH window manager for `active`; without one it
  falls back to top-level windows + input focus.
- clipboard: CLIPBOARD selection owned by a hidden window + background thread (UTF8_STRING/STRING/TARGETS);
  `clipboardChangeCount` counts our sets and foreign owner changes (XFIXES).
- `keyState(name, physical)`: X has one server-side key state, so `physical` and logical are the same.
- `beep`: X bell (frequency/duration ignored).

Limitations: no INCR (large) clipboard transfers, scale factor is always 1 (no HiDPI scaling),
multi-monitor capture is per-monitor/region on the root window, no `PRIMARY` selection.

Test it (Docker, works on Apple silicon and x86): `test/linux/x11/run.sh`; on a CI runner without Docker:
`test/linux/x11/run.sh --no-docker`. It builds the addon, starts Xvfb + openbox and runs `test/linux/e2e.js`
(exit code != 0 on any failure).

**Portal backend** (`src/platform/linux_portal.rs`, `backendName()` = `"linux-portal"`) for GNOME / KDE Wayland:

- `try_new()` only probes the session bus (cheap, never shows a dialog). The portal session is created lazily on
  the first input/capture/clipboard call; that is when the user sees the "Remote Desktop" consent dialog.
  Wait time: `KNOWHOW_PORTAL_CONSENT_TIMEOUT_MS` (default 120000). On timeout the error says it is waiting for the
  user to approve remote desktop in the portal dialog.
- Consent is remembered: the `restore_token` (persist mode 2) is stored in
  `$XDG_CONFIG_HOME/knowhow/computer-portal.json` (fallback `~/.config/knowhow/computer-portal.json`) and reused, so
  later runs don't prompt. Delete the file to re-prompt. `permissionsStatus()` reports ok when a session is live or the
  token file exists.
- input: RemoteDesktop `NotifyPointerMotionAbsolute` / `Button` / `Axis*`, `NotifyKeyboardKeysym` (shared keysym
  tables with X11). `mousePosition()` returns the last position we set (portals cannot read the pointer).
  Keysyms outside the compositor's active keymap (e.g. non-Latin text) are NOT typed reliably on GNOME.
- capture: the **Screenshot portal** (PNG file decoded with the `image` crate), not a PipeWire ScreenCast stream.
  Trade-off: no libpipewire dependency (the `.node` still loads anywhere) and simple, but each capture is slower
  (a file round trip, ~100s of ms) and GNOME asks once to "Allow Applications to Take Screenshots" (remembered in the
  permission store). A PipeWire ScreenCast path (faster, frame streaming) was not implemented.
- clipboard: `org.freedesktop.portal.Clipboard` (needs portal >= 1.19 and a backend that implements it; otherwise
  `capabilities().clipboard` is false with a reason). `clipboardChangeCount` counts selection owner changes.
- `beep`: BEL to `/dev/tty`.

| Feature | GNOME | KDE |
|---|---|---|
| mouse, keyboard, scroll, screenshot, displays | ✅ | ✅ (untested) |
| clipboard | ✅ (portal >= 1.19) | ✅ if the portal backend implements Clipboard |
| `listWindows` / `activeWindow` | ❌ unsupported (no protocol; `capabilities().windows` false) | ❌ TODO: could be done via KWin scripting (`org.kde.KWin /Scripting`) |
| `keyState` | ❌ unsupported | ❌ unsupported |

Test it: `test/linux/portal/run.sh` (Docker) or `--no-docker` on an Ubuntu 24.04 runner. It starts a headless
GNOME Shell (mocked logind, `--unsafe-mode`), pre-seeds the Screenshot permission in the permission store and runs
`consent.py`, which drives the GNOME consent dialog with the pointer through Mutter's RemoteDesktop API (no
keyboard, no `NotifyPointer` from the app under test), then runs `test/linux/e2e.js` (unsupported features are
skipped according to `capabilities()`). Set `KNOWHOW_PORTAL_CONSENT=manual` to click Allow yourself. The portal
dialog times out after ~25 s, so consent must be answered promptly.

## macOS permissions

The core needs the host process (Terminal / node / packaged app) to hold:

- **Accessibility** — System Settings → Privacy & Security → Accessibility (input)
- **Screen Recording** — System Settings → Privacy & Security → Screen Recording (capture)

`permissionsStatus()` reports which are missing and returns a `fix` string so
`knowhow computer doctor` can guide the user.

## Releasing computer-core / computer-host

The shipped `.node` addons and host executables are built locally (there is no CI publish), so
`npm publish` is guarded against stale or missing binaries.

1. **Bump versions**: `package.json` *and* `Cargo.toml` (+ `Cargo.lock`) of the package must match.
   The guard fails on a mismatch.
2. **Build every platform** from an Apple Silicon Mac (needs rustup, docker, npx):
   `scripts/build-computer-native.sh` (or `scripts/build-computer-native.sh linux-x64 win32-x64` for a subset).
   Each target's sha256 and a hash of the build inputs (`src/`, `Cargo.toml`, `Cargo.lock`, `build.rs`,
   host `assets/`) are recorded in `native-manifest.json` in each package (committed, shipped in the tarball).
3. **Check**: `npm run check:computer-native` from the repo root (also runs automatically as
   `prepublishOnly` in both packages). It lists exactly which targets are missing/stale and the rebuild command.
4. **Cross-platform CI (manual)**: `gh workflow run computer-native.yml` runs X11, Wayland, Windows (Notepad e2e)
   and macOS jobs, and builds all platforms' artifacts. To publish CI-built binaries instead of local ones:
   `scripts/fetch-computer-native-artifacts.sh <run-id>` (the CI checkout must equal your working tree, otherwise
   the check reports them as stale).
5. **Publish**: `npm run release:publish` (or `npm publish` in the package dir).

Escape hatch (not recommended, prints a loud warning): `KNOWHOW_SKIP_NATIVE_CHECK=1 npm publish`.
