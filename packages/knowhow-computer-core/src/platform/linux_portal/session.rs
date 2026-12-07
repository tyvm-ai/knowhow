//! A RemoteDesktop(+ScreenCast+Clipboard) portal session: creation, consent, streams, input
//! notifications and clipboard plumbing.

use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use napi::Result;
use zbus::blocking::Connection;
use zbus::zvariant::{OwnedObjectPath, OwnedValue, Value};

use super::rpc::*;
use super::token;

const RD: &str = "org.freedesktop.portal.RemoteDesktop";
const SC: &str = "org.freedesktop.portal.ScreenCast";
pub const CB: &str = "org.freedesktop.portal.Clipboard";
pub const MIME_TEXT: &str = "text/plain;charset=utf-8";

/// One ScreenCast stream = one monitor, in logical (compositor) coordinates.
#[derive(Clone, Debug, PartialEq)]
pub struct Stream {
    pub node_id: u32,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

/// State shared with the clipboard / session-closed watcher threads.
pub struct Shared {
    pub closed: AtomicBool,
    pub change_count: AtomicI64,
    /// Text we currently own as the selection (served on `SelectionTransfer`).
    pub owned_text: Mutex<Option<String>>,
    /// Someone else owns the selection and offers text.
    pub foreign_text: AtomicBool,
}

pub struct Session {
    pub conn: Connection,
    pub path: OwnedObjectPath,
    pub streams: Vec<Stream>,
    pub clipboard: bool,
    pub shared: Arc<Shared>,
    kbd_warm: AtomicBool,
}

pub fn consent_timeout() -> Duration {
    let ms = std::env::var("KNOWHOW_PORTAL_CONSENT_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|v| *v > 0)
        .unwrap_or(120_000);
    Duration::from_millis(ms)
}

fn unwrap_val<'a, 'b>(mut v: &'b Value<'a>) -> &'b Value<'a> {
    while let Value::Value(inner) = v {
        v = inner;
    }
    v
}

pub fn val_str(v: &Value) -> Option<String> {
    match unwrap_val(v) {
        Value::Str(s) => Some(s.to_string()),
        Value::ObjectPath(p) => Some(p.to_string()),
        _ => None,
    }
}

fn val_u32(v: &Value) -> Option<u32> {
    match unwrap_val(v) {
        Value::U32(n) => Some(*n),
        _ => None,
    }
}

fn val_pair(v: &Value) -> Option<(i32, i32)> {
    if let Value::Structure(st) = unwrap_val(v) {
        if let [a, b] = st.fields() {
            if let (Value::I32(a), Value::I32(b)) = (unwrap_val(a), unwrap_val(b)) {
                return Some((*a, *b));
            }
        }
    }
    None
}

/// Parse the `streams` (`a(ua{sv})`) entry of the Start response.
pub fn parse_streams(v: &Value) -> Vec<Stream> {
    let mut out = Vec::new();
    let Value::Array(arr) = unwrap_val(v) else { return out };
    for item in arr.iter() {
        let Value::Structure(st) = unwrap_val(item) else { continue };
        let [node, props] = st.fields() else { continue };
        let (Some(node_id), Value::Dict(d)) = (val_u32(node), unwrap_val(props)) else { continue };
        let (mut pos, mut size) = (None, None);
        for (k, val) in d.iter() {
            match val_str(k).as_deref() {
                Some("position") => pos = val_pair(val),
                Some("size") => size = val_pair(val),
                _ => {}
            }
        }
        if let Some((w, h)) = size {
            let (x, y) = pos.unwrap_or((0, 0));
            out.push(Stream { node_id, x, y, w, h });
        }
    }
    out
}

fn get(res: &Results, key: &str) -> Option<String> {
    res.get(key).and_then(|v| val_str(v))
}

impl Session {
    /// Full create → select → start dance. May show the consent dialog (unless a valid
    /// `restore_token` is stored) and blocks until the user answers or the timeout elapses.
    pub fn create(conn: &Connection) -> Result<Session> {
        let t = CALL_TIMEOUT;
        // 1. CreateSession
        let tok = new_token("kh");
        let mut o = opts(&tok);
        o.insert("session_handle_token".into(), Value::from(new_token("khs")));
        let res = request(conn, RD, "CreateSession", &tok, (o,), t, "creating the remote desktop session")?;
        let path = get(&res, "session_handle")
            .ok_or_else(|| err("CreateSession: portal returned no session_handle"))?;
        let path = OwnedObjectPath::try_from(path).map_err(|e| dbus_err("session_handle", e))?;

        let fail = |e: napi::Error| {
            close_session(conn, &path);
            e
        };

        // 2. SelectDevices (keyboard | pointer), persistent permission via restore_token
        let tok = new_token("kh");
        let mut o = opts(&tok);
        o.insert("types".into(), Value::from(3u32));
        o.insert("persist_mode".into(), Value::from(2u32));
        if let Some(rt) = token::load() {
            o.insert("restore_token".into(), Value::from(rt));
        }
        request(conn, RD, "SelectDevices", &tok, (path.clone(), o), t, "selecting devices")
            .map_err(fail)?;

        // 3. ScreenCast.SelectSources: monitors (needed for absolute pointer coordinates)
        let tok = new_token("kh");
        let mut o = opts(&tok);
        o.insert("types".into(), Value::from(1u32));
        o.insert("multiple".into(), Value::from(true));
        o.insert("cursor_mode".into(), Value::from(1u32));
        request(conn, SC, "SelectSources", &tok, (path.clone(), o), t, "selecting screen sources")
            .map_err(fail)?;

        // 4. Clipboard (optional; must be requested before Start)
        let mut clipboard = false;
        if get_u32_prop(conn, CB, "version").is_ok() {
            let mut o: Opts = Default::default();
            o.insert("enable".into(), Value::from(true));
            clipboard = call(conn, CB, "RequestClipboard", (path.clone(), o), t).is_ok();
        }

        // 5. Start: the user-visible consent dialog (skipped with a valid restore token)
        let tok = new_token("kh");
        let o = opts(&tok);
        let res = request(
            conn,
            RD,
            "Start",
            &tok,
            (path.clone(), String::new(), o),
            consent_timeout(),
            "waiting for the user to approve remote desktop in the portal dialog",
        )
        .map_err(fail)?;
        if let Some(rt) = get(&res, "restore_token") {
            token::save(&rt);
        }
        let streams = res.get("streams").map(|v| parse_streams(v)).unwrap_or_default();
        if let Some(Value::Bool(false)) = res.get("clipboard_enabled").map(|v| unwrap_val(v)) {
            clipboard = false;
        }
        let shared = Arc::new(Shared {
            closed: AtomicBool::new(false),
            change_count: AtomicI64::new(0),
            owned_text: Mutex::new(None),
            foreign_text: AtomicBool::new(false),
        });
        let s = Session { conn: conn.clone(), path, streams, clipboard, shared, kbd_warm: AtomicBool::new(false) };
        s.spawn_watchers()?;
        Ok(s)
    }
}

pub fn close_session(conn: &Connection, path: &OwnedObjectPath) {
    let (c, p) = (conn.clone(), path.to_string());
    std::thread::spawn(move || {
        let _ = c.call_method(Some(PORTAL), p.as_str(), Some("org.freedesktop.portal.Session"), "Close", &());
    });
}


// ───────────────────────── input / clipboard / watchers ─────────────────────────

pub const AXIS_VERTICAL: u32 = 0;
pub const AXIS_HORIZONTAL: u32 = 1;

impl Session {
    pub fn alive(&self) -> bool {
        !self.shared.closed.load(Ordering::SeqCst)
    }

    fn notify<B>(&self, method: &str, body: B) -> Result<()>
    where
        B: serde::ser::Serialize + zbus::zvariant::DynamicType + Send + 'static,
    {
        call(&self.conn, RD, method, body, CALL_TIMEOUT).map(|_| ())
    }

    pub fn pointer_motion_abs(&self, node: u32, x: f64, y: f64) -> Result<()> {
        self.notify("NotifyPointerMotionAbsolute", (self.path.clone(), Opts::new(), node, x, y))
    }

    pub fn pointer_button(&self, evdev: i32, down: bool) -> Result<()> {
        self.notify("NotifyPointerButton", (self.path.clone(), Opts::new(), evdev, down as u32))
    }

    pub fn pointer_axis_discrete(&self, axis: u32, steps: i32) -> Result<()> {
        self.notify("NotifyPointerAxisDiscrete", (self.path.clone(), Opts::new(), axis, steps))
    }

    /// Mutter creates its virtual keyboard on the first key event, and clients (re)bind the seat
    /// keyboard afterwards: the first events are dropped, and clipboard transfers fail with "This
    /// seat has no keyboard". A harmless Shift tap plus a short pause on first use fixes both.
    fn warm_keyboard(&self) {
        if !self.kbd_warm.swap(true, Ordering::SeqCst) {
            let _ = self.notify("NotifyKeyboardKeysym", (self.path.clone(), Opts::new(), 0xffe1i32, 1u32));
            let _ = self.notify("NotifyKeyboardKeysym", (self.path.clone(), Opts::new(), 0xffe1i32, 0u32));
            std::thread::sleep(Duration::from_millis(400));
        }
    }

    pub fn keysym(&self, keysym: u32, down: bool) -> Result<()> {
        self.warm_keyboard();
        self.notify("NotifyKeyboardKeysym", (self.path.clone(), Opts::new(), keysym as i32, down as u32))
    }

    // ── clipboard ──

    pub fn clipboard_set(&self, text: &str) -> Result<()> {
        if !self.clipboard {
            return Err(err("portal Clipboard is not available in this session"));
        }
        self.warm_keyboard();
        *self.shared.owned_text.lock().unwrap_or_else(|e| e.into_inner()) = Some(text.to_string());
        let mut o: Opts = Default::default();
        o.insert("mime_types".into(), Value::from(vec![MIME_TEXT.to_string(), "text/plain".to_string()]));
        call(&self.conn, CB, "SetSelection", (self.path.clone(), o), CALL_TIMEOUT)?;
        // The backend applies the selection asynchronously; a client that asks for the data
        // before it is registered triggers "Transfer serial N doesn't match" in
        // xdg-desktop-portal-gnome (which then takes the portal down). Let it settle.
        std::thread::sleep(Duration::from_millis(400));
        self.shared.change_count.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    pub fn clipboard_get(&self) -> Result<Option<String>> {
        if !self.clipboard {
            return Err(err("portal Clipboard is not available in this session"));
        }
        // Our own selection: no round trip needed.
        if let Some(t) = self.shared.owned_text.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            if !self.shared.foreign_text.load(Ordering::SeqCst) {
                return Ok(Some(t));
            }
        }
        if !self.shared.foreign_text.load(Ordering::SeqCst) {
            return Ok(None);
        }
        let msg = call(&self.conn, CB, "SelectionRead", (self.path.clone(), MIME_TEXT.to_string()), CALL_TIMEOUT)?;
        let fd: zbus::zvariant::OwnedFd = msg.body().deserialize().map_err(|e| dbus_err("SelectionRead fd", e))?;
        read_fd_text(fd.into(), Duration::from_secs(5)).map(Some)
    }

    // ── watcher threads ──

    fn spawn_watchers(&self) -> Result<()> {
        let mut closed = subscribe(&self.conn, self.path.as_str(), "org.freedesktop.portal.Session", "Closed")?;
        let sh = self.shared.clone();
        std::thread::spawn(move || {
            let _ = closed.next();
            sh.closed.store(true, Ordering::SeqCst);
        });
        if !self.clipboard {
            return Ok(());
        }
        let mut sigs = subscribe_iface(&self.conn, CB, None)?;
        let (sh, conn, path) = (self.shared.clone(), self.conn.clone(), self.path.clone());
        std::thread::spawn(move || {
            while let Some(Ok(msg)) = sigs.next() {
                if sh.closed.load(Ordering::SeqCst) {
                    break;
                }
                let member = msg.header().member().map(|m| m.to_string()).unwrap_or_default();
                match member.as_str() {
                    "SelectionOwnerChanged" => {
                        if let Ok((_, o)) = msg.body().deserialize::<(OwnedObjectPath, Results)>() {
                            let mine = o.get("session_is_owner").map(|v| matches!(&**v, Value::Bool(true))).unwrap_or(false);
                            if !mine {
                                let text = o.get("mime_types").map(|v| format!("{:?}", &**v).contains("text/plain")).unwrap_or(false);
                                sh.foreign_text.store(text, Ordering::SeqCst);
                                sh.change_count.fetch_add(1, Ordering::SeqCst);
                            } else {
                                sh.foreign_text.store(false, Ordering::SeqCst);
                            }
                        }
                    }
                    "SelectionTransfer" => {
                        if let Ok((s, _mime, serial)) = msg.body().deserialize::<(OwnedObjectPath, String, u32)>() {
                            if s == path {
                                serve_transfer(&conn, &path, serial, &sh);
                            }
                        }
                    }
                    _ => {}
                }
            }
        });
        Ok(())
    }
}

fn serve_transfer(conn: &Connection, path: &OwnedObjectPath, serial: u32, sh: &Shared) {
    let text = sh.owned_text.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let mut ok = false;
    // xdg-desktop-portal-gnome may not have registered the transfer yet when the signal reaches
    // us (SelectionWrite then fails with "Transfer serial N doesn't match" and can take the portal
    // down): give it a moment first.
    std::thread::sleep(Duration::from_millis(250));
    if let Some(text) = text {
        if let Ok(msg) = call(conn, CB, "SelectionWrite", (path.clone(), serial), CALL_TIMEOUT) {
            if let Ok(fd) = msg.body().deserialize::<zbus::zvariant::OwnedFd>() {
                use std::io::Write;
                let owned: std::os::fd::OwnedFd = fd.into();
                let mut f = std::fs::File::from(owned);
                ok = f.write_all(text.as_bytes()).is_ok();
            }
        }
    }
    let _ = call(conn, CB, "SelectionWriteDone", (path.clone(), serial, ok), CALL_TIMEOUT);
}

/// Read a pipe to EOF on a helper thread so a stalled selection owner cannot hang us.
fn read_fd_text(fd: std::os::fd::OwnedFd, timeout: Duration) -> Result<String> {
    use std::io::Read;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut f = std::fs::File::from(fd);
        let mut buf = Vec::new();
        let r = f.read_to_end(&mut buf).map(|_| buf);
        let _ = tx.send(r);
    });
    match rx.recv_timeout(timeout) {
        Ok(Ok(buf)) => Ok(String::from_utf8_lossy(&buf).into_owned()),
        Ok(Err(e)) => Err(dbus_err("reading clipboard", e)),
        Err(_) => Err(err("timed out reading the clipboard from its owner")),
    }
}

