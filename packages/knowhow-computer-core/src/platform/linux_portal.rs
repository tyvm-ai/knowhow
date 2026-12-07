//! Linux xdg-desktop-portal backend: GNOME (mutter) / KDE (KWin) Wayland sessions, which do not
//! expose the wlroots virtual-pointer / screencopy protocols.
//!
//! * input     — `org.freedesktop.portal.RemoteDesktop` (`NotifyPointer*`, `NotifyKeyboardKeysym`)
//! * displays  — ScreenCast stream properties (position/size) of the same session
//! * capture   — `org.freedesktop.portal.Screenshot` (non-interactive, PNG file URI). The
//!               ScreenCast/PipeWire frame path was deliberately not implemented: it needs libpipewire
//!               (dlopen + hand-written FFI) and the `.node` must load without it. Trade-off: each
//!               capture is a full-screen PNG round trip through the compositor (slower), and some
//!               portals ask once for screenshot permission.
//! * clipboard — `org.freedesktop.portal.Clipboard` (needs portal >= 1.19 and a session that
//!               requested it); `clipboard_change_count` counts `SelectionOwnerChanged` signals
//! * windows   — not available through any portal (GNOME): reported via `capabilities()`
//!
//! The session (and therefore the consent dialog) is created lazily on first use; `try_new()` only
//! probes the bus. The returned `restore_token` is stored in `computer-portal.json`.

use std::sync::Mutex;

use napi::{Error, Result, Status};
use zbus::blocking::Connection;
use zbus::zvariant::Value;

use crate::backend::Backend;
use crate::keys::Key;
use crate::platform::linux_x11::{downscale, key_keysyms};
use crate::types::*;

mod rpc;
mod session;
mod token;

use rpc::*;
use session::{map_point, Session};

const BTN_LEFT: i32 = 0x110;
const BTN_RIGHT: i32 = 0x111;
const BTN_MIDDLE: i32 = 0x112;

fn invalid(msg: impl Into<String>) -> Error {
    Error::new(Status::InvalidArg, msg.into())
}

pub struct PortalBackend {
    conn: Connection,
    session: Mutex<Option<Session>>,
    last_pos: Mutex<Point>,
    has_clipboard: bool,
    desktop: String,
}

impl PortalBackend {
    /// Cheap probe: session bus + `org.freedesktop.portal.Desktop` exposing RemoteDesktop.
    /// Never creates a session, so it never shows the consent dialog.
    pub fn try_new() -> std::result::Result<Self, String> {
        let conn = Connection::session().map_err(|e| format!("no D-Bus session bus: {e}"))?;
        let v = get_u32_prop(&conn, "org.freedesktop.portal.RemoteDesktop", "version")
            .map_err(|e| format!("xdg-desktop-portal RemoteDesktop unavailable: {e}"))?;
        if v == 0 {
            return Err("xdg-desktop-portal RemoteDesktop reports version 0".into());
        }
        let has_clipboard = get_u32_prop(&conn, session::CB, "version").is_ok();
        let desktop = std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default();
        Ok(PortalBackend {
            conn,
            session: Mutex::new(None),
            last_pos: Mutex::new(Point { x: 0.0, y: 0.0 }),
            has_clipboard,
            desktop,
        })
    }

    /// Run `f` with a live session, (re)creating it if needed (consent may be requested here).
    fn with_session<T>(&self, f: impl FnOnce(&Session) -> Result<T>) -> Result<T> {
        let mut g = self.session.lock().unwrap_or_else(|e| e.into_inner());
        if g.as_ref().map(|s| !s.alive()).unwrap_or(true) {
            if let Some(old) = g.take() {
                session::close_session(&old.conn, &old.path);
            }
            *g = Some(Session::create(&self.conn)?);
        }
        let s = g.as_ref().ok_or_else(|| err("no portal session"))?;
        match f(s) {
            Err(e) if !s.alive() => Err(err(format!("portal session was closed: {e}"))),
            Err(e) => {
                // A crashed/restarted portal never emits Session.Closed: treat these errors as a
                // dead session so the next call re-creates it (the restore token avoids a prompt).
                let m = e.to_string();
                if m.contains("Invalid session") || m.contains("recipient disconnected") || m.contains("NoReply") {
                    s.shared.closed.store(true, std::sync::atomic::Ordering::SeqCst);
                }
                Err(e)
            }
            r => r,
        }
    }

