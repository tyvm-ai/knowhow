//! Linux X11 backend (pure-Rust `x11rb`, no libX11 link dependency).
//!
//! * input     — XTEST `fake_input` (motion, buttons 1-7, key press/release)
//! * capture   — `GetImage` on the root window (ZPixmap) converted to RGBA8
//! * windows   — EWMH (`_NET_CLIENT_LIST_STACKING`, `_NET_ACTIVE_WINDOW`, ...)
//! * clipboard — hidden window owning CLIPBOARD, served by a background thread
//!               (UTF8_STRING / STRING / TARGETS); XFIXES counts foreign changes
//! * keyboard  — keysym → keycode via `GetKeyboardMapping`; characters without a
//!               key are typed by temporarily remapping a spare keycode (xdotool trick)
//!
//! Also works against XWayland. Coordinates are physical root-window pixels.

use std::collections::HashSet;
use std::fmt::Display as FmtDisplay;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use napi::{Error, Result, Status};
use x11rb::atom_manager;
use x11rb::connection::Connection;
use x11rb::protocol::randr::ConnectionExt as _;
use x11rb::protocol::xfixes::{self, ConnectionExt as _};
use x11rb::protocol::xproto::{self, AtomEnum, ConnectionExt as _};
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::protocol::Event;
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;
use x11rb::CURRENT_TIME;

use crate::backend::Backend;
use crate::keys::Key;
use crate::types::*;

atom_manager! {
    Atoms: AtomsCookie {
        CLIPBOARD,
        UTF8_STRING,
        TARGETS,
        TEXT,
        INCR,
        KH_SEL,
        _NET_CLIENT_LIST,
        _NET_CLIENT_LIST_STACKING,
        _NET_ACTIVE_WINDOW,
        _NET_WM_NAME,
        _NET_WM_PID,
        _NET_FRAME_EXTENTS,
    }
}

fn err(msg: impl Into<String>) -> Error {
    Error::new(Status::GenericFailure, msg.into())
}

/// `.x("what")?` — map any displayable error into a napi error with context.
trait Ctx<T> {
    fn x(self, what: &str) -> Result<T>;
}
impl<T, E: FmtDisplay> Ctx<T> for std::result::Result<T, E> {
    fn x(self, what: &str) -> Result<T> {
        self.map_err(|e| err(format!("X11 {what}: {e}")))
    }
}

const CLIPBOARD_TIMEOUT: Duration = Duration::from_millis(2000);

// ───────────────────────── clipboard ─────────────────────────

struct ClipState {
    text: Option<String>,
    owned: bool,
    count: i64,
    /// Result of the latest ConvertSelection: Some(Ok(None)) = no text.
    result: Option<std::result::Result<Option<String>, String>>,
}

struct Clip {
    conn: Arc<RustConnection>,
    win: xproto::Window,
    atoms: Atoms,
    state: Mutex<ClipState>,
    cv: Condvar,
    /// Serialises concurrent `get` calls (one pending conversion at a time).
    get_lock: Mutex<()>,
}

impl Clip {
    fn new(root: xproto::Window) -> Result<Arc<Clip>> {
        let (conn, _) = x11rb::connect(None).x("clipboard connect")?;
        let conn = Arc::new(conn);
        let atoms = Atoms::new(&*conn).x("intern atoms")?.reply().x("intern atoms")?;
        let win = conn.generate_id().x("generate_id")?;
        conn.create_window(
            x11rb::COPY_DEPTH_FROM_PARENT,
            win,
            root,
            -10,
            -10,
            1,
            1,
            0,
            xproto::WindowClass::INPUT_OUTPUT,
            x11rb::COPY_FROM_PARENT,
            &xproto::CreateWindowAux::new(),
        )
        .x("create clipboard window")?;
        // XFIXES counts clipboard changes made by *other* clients. Optional.
        if conn
            .xfixes_query_version(5, 0)
            .ok()
            .and_then(|c| c.reply().ok())
            .is_some()
        {
            let _ = conn.xfixes_select_selection_input(
                win,
                atoms.CLIPBOARD,
                xfixes::SelectionEventMask::SET_SELECTION_OWNER
                    | xfixes::SelectionEventMask::SELECTION_WINDOW_DESTROY
                    | xfixes::SelectionEventMask::SELECTION_CLIENT_CLOSE,
            );
        }
        conn.flush().x("flush")?;
        let clip = Arc::new(Clip {
            conn,
            win,
            atoms,
            state: Mutex::new(ClipState {
                text: None,
                owned: false,
                count: 0,
                result: None,
            }),
            cv: Condvar::new(),
            get_lock: Mutex::new(()),
        });
        let worker = clip.clone();
        std::thread::Builder::new()
            .name("knowhow-x11-clipboard".into())
            .spawn(move || worker.event_loop())
            .x("spawn clipboard thread")?;
        Ok(clip)
    }

