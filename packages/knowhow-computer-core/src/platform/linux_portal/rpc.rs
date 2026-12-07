//! Thin helpers over zbus' blocking API for the xdg-desktop-portal request/response pattern.
//!
//! Portal methods that need user interaction return immediately with a request handle; the real
//! result arrives later as `org.freedesktop.portal.Request.Response(u, a{sv})` on that handle.
//! We pre-compute the handle path from our `handle_token` and subscribe *before* calling, so the
//! signal can never be missed. The wait runs on a helper thread so it can time out (a blocking
//! `MessageIterator` has no timeout of its own).

use std::collections::HashMap;
use std::sync::mpsc;
use std::time::Duration;

use napi::{Error, Result, Status};
use zbus::blocking::{Connection, MessageIterator};
use zbus::message::Type as MsgType;
use zbus::zvariant::{DynamicType, OwnedValue, Value};
use zbus::MatchRule;

pub const PORTAL: &str = "org.freedesktop.portal.Desktop";
pub const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";

pub type Results = HashMap<String, OwnedValue>;

pub fn err(msg: impl Into<String>) -> Error {
    Error::new(Status::GenericFailure, msg.into())
}

pub fn dbus_err(what: &str, e: impl std::fmt::Display) -> Error {
    err(format!("{what}: {e}"))
}

/// `:1.42` → `1_42` (the sender component of portal request/session handle paths).
pub fn sender_token(conn: &Connection) -> String {
    conn.unique_name()
        .map(|n| n.as_str().trim_start_matches(':').replace('.', "_"))
        .unwrap_or_default()
}

pub fn new_token(prefix: &str) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    let n = N.fetch_add(1, Ordering::Relaxed);
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{prefix}_{}_{n}_{t:x}", std::process::id())
}

/// Subscribe to a signal (owned, `Send`, match rule already registered with the bus).
pub fn subscribe(conn: &Connection, path: &str, iface: &str, member: &str) -> Result<MessageIterator> {
    let rule = MatchRule::builder()
        .msg_type(MsgType::Signal)
        .interface(iface.to_string())
        .map_err(|e| dbus_err("match rule", e))?
        .member(member.to_string())
        .map_err(|e| dbus_err("match rule", e))?
        .path(path.to_string())
        .map_err(|e| dbus_err("match rule", e))?
        .build();
    MessageIterator::for_match_rule(rule, conn, Some(64)).map_err(|e| dbus_err("subscribe", e))
}

/// Subscribe to every signal of `iface` (optionally one member) on any object path.
pub fn subscribe_iface(conn: &Connection, iface: &str, member: Option<&str>) -> Result<MessageIterator> {
    let b = MatchRule::builder()
        .msg_type(MsgType::Signal)
        .interface(iface.to_string())
        .map_err(|e| dbus_err("match rule", e))?;
    let rule = match member {
        Some(m) => b.member(m.to_string()).map_err(|e| dbus_err("match rule", e))?.build(),
        None => b.build(),
    };
    MessageIterator::for_match_rule(rule, conn, Some(256)).map_err(|e| dbus_err("subscribe", e))
}

/// Call `iface.method(body)` on the portal and wait for its `Response` signal.
/// `body` must already contain `handle_token == token` in its options dict.
/// Returns the `a{sv}` results; errors on response code != 0 or timeout.
pub fn request<B>(
    conn: &Connection,
    iface: &str,
    method: &str,
    token: &str,
    body: B,
    timeout: Duration,
    waiting_msg: &str,
) -> Result<Results>
where
    B: serde::ser::Serialize + DynamicType + Send + 'static,
{
    let path = format!("/org/freedesktop/portal/desktop/request/{}/{}", sender_token(conn), token);
    let mut sigs = subscribe(conn, &path, "org.freedesktop.portal.Request", "Response")?;
    let (tx, rx) = mpsc::channel::<std::result::Result<(u32, Results), String>>();
    std::thread::spawn(move || {
        let out = match sigs.next() {
            Some(Ok(msg)) => msg
                .body()
                .deserialize::<(u32, Results)>()
                .map_err(|e| format!("bad Response body: {e}")),
            Some(Err(e)) => Err(e.to_string()),
            None => Err("connection closed".to_string()),
        };
        let _ = tx.send(out);
    });
    // The Request handle returned by the call should equal our predicted path (xdg-desktop-portal
    // >= 0.9 honours handle_token), so we do not need to look at the reply body.
    if let Err(e) = call(conn, iface, method, body, CALL_TIMEOUT) {
        return Err(e);
    }
    match rx.recv_timeout(timeout) {
        Ok(Ok((0, res))) => Ok(res),
        Ok(Ok((1, _))) => Err(err(format!("{iface}.{method}: the user cancelled/denied the portal dialog"))),
        Ok(Ok((c, _))) => Err(err(format!("{iface}.{method}: portal request failed (response code {c})"))),
        Ok(Err(e)) => Err(err(format!("{iface}.{method}: {e}"))),
        Err(_) => {
            // Ask the portal to dismiss the dialog we gave up on.
            let (c, p) = (conn.clone(), path.clone());
            std::thread::spawn(move || {
                let _ = c.call_method(Some(PORTAL), p.as_str(), Some("org.freedesktop.portal.Request"), "Close", &());
            });
            Err(err(format!("{waiting_msg} (timed out after {} ms)", timeout.as_millis())))
        }
    }
}

/// Options dict helper: `{"handle_token": token}`; callers insert more entries.
pub type Opts = HashMap<String, Value<'static>>;

pub fn opts(token: &str) -> Opts {
    let mut m = HashMap::new();
    m.insert("handle_token".to_string(), Value::from(token.to_string()));
    m
}

/// A single plain method call on the portal with a hard timeout (a hung portal must not hang us).
/// The call runs on a helper thread; on timeout the thread is abandoned.
pub fn call<B>(conn: &Connection, iface: &str, method: &str, body: B, timeout: Duration) -> Result<zbus::Message>
where
    B: serde::ser::Serialize + DynamicType + Send + 'static,
{
    let (tx, rx) = mpsc::channel();
    let (c, i, m) = (conn.clone(), iface.to_string(), method.to_string());
    std::thread::spawn(move || {
        let r = c.call_method(Some(PORTAL), PORTAL_PATH, Some(i.as_str()), m.as_str(), &body);
        let _ = tx.send(r);
    });
    match rx.recv_timeout(timeout) {
        Ok(Ok(msg)) => Ok(msg),
        Ok(Err(e)) => Err(dbus_err(&format!("{iface}.{method}"), e)),
        Err(_) => Err(err(format!("{iface}.{method}: no reply from the portal within {} ms", timeout.as_millis()))),
    }
}

pub const CALL_TIMEOUT: Duration = Duration::from_secs(15);

/// Read a property (`org.freedesktop.DBus.Properties.Get`) from the portal object.
pub fn get_prop(conn: &Connection, iface: &str, prop: &str) -> Result<OwnedValue> {
    let msg = call(
        conn,
        "org.freedesktop.DBus.Properties",
        "Get",
        (iface.to_string(), prop.to_string()),
        CALL_TIMEOUT,
    )?;
    let v: OwnedValue = msg.body().deserialize().map_err(|e| dbus_err("Get body", e))?;
    Ok(v)
}

pub fn get_u32_prop(conn: &Connection, iface: &str, prop: &str) -> Result<u32> {
    let v = get_prop(conn, iface, prop)?;
    u32::try_from(&*v).map_err(|e| dbus_err(&format!("{iface}.{prop} type"), e))
}