    fn streams(&self) -> Result<Vec<session::Stream>> {
        self.with_session(|s| Ok(s.streams.clone()))
    }

    /// Non-interactive Screenshot portal → decoded RGBA at logical-layout resolution.
    fn grab_full(&self, layout: (i32, i32, i32, i32)) -> Result<(u32, u32, Vec<u8>)> {
        let tok = new_token("khshot");
        let mut o = opts(&tok);
        o.insert("interactive".into(), Value::from(false));
        let res = request(
            &self.conn,
            "org.freedesktop.portal.Screenshot",
            "Screenshot",
            &tok,
            (String::new(), o),
            std::time::Duration::from_secs(30),
            "waiting for the user to allow screenshots in the portal dialog",
        )?;
        let uri = res
            .get("uri")
            .and_then(|v| session::val_str(v))
            .ok_or_else(|| err("Screenshot portal returned no uri"))?;
        let path = uri_to_path(&uri).ok_or_else(|| err(format!("unsupported screenshot uri {uri}")))?;
        let bytes = std::fs::read(&path).map_err(|e| err(format!("reading screenshot {path}: {e}")));
        let _ = std::fs::remove_file(&path);
        let img = image::load_from_memory_with_format(&bytes?, image::ImageFormat::Png)
            .map_err(|e| err(format!("decoding screenshot: {e}")))?
            .to_rgba8();
        let (iw, ih) = (img.width(), img.height());
        let (_, _, lw, lh) = layout;
        let mut rgba = img.into_raw();
        let (mut w, mut h) = (iw, ih);
        // HiDPI: the PNG is in physical pixels; all other API coordinates are logical.
        if lw > 0 && lh > 0 && (iw > lw as u32 || ih > lh as u32) {
            rgba = downscale(&rgba, iw, ih, lw as u32, lh as u32);
            w = lw as u32;
            h = lh as u32;
        }
        Ok((w, h, rgba))
    }

    fn layout(streams: &[session::Stream]) -> (i32, i32, i32, i32) {
        let x0 = streams.iter().map(|s| s.x).min().unwrap_or(0);
        let y0 = streams.iter().map(|s| s.y).min().unwrap_or(0);
        let x1 = streams.iter().map(|s| s.x + s.w).max().unwrap_or(0);
        let y1 = streams.iter().map(|s| s.y + s.h).max().unwrap_or(0);
        (x0, y0, x1 - x0, y1 - y0)
    }

    fn capture_rect(&self, x: i32, y: i32, w: i32, h: i32) -> Result<Vec<u8>> {
        let streams = self.streams()?;
        let lay = Self::layout(&streams);
        let (fw, fh, full) = self.grab_full(lay)?;
        let mut out = Vec::with_capacity((w * h * 4) as usize);
        for row in 0..h {
            let sy = y + row - lay.1;
            for col in 0..w {
                let sx = x + col - lay.0;
                if sx >= 0 && sy >= 0 && (sx as u32) < fw && (sy as u32) < fh {
                    let i = ((sy as u32 * fw + sx as u32) * 4) as usize;
                    out.extend_from_slice(&full[i..i + 4]);
                } else {
                    out.extend_from_slice(&[0, 0, 0, 255]);
                }
            }
        }
        Ok(out)
    }
}