    fn event_loop(&self) {
        while let Ok(ev) = self.conn.wait_for_event() {
            match ev {
                Event::SelectionRequest(e) => {
                    let _ = self.serve(&e);
                }
                Event::SelectionClear(_) => {
                    // A stale clear can arrive after we re-acquired; trust the server.
                    let owner = self
                        .conn
                        .get_selection_owner(self.atoms.CLIPBOARD)
                        .ok()
                        .and_then(|c| c.reply().ok())
                        .map(|r| r.owner);
                    let mut st = self.state.lock().unwrap();
                    st.owned = owner == Some(self.win);
                    if !st.owned {
                        st.text = None;
                    }
                }
                Event::XfixesSelectionNotify(e) => {
                    if e.owner != self.win {
                        self.state.lock().unwrap().count += 1;
                    }
                }
                Event::SelectionNotify(e) => {
                    let res = self.read_selection(&e);
                    let mut st = self.state.lock().unwrap();
                    st.result = Some(res);
                    self.cv.notify_all();
                }
                _ => {}
            }
        }
        // Connection died: wake any waiter.
        let mut st = self.state.lock().unwrap();
        st.result = Some(Err("X11 clipboard connection closed".into()));
        self.cv.notify_all();
    }

    fn read_selection(
        &self,
        e: &xproto::SelectionNotifyEvent,
    ) -> std::result::Result<Option<String>, String> {
        if e.property == x11rb::NONE {
            return Ok(None);
        }
        let reply = self
            .conn
            .get_property(true, self.win, e.property, AtomEnum::ANY, 0, 0x1fff_ffff)
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| e.to_string())?;
        if reply.type_ == self.atoms.INCR {
            return Err("clipboard contents too large (INCR transfer not supported)".into());
        }
        if reply.type_ == self.atoms.UTF8_STRING || reply.type_ == self.atoms.TEXT {
            return Ok(Some(String::from_utf8_lossy(&reply.value).into_owned()));
        }
        if reply.type_ == u32::from(AtomEnum::STRING) {
            // ISO-8859-1
            return Ok(Some(reply.value.iter().map(|&b| b as char).collect()));
        }
        Ok(None)
    }

    fn serve(&self, e: &xproto::SelectionRequestEvent) -> std::result::Result<(), String> {
        let a = &self.atoms;
        let text = self.state.lock().unwrap().text.clone();
        let prop = if e.property == x11rb::NONE { e.target } else { e.property };
        let mut ok = false;
        if e.selection == a.CLIPBOARD {
            if e.target == a.TARGETS {
                let targets = [a.TARGETS, a.UTF8_STRING, a.TEXT, AtomEnum::STRING.into()];
                ok = self
                    .conn
                    .change_property32(
                        xproto::PropMode::REPLACE,
                        e.requestor,
                        prop,
                        AtomEnum::ATOM,
                        &targets,
                    )
                    .is_ok();
            } else if let Some(t) = text {
                if e.target == a.UTF8_STRING || e.target == a.TEXT {
                    ok = self
                        .conn
                        .change_property8(
                            xproto::PropMode::REPLACE,
                            e.requestor,
                            prop,
                            a.UTF8_STRING,
                            t.as_bytes(),
                        )
                        .is_ok();
                } else if e.target == u32::from(AtomEnum::STRING) {
                    let bytes: Vec<u8> = t.chars().map(|c| if (c as u32) < 256 { c as u8 } else { b'?' }).collect();
                    ok = self
                        .conn
                        .change_property8(
                            xproto::PropMode::REPLACE,
                            e.requestor,
                            prop,
                            AtomEnum::STRING,
                            &bytes,
                        )
                        .is_ok();
                }
            }
        }
        let notify = xproto::SelectionNotifyEvent {
            response_type: xproto::SELECTION_NOTIFY_EVENT,
            sequence: 0,
            time: e.time,
            requestor: e.requestor,
            selection: e.selection,
            target: e.target,
            property: if ok { prop } else { x11rb::NONE },
        };
        self.conn
            .send_event(false, e.requestor, xproto::EventMask::NO_EVENT, notify)
            .map_err(|e| e.to_string())?;
        self.conn.flush().map_err(|e| e.to_string())
    }

    fn set_text(&self, text: &str) -> Result<()> {
        {
            let mut st = self.state.lock().unwrap();
            st.text = Some(text.to_string());
            st.owned = true;
            st.count += 1;
        }
        self.conn
            .set_selection_owner(self.win, self.atoms.CLIPBOARD, CURRENT_TIME)
            .x("SetSelectionOwner")?;
        let owner = self
            .conn
            .get_selection_owner(self.atoms.CLIPBOARD)
            .x("GetSelectionOwner")?
            .reply()
            .x("GetSelectionOwner")?
            .owner;
        if owner != self.win {
            return Err(err("X11: could not acquire the CLIPBOARD selection"));
        }
        Ok(())
    }

    fn convert(&self, target: xproto::Atom) -> Result<Option<String>> {
        self.state.lock().unwrap().result = None;
        self.conn
            .convert_selection(self.win, self.atoms.CLIPBOARD, target, self.atoms.KH_SEL, CURRENT_TIME)
            .x("ConvertSelection")?;
        self.conn.flush().x("flush")?;
        let st = self.state.lock().unwrap();
        let (mut st, timeout) = self
            .cv
            .wait_timeout_while(st, CLIPBOARD_TIMEOUT, |s| s.result.is_none())
            .unwrap();
        if timeout.timed_out() && st.result.is_none() {
            return Err(err("X11: timed out waiting for the clipboard owner"));
        }
        match st.result.take().unwrap() {
            Ok(v) => Ok(v),
            Err(m) => Err(err(format!("X11 clipboard: {m}"))),
        }
    }

    fn get_text(&self) -> Result<Option<String>> {
        {
            let st = self.state.lock().unwrap();
            if st.owned {
                return Ok(st.text.clone());
            }
        }
        let _g = self.get_lock.lock().unwrap();
        if let Some(t) = self.convert(self.atoms.UTF8_STRING)? {
            return Ok(Some(t));
        }
        self.convert(AtomEnum::STRING.into())
    }

    fn change_count(&self) -> i64 {
        self.state.lock().unwrap().count
    }
}


