//! The platform seam, in Rust. Each OS implements `Backend`; `lib.rs` picks the
//! right one at compile time via `#[cfg(target_os = ...)]`. Mirroring the TS
//! `ComputerDriver` interface one layer down keeps the two seams aligned and
//! means adding a platform never touches the napi surface.

use napi::{Error, Result, Status};

use crate::keys::Key;
use crate::types::*;

fn unsupported<T>(what: &str) -> Result<T> {
    Err(Error::new(
        Status::GenericFailure,
        format!("{what} is not supported on this platform/backend"),
    ))
}

pub trait Backend: Send {
    /// Specific backend name for real Linux backends ("linux-x11" | "linux-wayland").
    /// `None` keeps the generic OS-based naming in `ComputerCore::backend_name`.
    fn name(&self) -> Option<String> {
        None
    }

    fn capabilities(&self) -> Capabilities;
    fn permissions_status(&self) -> PermissionsStatus;

    // ── windows ──
    /// Enumerate on-screen windows, front-to-back. Default: unsupported → empty.
    fn list_windows(&self) -> Result<Vec<WindowInfo>> {
        Ok(Vec::new())
    }

    /// The frontmost (focused) window, or None when unavailable. Default: derive
    /// from `list_windows()` by picking the one flagged active.
    fn active_window(&self) -> Result<Option<WindowInfo>> {
        let list = self.list_windows()?;
        Ok(list.into_iter().find(|w| w.active))
    }

    // ── screen ──
    fn get_displays(&self) -> Result<Vec<Display>>;
    fn screen_size(&self) -> Result<Size>;
    fn screenshot(&self, opts: &ScreenshotOptions) -> Result<(u32, u32, Vec<u8>)>;
    fn pixel_color(&self, p: Point) -> Result<String>;

    // ── mouse ──
    fn mouse_position(&self) -> Result<Point>;
    fn move_mouse(&self, p: Point) -> Result<()>;
    fn mouse_button(&self, button: Button, down: bool) -> Result<()>;
    fn scroll(&self, dx: f64, dy: f64) -> Result<()>;

    /// Convenience click = down+up at the current position. Backends may override
    /// for a more faithful implementation; the default composes button events.
    fn click(&self, button: Button) -> Result<()> {
        self.mouse_button(button, true)?;
        self.mouse_button(button, false)
    }

    // ── keyboard ──
    /// Type a unicode string as text (not as key chords).
    fn type_text(&self, text: &str) -> Result<()>;
    /// Press+release a single resolved key.
    fn key(&self, key: Key, down: bool) -> Result<()>;

    fn press_key(&self, key: Key) -> Result<()> {
        self.key(key, true)?;
        self.key(key, false)
    }

    /// Press a chord: hold each key in order, then release in reverse.
    /// Brief pacing is intentional: CoreGraphics posts asynchronously, and an
    /// immediately-following text event can otherwise arrive while macOS still
    /// considers a modifier held (for example Cmd+A followed by uppercase M can
    /// be interpreted as Chrome's Cmd+Shift+M shortcut).
    fn hotkey(&self, keys: &[Key]) -> Result<()> {
        for k in keys {
            self.key(*k, true)?;
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        for k in keys.iter().rev() {
            self.key(*k, false)?;
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
        Ok(())
    }

    // ── key state ──
    /// Is `key` currently held down? `physical == true` queries the hardware
    /// (HID) state; `false` queries the logical/session state (includes synthetic
    /// input). Default: unsupported.
    fn key_state(&self, _key: Key, _physical: bool) -> Result<bool> {
        unsupported("keyState")
    }

    // ── clipboard (text) ──
    /// Current clipboard plain text, or `None` when it holds no text.
    fn clipboard_get_text(&self) -> Result<Option<String>> {
        unsupported("clipboardGetText")
    }

    fn clipboard_set_text(&self, _text: &str) -> Result<()> {
        unsupported("clipboardSetText")
    }

    /// Monotonic counter that changes whenever the clipboard contents change.
    fn clipboard_change_count(&self) -> Result<i64> {
        unsupported("clipboardChangeCount")
    }

    // ── audio ──
    /// Play a beep. `freq` (Hz) and `ms` may be ignored by backends that can't
    /// honour them (macOS plays the system alert sound).
    fn beep(&self, _freq: u32, _ms: u32) -> Result<()> {
        unsupported("beep")
    }
}