fn uri_to_path(uri: &str) -> Option<String> {
    let rest = uri.strip_prefix("file://")?;
    let rest = rest.strip_prefix("localhost").unwrap_or(rest);
    let b = rest.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() + 0 {
            let h = std::str::from_utf8(&b[i + 1..i + 3]).ok()?;
            out.push(u8::from_str_radix(h, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}


fn is_gnome(desktop: &str) -> bool {
    desktop.to_ascii_uppercase().contains("GNOME")
}

impl Backend for PortalBackend {
    fn name(&self) -> Option<String> {
        Some("linux-portal".to_string())
    }

    fn capabilities(&self) -> Capabilities {
        let mut reasons = vec![
            "xdg-desktop-portal: first use asks the user to approve remote desktop (approval is remembered via a restore token)".to_string(),
        ];
        if is_gnome(&self.desktop) || self.desktop.is_empty() {
            reasons.push("window list unavailable via portal (GNOME)".to_string());
        } else {
            reasons.push("window list not implemented for this desktop via portal (KDE KWin scripting is a TODO)".to_string());
        }
        reasons.push("key state unavailable via portal".to_string());
        if !self.has_clipboard {
            reasons.push("portal Clipboard interface missing (needs xdg-desktop-portal >= 1.19)".to_string());
        }
        Capabilities {
            input: true,
            capture: true,
            windows: false,
            clipboard: Some(self.has_clipboard),
            key_state: Some(false),
            reason: Some(reasons.join("; ")),
        }
    }

    fn permissions_status(&self) -> PermissionsStatus {
        // Consent is only known after the first session: report what we can without prompting.
        let live = self
            .session
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|s| s.alive())
            .unwrap_or(false);
        let stored = token::load().is_some();
        let ok = live || stored;
        PermissionsStatus {
            platform: "linux-portal".into(),
            input_ok: ok,
            capture_ok: ok,
            fix: if ok {
                None
            } else {
                Some(
                    "Approve the \"Remote Desktop\" request that the desktop shows on first use \
                     (set KNOWHOW_PORTAL_CONSENT_TIMEOUT_MS to wait longer)."
                        .to_string(),
                )
            },
        }
    }

    fn get_displays(&self) -> Result<Vec<Display>> {
        let streams = self.streams()?;
        // The stream at the layout origin is treated as primary (portals do not say).
        let (lx, ly, _, _) = Self::layout(&streams);
        let primary = streams.iter().position(|s| s.x == lx && s.y == ly).unwrap_or(0);
        Ok(streams
            .iter()
            .enumerate()
            .map(|(i, s)| Display {
                id: s.node_id as f64,
                x: s.x as f64,
                y: s.y as f64,
                width: s.w as f64,
                height: s.h as f64,
                scale_factor: 1.0,
                primary: i == primary,
            })
            .collect())
    }

    fn screen_size(&self) -> Result<Size> {
        let (_, _, w, h) = Self::layout(&self.streams()?);
        Ok(Size { width: w as f64, height: h as f64 })
    }

    fn screenshot(&self, opts: &ScreenshotOptions) -> Result<(u32, u32, Vec<u8>)> {
        let scale = opts.scale.unwrap_or(1.0);
        if !scale.is_finite() || scale <= 0.0 || scale > 1.0 {
            return Err(invalid("capture scale must be finite and in (0, 1]"));
        }
        let (x, y, w, h) = if let Some(r) = opts.region {
            if !r.x.is_finite()
                || !r.y.is_finite()
                || !r.width.is_finite()
                || !r.height.is_finite()
                || r.width <= 0.0
                || r.height <= 0.0
            {
                return Err(invalid("capture region must be finite and non-empty"));
            }
            (
                r.x.round() as i32,
                r.y.round() as i32,
                (r.width.round() as i32).max(1),
                (r.height.round() as i32).max(1),
            )
        } else {
            let ds = self.get_displays()?;
            let d = opts
                .display_id
                .and_then(|id| ds.iter().find(|d| d.id == id))
                .or_else(|| ds.iter().find(|d| d.primary))
                .or(ds.first())
                .ok_or_else(|| err("no outputs"))?;
            (d.x as i32, d.y as i32, d.width as i32, d.height as i32)
        };
        let rgba = self.capture_rect(x, y, w, h)?;
        let (ow, oh) = (w as u32, h as u32);
        if scale < 1.0 {
            let nw = ((ow as f64 * scale).round() as u32).max(1);
            let nh = ((oh as f64 * scale).round() as u32).max(1);
            return Ok((nw, nh, downscale(&rgba, ow, oh, nw, nh)));
        }
        Ok((ow, oh, rgba))
    }

    fn pixel_color(&self, p: Point) -> Result<String> {
        if !p.x.is_finite() || !p.y.is_finite() {
            return Err(invalid("pixel out of bounds"));
        }
        let (px, py) = (p.x.floor() as i32, p.y.floor() as i32);
        let inside = self
            .streams()?
            .iter()
            .any(|s| px >= s.x && py >= s.y && px < s.x + s.w && py < s.y + s.h);
        if !inside {
            return Err(invalid("pixel out of bounds"));
        }
        let data = self.capture_rect(px, py, 1, 1)?;
        Ok(format!("#{:02X}{:02X}{:02X}", data[0], data[1], data[2]))
    }

    fn mouse_position(&self) -> Result<Point> {
        // Portals cannot query the global pointer: report the last position we set.
        Ok(*self.last_pos.lock().unwrap_or_else(|e| e.into_inner()))
    }

    fn move_mouse(&self, p: Point) -> Result<()> {
        if !p.x.is_finite() || !p.y.is_finite() {
            return Err(invalid("mouse position must be finite"));
        }
        let pos = self.with_session(|s| {
            let (st, rx, ry) = map_point(&s.streams, p.x.round(), p.y.round())
                .ok_or_else(|| err("portal session has no monitor streams"))?;
            s.pointer_motion_abs(st.node_id, rx, ry)?;
            Ok(Point { x: st.x as f64 + rx, y: st.y as f64 + ry })
        })?;
        *self.last_pos.lock().unwrap_or_else(|e| e.into_inner()) = pos;
        Ok(())
    }

    fn mouse_button(&self, button: Button, down: bool) -> Result<()> {
        let code = match button {
            Button::Left => BTN_LEFT,
            Button::Right => BTN_RIGHT,
            Button::Middle => BTN_MIDDLE,
        };
        self.with_session(|s| s.pointer_button(code, down))
    }

    fn scroll(&self, dx: f64, dy: f64) -> Result<()> {
        if !dx.is_finite() || !dy.is_finite() {
            return Err(invalid("scroll amounts must be finite"));
        }
        // Convention: positive dy scrolls up, positive dx scrolls left. Portal: positive = down/right.
        let steps = |v: f64| -> i32 {
            let n = v.round() as i32;
            if n == 0 { if v > 0.0 { 1 } else { -1 } } else { n }
        };
        self.with_session(|s| {
            if dy != 0.0 {
                s.pointer_axis_discrete(session::AXIS_VERTICAL, steps(-dy))?;
            }
            if dx != 0.0 {
                s.pointer_axis_discrete(session::AXIS_HORIZONTAL, steps(-dx))?;
            }
            Ok(())
        })
    }

    fn type_text(&self, text: &str) -> Result<()> {
        self.with_session(|s| {
            for c in text.chars() {
                let ks = crate::platform::linux_x11::char_keysym(c);
                s.keysym(ks, true)?;
                s.keysym(ks, false)?;
            }
            Ok(())
        })
    }

    fn key(&self, key: Key, down: bool) -> Result<()> {
        let ks = *key_keysyms(key).first().ok_or_else(|| err("no keysym for key"))?;
        self.with_session(|s| s.keysym(ks, down))
    }

    fn clipboard_get_text(&self) -> Result<Option<String>> {
        if !self.has_clipboard {
            return Err(err("portal Clipboard interface is not available"));
        }
        self.with_session(|s| s.clipboard_get())
    }

    fn clipboard_set_text(&self, text: &str) -> Result<()> {
        if !self.has_clipboard {
            return Err(err("portal Clipboard interface is not available"));
        }
        self.with_session(|s| s.clipboard_set(text))
    }

    fn clipboard_change_count(&self) -> Result<i64> {
        if !self.has_clipboard {
            return Err(err("portal Clipboard interface is not available"));
        }
        self.with_session(|s| Ok(s.shared.change_count.load(std::sync::atomic::Ordering::SeqCst)))
    }

    fn beep(&self, _freq: u32, _ms: u32) -> Result<()> {
        use std::io::Write;
        if let Ok(mut tty) = std::fs::OpenOptions::new().write(true).open("/dev/tty") {
            let _ = tty.write_all(b"\x07");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::uri_to_path;

    #[test]
    fn uri_decoding() {
        assert_eq!(uri_to_path("file:///tmp/a%20b.png").as_deref(), Some("/tmp/a b.png"));
        assert_eq!(uri_to_path("http://x"), None);
    }
}