// ───────────────────────── keyboard mapping ─────────────────────────

const KS_SHIFT_L: u32 = 0xffe1;
const KS_CONTROL_L: u32 = 0xffe3;
const KS_CAPS_LOCK: u32 = 0xffe5;
const KS_ALT_L: u32 = 0xffe9;
const KS_ALT_R: u32 = 0xffea;
const KS_SUPER_L: u32 = 0xffeb;
const KS_SUPER_R: u32 = 0xffec;

pub(crate) fn char_keysym(c: char) -> u32 {
    let cp = c as u32;
    match cp {
        0x0a | 0x0d => 0xff0d, // Return
        0x09 => 0xff09,        // Tab
        0x20..=0x7e | 0xa0..=0xff => cp,
        _ => 0x0100_0000 + cp,
    }
}

/// Keysyms that may represent `key`, in preference order.
pub(crate) fn key_keysyms(key: Key) -> Vec<u32> {
    match key {
        Key::Char(c) => vec![char_keysym(c)],
        Key::Control => vec![KS_CONTROL_L, 0xffe4],
        Key::Alt => vec![KS_ALT_L, KS_ALT_R],
        Key::Shift => vec![KS_SHIFT_L, 0xffe2],
        Key::Meta => vec![KS_SUPER_L, KS_SUPER_R],
        Key::Enter => vec![0xff0d],
        Key::Tab => vec![0xff09],
        Key::Space => vec![0x20],
        Key::Backspace => vec![0xff08],
        Key::Delete => vec![0xffff],
        Key::Escape => vec![0xff1b],
        Key::Insert => vec![0xff63],
        Key::CapsLock => vec![KS_CAPS_LOCK],
        Key::Left => vec![0xff51],
        Key::Up => vec![0xff52],
        Key::Right => vec![0xff53],
        Key::Down => vec![0xff54],
        Key::Home => vec![0xff50],
        Key::End => vec![0xff57],
        Key::PageUp => vec![0xff55],
        Key::PageDown => vec![0xff56],
        Key::F(n) => vec![0xffbe + (n.clamp(1, 35) as u32 - 1)],
    }
}

struct Keymap {
    min: u8,
    max: u8,
    per: usize,
    syms: Vec<u32>,
}

impl Keymap {
    fn row(&self, code: u8) -> &[u32] {
        let i = (code - self.min) as usize * self.per;
        &self.syms[i..i + self.per]
    }

    /// (keycode, needs_shift) for a keysym. Column 0 = plain, column 1 = shifted.
    fn find(&self, keysym: u32) -> Option<(u8, bool)> {
        let mut shifted = None;
        for code in self.min..=self.max {
            let row = self.row(code);
            if row.first() == Some(&keysym) {
                return Some((code, false));
            }
            if shifted.is_none() && row.get(1) == Some(&keysym) && row.first() != Some(&0) {
                shifted = Some((code, true));
            }
        }
        shifted
    }

    /// Every keycode that produces `keysym` in any of the first 4 columns.
    fn all_codes(&self, keysym: u32) -> Vec<u8> {
        (self.min..=self.max)
            .filter(|&c| self.row(c).iter().take(4).any(|&s| s == keysym))
            .collect()
    }

    fn spare(&self) -> u8 {
        (self.min..=self.max)
            .rev()
            .find(|&c| self.row(c).iter().all(|&s| s == 0))
            .unwrap_or(self.max)
    }
}

// ───────────────────────── backend ─────────────────────────

#[derive(Clone, Copy)]
struct PixFmt {
    bpp: u32,
    pad: u32,
    big_endian: bool,
    rmask: u32,
    gmask: u32,
    bmask: u32,
}

pub struct X11Backend {
    conn: RustConnection,
    root: xproto::Window,
    atoms: Atoms,
    fmt: PixFmt,
    note: Option<String>,
    keymap: Mutex<Option<Arc<Keymap>>>,
    /// keycodes of Shift we pressed on behalf of `key(Char(upper), down)`.
    auto_shift: Mutex<HashSet<u8>>,
    clip: Mutex<Option<Arc<Clip>>>,
}