/// Map a global logical point to `(stream, stream-relative x, y)`; points outside every stream are
/// clamped into the nearest one. `None` when there are no streams.
pub fn map_point<'a>(streams: &'a [Stream], gx: f64, gy: f64) -> Option<(&'a Stream, f64, f64)> {
    let inside = streams
        .iter()
        .find(|s| gx >= s.x as f64 && gy >= s.y as f64 && gx < (s.x + s.w) as f64 && gy < (s.y + s.h) as f64);
    let s = inside.or_else(|| {
        streams.iter().min_by(|a, b| {
            let d = |s: &Stream| {
                let dx = (gx.clamp(s.x as f64, (s.x + s.w) as f64) - gx).abs();
                let dy = (gy.clamp(s.y as f64, (s.y + s.h) as f64) - gy).abs();
                dx * dx + dy * dy
            };
            d(a).partial_cmp(&d(b)).unwrap_or(std::cmp::Ordering::Equal)
        })
    })?;
    let rx = (gx - s.x as f64).clamp(0.0, (s.w - 1).max(0) as f64);
    let ry = (gy - s.y as f64).clamp(0.0, (s.h - 1).max(0) as f64);
    Some((s, rx, ry))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn two() -> Vec<Stream> {
        vec![
            Stream { node_id: 1, x: 0, y: 0, w: 1920, h: 1080 },
            Stream { node_id: 2, x: 1920, y: 0, w: 1280, h: 800 },
        ]
    }

    #[test]
    fn maps_to_right_stream() {
        let s = two();
        let (st, x, y) = map_point(&s, 100.0, 50.0).unwrap();
        assert_eq!((st.node_id, x, y), (1, 100.0, 50.0));
        let (st, x, y) = map_point(&s, 2000.0, 10.0).unwrap();
        assert_eq!((st.node_id, x, y), (2, 80.0, 10.0));
    }

    #[test]
    fn clamps_outside() {
        let s = two();
        let (st, x, y) = map_point(&s, 5000.0, 5000.0).unwrap();
        assert_eq!((st.node_id, x, y), (2, 1279.0, 799.0));
        assert!(map_point(&[], 0.0, 0.0).is_none());
    }
}

#[allow(dead_code)]
fn _types(_: OwnedValue) {}