impl X11Backend {
    pub fn try_new() -> Result<Self> {
        let (conn, screen_num) = x11rb::connect(None).map_err(|e| {
            err(format!(
                "cannot connect to X server ($DISPLAY={}): {e}",
                std::env::var("DISPLAY").unwrap_or_default()
            ))
        })?;
        let setup = conn.setup();
        let screen = setup.roots[screen_num].clone();
        let root = screen.root;
        conn.xtest_get_version(2, 1)
            .x("XTEST query")?
            .reply()
            .map_err(|_| err("X server lacks the XTEST extension (needed for input injection)"))?;
        let atoms = Atoms::new(&conn).x("intern atoms")?.reply().x("intern atoms")?;

        let vt = screen
            .allowed_depths
            .iter()
            .flat_map(|d| d.visuals.iter())
            .find(|v| v.visual_id == screen.root_visual)
            .ok_or_else(|| err("X11: root visual not found"))?;
        let pf = setup
            .pixmap_formats
            .iter()
            .find(|f| f.depth == screen.root_depth)
            .ok_or_else(|| err("X11: no pixmap format for the root depth"))?;
        let fmt = PixFmt {
            bpp: pf.bits_per_pixel as u32,
            pad: pf.scanline_pad as u32,
            big_endian: setup.image_byte_order == xproto::ImageOrder::MSB_FIRST,
            rmask: vt.red_mask,
            gmask: vt.green_mask,
            bmask: vt.blue_mask,
        };
        Ok(X11Backend {
            conn,
            root,
            atoms,
            fmt,
            note: None,
            keymap: Mutex::new(None),
            auto_shift: Mutex::new(HashSet::new()),
            clip: Mutex::new(None),
        })
    }

    pub fn with_note(mut self, note: Option<String>) -> Self {
        self.note = note;
        self
    }

    /// Flush and wait until the server has processed everything sent so far.
    fn sync(&self) -> Result<()> {
        self.conn.get_input_focus().x("sync")?.reply().x("sync")?;
        Ok(())
    }

    fn keymap(&self) -> Result<Arc<Keymap>> {
        let mut g = self.keymap.lock().unwrap();
        if let Some(k) = g.as_ref() {
            return Ok(k.clone());
        }
        let k = Arc::new(self.fetch_keymap()?);
        *g = Some(k.clone());
        Ok(k)
    }

    fn fetch_keymap(&self) -> Result<Keymap> {
        let setup = self.conn.setup();
        let (min, max) = (setup.min_keycode, setup.max_keycode);
        let r = self
            .conn
            .get_keyboard_mapping(min, max - min + 1)
            .x("GetKeyboardMapping")?
            .reply()
            .x("GetKeyboardMapping")?;
        Ok(Keymap {
            min,
            max,
            per: r.keysyms_per_keycode as usize,
            syms: r.keysyms,
        })
    }

    fn invalidate_keymap(&self) {
        *self.keymap.lock().unwrap() = None;
    }

    fn fake(&self, kind: u8, detail: u8, x: i16, y: i16) -> Result<()> {
        self.conn
            .xtest_fake_input(kind, detail, 0, self.root, x, y, 0)
            .x("XTestFakeInput")?;
        Ok(())
    }

    fn fake_key(&self, code: u8, down: bool) -> Result<()> {
        let kind = if down { xproto::KEY_PRESS_EVENT } else { xproto::KEY_RELEASE_EVENT };
        self.fake(kind, code, 0, 0)
    }

    fn pressed_keycodes(&self) -> Result<[u8; 32]> {
        let r = self.conn.query_keymap().x("QueryKeymap")?.reply().x("QueryKeymap")?;
        Ok(r.keys)
    }

    /// Press+release `keysym` by temporarily binding it to a spare keycode.
    fn type_via_remap(&self, keysym: u32) -> Result<()> {
        let km = self.keymap()?;
        let code = km.spare();
        let per = km.per as u32;
        let mut row = vec![0u32; km.per];
        row[0] = keysym;
        if km.per > 1 {
            row[1] = keysym;
        }
        let old: Vec<u32> = km.row(code).to_vec();
        self.conn
            .change_keyboard_mapping(1, code, per as u8, &row)
            .x("ChangeKeyboardMapping")?;
        self.sync()?;
        std::thread::sleep(Duration::from_millis(15));
        let res = self
            .fake_key(code, true)
            .and_then(|_| self.fake_key(code, false))
            .and_then(|_| self.sync());
        std::thread::sleep(Duration::from_millis(15));
        let restore = self
            .conn
            .change_keyboard_mapping(1, code, per as u8, &old)
            .x("ChangeKeyboardMapping(restore)")
            .and_then(|_| self.sync());
        std::thread::sleep(Duration::from_millis(5));
        res.and(restore)
    }

    fn clip(&self) -> Result<Arc<Clip>> {
        let mut g = self.clip.lock().unwrap();
        if let Some(c) = g.as_ref() {
            return Ok(c.clone());
        }
        let c = Clip::new(self.root)?;
        *g = Some(c.clone());
        Ok(c)
    }
}


// ───────────────────────── capture helpers ─────────────────────────

/// Box-filter downscale of tightly-packed RGBA (scale in (0,1)).
pub(crate) fn downscale(src: &[u8], w: u32, h: u32, nw: u32, nh: u32) -> Vec<u8> {
    let mut out = vec![0u8; (nw as usize) * (nh as usize) * 4];
    for dy in 0..nh {
        let y0 = (dy as u64 * h as u64 / nh as u64) as u32;
        let y1 = (((dy as u64 + 1) * h as u64 + nh as u64 - 1) / nh as u64).clamp(y0 as u64 + 1, h as u64) as u32;
        for dx in 0..nw {
            let x0 = (dx as u64 * w as u64 / nw as u64) as u32;
            let x1 = (((dx as u64 + 1) * w as u64 + nw as u64 - 1) / nw as u64).clamp(x0 as u64 + 1, w as u64) as u32;
            let mut acc = [0u64; 4];
            for sy in y0..y1 {
                for sx in x0..x1 {
                    let i = ((sy as usize) * (w as usize) + sx as usize) * 4;
                    for c in 0..4 {
                        acc[c] += src[i + c] as u64;
                    }
                }
            }
            let cnt = ((y1 - y0) as u64 * (x1 - x0) as u64).max(1);
            let o = ((dy as usize) * (nw as usize) + dx as usize) * 4;
            for c in 0..4 {
                out[o + c] = (acc[c] / cnt) as u8;
            }
        }
    }
    out
}

/// Extract a colour channel (mask → 8 bit).
fn channel(px: u32, mask: u32) -> u8 {
    if mask == 0 {
        return 0;
    }
    let shift = mask.trailing_zeros();
    let bits = (mask >> shift).count_ones();
    let v = (px & mask) >> shift;
    if bits >= 8 {
        (v >> (bits - 8)) as u8
    } else {
        ((v * 255) / ((1u32 << bits) - 1)) as u8
    }
}

struct Mon {
    id: f64,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    primary: bool,
}

impl X11Backend {
    fn root_geometry(&self) -> Result<(i32, i32)> {
        let g = self.conn.get_geometry(self.root).x("GetGeometry")?.reply().x("GetGeometry")?;
        Ok((g.width as i32, g.height as i32))
    }

    fn monitors(&self) -> Result<Vec<Mon>> {
        let mons = self
            .conn
            .randr_get_monitors(self.root, true)
            .ok()
            .and_then(|c| c.reply().ok())
            .map(|r| r.monitors)
            .unwrap_or_default();
        let mut out: Vec<Mon> = mons
            .iter()
            .filter(|m| m.width > 0 && m.height > 0)
            .map(|m| Mon {
                id: m.name as f64,
                x: m.x as i32,
                y: m.y as i32,
                w: m.width as i32,
                h: m.height as i32,
                primary: m.primary,
            })
            .collect();
        if out.is_empty() {
            let (w, h) = self.root_geometry()?;
            out.push(Mon { id: 0.0, x: 0, y: 0, w, h, primary: true });
        } else if !out.iter().any(|m| m.primary) {
            out[0].primary = true;
        }
        Ok(out)
    }

    /// Capture a root-relative rectangle as RGBA. Parts outside the screen are
    /// returned as opaque black (GetImage itself would fail with BadMatch).
    fn capture_rect(&self, x: i32, y: i32, w: i32, h: i32) -> Result<Vec<u8>> {
        let (rw, rh) = self.root_geometry()?;
        let mut out = vec![0u8; (w as usize) * (h as usize) * 4];
        for px in out.chunks_exact_mut(4) {
            px[3] = 255;
        }
        let (ix0, iy0) = (x.max(0), y.max(0));
        let (ix1, iy1) = ((x as i64 + w as i64).min(rw as i64) as i32, (y as i64 + h as i64).min(rh as i64) as i32);
        if ix1 <= ix0 || iy1 <= iy0 {
            return Ok(out);
        }
        let (cw, ch) = ((ix1 - ix0) as usize, (iy1 - iy0) as usize);
        let img = self
            .conn
            .get_image(
                xproto::ImageFormat::Z_PIXMAP,
                self.root,
                ix0 as i16,
                iy0 as i16,
                cw as u16,
                ch as u16,
                !0,
            )
            .x("GetImage")?
            .reply()
            .x("GetImage")?;
        let f = self.fmt;
        let bytes_pp = (f.bpp / 8).max(1) as usize;
        let stride = (((cw as u32 * f.bpp) + f.pad - 1) / f.pad * f.pad / 8) as usize;
        if img.data.len() < stride * ch {
            return Err(err("X11 GetImage: short reply"));
        }
        for row in 0..ch {
            for col in 0..cw {
                let i = row * stride + col * bytes_pp;
                let mut px: u32 = 0;
                for b in 0..bytes_pp.min(4) {
                    let byte = img.data[i + b] as u32;
                    if f.big_endian {
                        px = (px << 8) | byte;
                    } else {
                        px |= byte << (8 * b);
                    }
                }
                let o = (((iy0 - y) as usize + row) * w as usize + (ix0 - x) as usize + col) * 4;
                out[o] = channel(px, f.rmask);
                out[o + 1] = channel(px, f.gmask);
                out[o + 2] = channel(px, f.bmask);
            }
        }
        Ok(out)
    }
}

// ───────────────────────── window helpers ─────────────────────────

impl X11Backend {
    fn prop_u32s(&self, win: xproto::Window, prop: xproto::Atom, ty: impl Into<xproto::Atom>) -> Option<Vec<u32>> {
        let r = self
            .conn
            .get_property(false, win, prop, ty, 0, 4096)
            .ok()?
            .reply()
            .ok()?;
        r.value32().map(|v| v.collect())
    }

    fn prop_text(&self, win: xproto::Window, prop: xproto::Atom) -> Option<String> {
        let r = self
            .conn
            .get_property(false, win, prop, AtomEnum::ANY, 0, 1024)
            .ok()?
            .reply()
            .ok()?;
        if r.value.is_empty() {
            return None;
        }
        if r.type_ == u32::from(AtomEnum::STRING) {
            return Some(r.value.iter().map(|&b| b as char).collect());
        }
        Some(String::from_utf8_lossy(&r.value).into_owned())
    }

    fn window_info(&self, win: xproto::Window, active: Option<u32>) -> Option<WindowInfo> {
        let attrs = self.conn.get_window_attributes(win).ok()?.reply().ok()?;
        if attrs.map_state != xproto::MapState::VIEWABLE {
            return None;
        }
        let geo = self.conn.get_geometry(win).ok()?.reply().ok()?;
        let tr = self
            .conn
            .translate_coordinates(win, self.root, 0, 0)
            .ok()?
            .reply()
            .ok()?;
        let mut x = tr.dst_x as f64;
        let mut y = tr.dst_y as f64;
        let mut w = geo.width as f64;
        let mut h = geo.height as f64;
        // Include the WM frame (decorations) like Windows' DWM bounds do.
        if let Some(fe) = self.prop_u32s(win, self.atoms._NET_FRAME_EXTENTS, AtomEnum::CARDINAL) {
            if fe.len() == 4 {
                x -= fe[0] as f64;
                y -= fe[2] as f64;
                w += (fe[0] + fe[1]) as f64;
                h += (fe[2] + fe[3]) as f64;
            }
        }
        let title = self
            .prop_text(win, self.atoms._NET_WM_NAME)
            .or_else(|| self.prop_text(win, AtomEnum::WM_NAME.into()))
            .unwrap_or_default();
        let pid = self
            .prop_u32s(win, self.atoms._NET_WM_PID, AtomEnum::CARDINAL)
            .and_then(|v| v.first().copied());
        let wm_class = self
            .conn
            .get_property(false, win, AtomEnum::WM_CLASS, AtomEnum::STRING, 0, 256)
            .ok()
            .and_then(|c| c.reply().ok())
            .map(|r| {
                // "instance\0Class\0" — the class is the second string.
                let parts: Vec<&[u8]> = r.value.split(|&b| b == 0).filter(|p| !p.is_empty()).collect();
                parts.get(1).or(parts.first()).map(|p| String::from_utf8_lossy(p).into_owned())
            })
            .flatten();
        let proc_comm = pid.and_then(|p| std::fs::read_to_string(format!("/proc/{p}/comm")).ok());
        let exe = pid.and_then(|p| {
            std::fs::read_link(format!("/proc/{p}/exe"))
                .ok()
                .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
        });
        let app = wm_class
            .or_else(|| proc_comm.map(|s| s.trim().to_string()))
            .unwrap_or_default();
        Some(WindowInfo {
            id: win,
            title,
            app,
            bounds: Region { x, y, width: w, height: h },
            active: active == Some(win),
            pid,
            exe,
            bundle_id: None,
        })
    }

    fn active_window_id(&self) -> Option<u32> {
        let id = self
            .prop_u32s(self.root, self.atoms._NET_ACTIVE_WINDOW, AtomEnum::WINDOW)?
            .first()
            .copied()?;
        if id != 0 {
            return Some(id);
        }
        None
    }
}


// ───────────────────────── Backend impl ─────────────────────────

fn scroll_notches(v: f64) -> u32 {
    if !v.is_finite() || v == 0.0 {
        return 0;
    }
    (v.abs().round() as u32).clamp(1, 1000)
}

impl Backend for X11Backend {
    fn name(&self) -> Option<String> {
        Some("linux-x11".to_string())
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            input: true,
            capture: true,
            windows: true,
            clipboard: Some(true),
            key_state: Some(true),
            reason: self.note.clone(),
        }
    }

    fn permissions_status(&self) -> PermissionsStatus {
        PermissionsStatus {
            platform: "linux-x11".to_string(),
            input_ok: true,
            capture_ok: true,
            fix: self.note.clone(),
        }
    }

    fn list_windows(&self) -> Result<Vec<WindowInfo>> {
        let active = self.active_window_id();
        let a = &self.atoms;
        // EWMH stacking list is bottom-to-top; we want front-to-back.
        let mut ids: Vec<u32> = match self.prop_u32s(self.root, a._NET_CLIENT_LIST_STACKING, AtomEnum::WINDOW) {
            Some(v) if !v.is_empty() => v.into_iter().rev().collect(),
            _ => match self.prop_u32s(self.root, a._NET_CLIENT_LIST, AtomEnum::WINDOW) {
                Some(v) if !v.is_empty() => v.into_iter().rev().collect(),
                // No EWMH window manager: fall back to viewable top-level windows.
                _ => {
                    let tree = self.conn.query_tree(self.root).x("QueryTree")?.reply().x("QueryTree")?;
                    tree.children.into_iter().rev().collect()
                }
            },
        };
        let mut seen = HashSet::new();
        ids.retain(|i| seen.insert(*i));
        Ok(ids.into_iter().filter_map(|w| self.window_info(w, active)).collect())
    }

    fn active_window(&self) -> Result<Option<WindowInfo>> {
        let wins = self.list_windows()?;
        if let Some(w) = wins.iter().find(|w| w.active) {
            return Ok(Some(w.clone()));
        }
        // No EWMH _NET_ACTIVE_WINDOW: use the input focus, mapped to its top-level.
        let mut f = self.conn.get_input_focus().x("GetInputFocus")?.reply().x("GetInputFocus")?.focus;
        for _ in 0..16 {
            if f == 0 || f == self.root || f == 1 {
                break;
            }
            if let Some(w) = wins.iter().find(|w| w.id == f) {
                let mut w = w.clone();
                w.active = true;
                return Ok(Some(w));
            }
            match self.conn.query_tree(f).ok().and_then(|c| c.reply().ok()) {
                Some(t) => f = t.parent,
                None => break,
            }
        }
        Ok(None)
    }

    fn get_displays(&self) -> Result<Vec<Display>> {
        Ok(self
            .monitors()?
            .into_iter()
            .map(|m| Display {
                id: m.id,
                x: m.x as f64,
                y: m.y as f64,
                width: m.w as f64,
                height: m.h as f64,
                scale_factor: 1.0,
                primary: m.primary,
            })
            .collect())
    }

    fn screen_size(&self) -> Result<Size> {
        let mons = self.monitors()?;
        let m = mons.iter().find(|m| m.primary).unwrap_or(&mons[0]);
        Ok(Size { width: m.w as f64, height: m.h as f64 })
    }

    fn screenshot(&self, opts: &ScreenshotOptions) -> Result<(u32, u32, Vec<u8>)> {
        let scale = opts.scale.unwrap_or(1.0);
        if !scale.is_finite() || scale <= 0.0 || scale > 1.0 {
            return Err(Error::new(Status::InvalidArg, "capture scale must be finite and in (0, 1]"));
        }
        let (x, y, w, h) = if let Some(r) = opts.region {
            if !r.x.is_finite()
                || !r.y.is_finite()
                || !r.width.is_finite()
                || !r.height.is_finite()
                || r.width <= 0.0
                || r.height <= 0.0
            {
                return Err(Error::new(Status::InvalidArg, "capture region must be finite and non-empty"));
            }
            (
                r.x.round() as i32,
                r.y.round() as i32,
                (r.width.round() as i32).max(1),
                (r.height.round() as i32).max(1),
            )
        } else {
            let mut mons = self.monitors()?;
            let idx = opts
                .display_id
                .and_then(|id| mons.iter().position(|m| m.id == id))
                .or_else(|| mons.iter().position(|m| m.primary))
                .unwrap_or(0);
            let m = mons.swap_remove(idx);
            (m.x, m.y, m.w, m.h)
        };
        let rgba = self.capture_rect(x, y, w, h)?;
        let (mut ow, mut oh) = (w as u32, h as u32);
        if scale < 1.0 {
            let nw = ((ow as f64 * scale).round() as u32).max(1);
            let nh = ((oh as f64 * scale).round() as u32).max(1);
            let scaled = downscale(&rgba, ow, oh, nw, nh);
            ow = nw;
            oh = nh;
            return Ok((ow, oh, scaled));
        }
        Ok((ow, oh, rgba))
    }

    fn pixel_color(&self, p: Point) -> Result<String> {
        let oob = || Error::new(Status::InvalidArg, "pixel out of bounds");
        if !p.x.is_finite() || !p.y.is_finite() {
            return Err(oob());
        }
        let (x, y) = (p.x.floor() as i64, p.y.floor() as i64);
        let (rw, rh) = self.root_geometry()?;
        if x < 0 || y < 0 || x >= rw as i64 || y >= rh as i64 {
            return Err(oob());
        }
        let d = self.capture_rect(x as i32, y as i32, 1, 1)?;
        Ok(format!("#{:02X}{:02X}{:02X}", d[0], d[1], d[2]))
    }

    fn mouse_position(&self) -> Result<Point> {
        let r = self.conn.query_pointer(self.root).x("QueryPointer")?.reply().x("QueryPointer")?;
        Ok(Point { x: r.root_x as f64, y: r.root_y as f64 })
    }

    fn move_mouse(&self, p: Point) -> Result<()> {
        if !p.x.is_finite() || !p.y.is_finite() {
            return Err(Error::new(Status::InvalidArg, "mouse position must be finite"));
        }
        let x = p.x.round().clamp(i16::MIN as f64, i16::MAX as f64) as i16;
        let y = p.y.round().clamp(i16::MIN as f64, i16::MAX as f64) as i16;
        self.fake(xproto::MOTION_NOTIFY_EVENT, 0, x, y)?;
        self.sync()
    }

    fn mouse_button(&self, button: Button, down: bool) -> Result<()> {
        let n = match button {
            Button::Left => 1,
            Button::Middle => 2,
            Button::Right => 3,
        };
        let kind = if down { xproto::BUTTON_PRESS_EVENT } else { xproto::BUTTON_RELEASE_EVENT };
        self.fake(kind, n, 0, 0)?;
        self.sync()
    }

    fn scroll(&self, dx: f64, dy: f64) -> Result<()> {
        // Same convention as macOS/Windows: positive dy scrolls up, positive dx
        // scrolls left. X11: 4=up 5=down 6=left 7=right, one click per notch.
        let mut clicks: Vec<u8> = Vec::new();
        clicks.extend(std::iter::repeat(if dy > 0.0 { 4 } else { 5 }).take(scroll_notches(dy) as usize));
        clicks.extend(std::iter::repeat(if dx > 0.0 { 6 } else { 7 }).take(scroll_notches(dx) as usize));
        for b in clicks {
            self.fake(xproto::BUTTON_PRESS_EVENT, b, 0, 0)?;
            self.fake(xproto::BUTTON_RELEASE_EVENT, b, 0, 0)?;
        }
        self.sync()
    }


    fn type_text(&self, text: &str) -> Result<()> {
        let km = self.keymap()?;
        let shift_code = km.find(KS_SHIFT_L).map(|(c, _)| c);
        for c in text.chars() {
            let ks = char_keysym(c);
            match km.find(ks) {
                Some((code, needs_shift)) => {
                    let shift = if needs_shift { shift_code } else { None };
                    if let Some(s) = shift {
                        self.fake_key(s, true)?;
                    }
                    self.fake_key(code, true)?;
                    self.fake_key(code, false)?;
                    if let Some(s) = shift {
                        self.fake_key(s, false)?;
                    }
                    self.sync()?;
                }
                None => self.type_via_remap(ks)?,
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        std::thread::sleep(Duration::from_millis(10));
        Ok(())
    }

    fn key(&self, key: Key, down: bool) -> Result<()> {
        let km = self.keymap()?;
        let candidates = key_keysyms(key);
        let found = candidates.iter().find_map(|ks| km.find(*ks));
        let (code, needs_shift) = match found {
            Some(f) => f,
            None => {
                // Not on the keyboard (e.g. a rare unicode char): type it via remap.
                if let (Key::Char(c), true) = (key, down) {
                    return self.type_via_remap(char_keysym(c));
                }
                if let Key::Char(_) = key {
                    return Ok(());
                }
                return Err(err(format!("X11: no keycode for key {key:?} in the current keyboard layout")));
            }
        };
        if down {
            if needs_shift {
                if let Some((s, _)) = km.find(KS_SHIFT_L) {
                    let held = {
                        let keys = self.pressed_keycodes()?;
                        km.all_codes(KS_SHIFT_L)
                            .into_iter()
                            .chain(km.all_codes(0xffe2))
                            .any(|c| keys[(c / 8) as usize] & (1 << (c % 8)) != 0)
                    };
                    if !held {
                        self.fake_key(s, true)?;
                        self.auto_shift.lock().unwrap().insert(code);
                    }
                }
            }
            self.fake_key(code, true)?;
        } else {
            self.fake_key(code, false)?;
            if self.auto_shift.lock().unwrap().remove(&code) {
                if let Some((s, _)) = km.find(KS_SHIFT_L) {
                    self.fake_key(s, false)?;
                }
            }
        }
        self.sync()
    }

    /// X11 has a single server-side key state (QueryKeymap) that includes
    /// XTEST-injected keys, so `physical` and logical queries return the same data.
    fn key_state(&self, key: Key, _physical: bool) -> Result<bool> {
        let km = self.keymap()?;
        let keys = self.pressed_keycodes()?;
        let mut syms = key_keysyms(key);
        // Left and right variants of the modifiers.
        match key {
            Key::Control => syms.push(0xffe4),
            Key::Shift => syms.push(0xffe2),
            Key::Alt => syms.extend([KS_ALT_L, KS_ALT_R, 0xfe03]),
            Key::Meta => syms.extend([KS_SUPER_L, KS_SUPER_R]),
            _ => {}
        }
        Ok(syms
            .iter()
            .flat_map(|s| km.all_codes(*s))
            .any(|c| keys[(c / 8) as usize] & (1 << (c % 8)) != 0))
    }

    fn clipboard_get_text(&self) -> Result<Option<String>> {
        self.clip()?.get_text()
    }

    fn clipboard_set_text(&self, text: &str) -> Result<()> {
        self.clip()?.set_text(text)
    }

    fn clipboard_change_count(&self) -> Result<i64> {
        Ok(self.clip()?.change_count())
    }

    fn beep(&self, _freq: u32, _ms: u32) -> Result<()> {
        // The X bell has no frequency/duration control (those are ignored).
        self.conn.bell(0).x("Bell")?;
        self.sync()
    }
}

// Keep `invalidate_keymap` reachable for layout changes (MappingNotify handling).
impl X11Backend {
    #[allow(dead_code)]
    pub fn refresh_keymap(&self) {
        self.invalidate_keymap();
    }
}
