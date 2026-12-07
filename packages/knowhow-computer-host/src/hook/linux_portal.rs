//! Wayland hook via `org.freedesktop.portal.GlobalShortcuts` (KDE Plasma,
//! GNOME 48+, Hyprland). The compositor owns the key grab: we *bind* named
//! shortcuts (the kill chord + every registered hotkey) and get
//! Activated/Deactivated signals. Those are turned into synthetic
//! modifier/key events for the normal `Tracker`, so matching, kill switch and
//! `hotkeyDone` logic are shared with the other backends.
//!
//! Notes: the compositor may show a one-time "assign shortcuts" dialog and the
//! user can rebind/deny; bound chords are *consumed* by the compositor (the
//! focused app does not see them). Changing the hotkey table re-creates the
//! session (polled once a second), as BindShortcuts is once-per-session.
//! Only chords with a modifier-free key or any combination of ctrl/alt/shift/
//! meta can be requested; the compositor decides the final trigger.

use super::linux::{classify, code_for_key, mod_code};
use super::HookCtx;
use crate::chord::{self, Chord, Key};
use crate::hotkeys::{KeyEvent, Kind};
use std::collections::{BTreeMap, HashMap};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use zbus::blocking::{Connection, MessageIterator};
use zbus::message::Type as MsgType;
use zbus::zvariant::{ObjectPath, OwnedValue, Value};
use zbus::MatchRule;

const DEST: &str = "org.freedesktop.portal.Desktop";
const PATH: &str = "/org/freedesktop/portal/desktop";
const IFACE: &str = "org.freedesktop.portal.GlobalShortcuts";
const REQ_IFACE: &str = "org.freedesktop.portal.Request";

type Opts = HashMap<String, Value<'static>>;
type Results = HashMap<String, OwnedValue>;

/// xdg-shortcuts trigger syntax, e.g. `CTRL+ALT+Escape`.
pub fn trigger(c: &Chord) -> String {
    let mut p: Vec<String> = Vec::new();
    for (bit, n) in [(chord::CTRL, "CTRL"), (chord::ALT, "ALT"), (chord::SHIFT, "SHIFT"), (chord::META, "LOGO")] {
        if c.mods.has(bit) {
            p.push(n.into());
        }
    }
    p.push(match c.key {
        Key::Char(ch) => ch.to_string(),
        Key::F(n) => format!("F{n}"),
        Key::Esc => "Escape".into(),
        Key::Enter => "Return".into(),
        Key::Space => "space".into(),
        Key::Tab => "Tab".into(),
        Key::Backspace => "BackSpace".into(),
        Key::Delete => "Delete".into(),
        Key::Insert => "Insert".into(),
        Key::Left => "Left".into(),
        Key::Up => "Up".into(),
        Key::Right => "Right".into(),
        Key::Down => "Down".into(),
        Key::Home => "Home".into(),
        Key::End => "End".into(),
        Key::PageUp => "Page_Up".into(),
        Key::PageDown => "Page_Down".into(),
    });
    p.join("+")
}

fn token(prefix: &str) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    format!("{prefix}_{}_{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed))
}

fn sender_token(c: &Connection) -> String {
    c.unique_name().map(|n| n.as_str().trim_start_matches(':').replace('.', "_")).unwrap_or_default()
}

fn signals(c: &Connection, iface: &str, member: &str, path: Option<&str>) -> Result<MessageIterator, String> {
    let e = |e: zbus::Error| format!("match rule: {e}");
    let mut b = MatchRule::builder().msg_type(MsgType::Signal).interface(iface.to_string()).map_err(e)?;
    b = b.member(member.to_string()).map_err(e)?;
    if let Some(p) = path {
        b = b.path(p.to_string()).map_err(e)?;
    }
    MessageIterator::for_match_rule(b.build(), c, Some(64)).map_err(|e| format!("subscribe: {e}"))
}

/// Call a portal method that answers through a Request.Response signal.
fn request<B>(c: &Connection, method: &str, handle_token: &str, body: &B, wait: Duration) -> Result<Results, String>
where
    B: serde::ser::Serialize + zbus::zvariant::DynamicType + Sync,
{
    let path = format!("{PATH}/request/{}/{}", sender_token(c), handle_token);
    let mut sigs = signals(c, REQ_IFACE, "Response", Some(&path))?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(match sigs.next() {
            Some(Ok(m)) => m.body().deserialize::<(u32, Results)>().map_err(|e| e.to_string()),
            Some(Err(e)) => Err(e.to_string()),
            None => Err("connection closed".into()),
        });
    });
    c.call_method(Some(DEST), PATH, Some(IFACE), method, body).map_err(|e| format!("{method}: {e}"))?;
    match rx.recv_timeout(wait) {
        Ok(Ok((0, r))) => Ok(r),
        Ok(Ok((1, _))) => Err(format!("{method}: denied/cancelled by the user")),
        Ok(Ok((n, _))) => Err(format!("{method}: failed (response {n})")),
        Ok(Err(e)) => Err(format!("{method}: {e}")),
        Err(_) => Err(format!("{method}: no response within {}s", wait.as_secs())),
    }
}

fn create_session(c: &Connection) -> Result<String, String> {
    let (ht, st) = (token("kh"), token("khs"));
    let mut o: Opts = HashMap::new();
    o.insert("handle_token".into(), Value::from(ht.clone()));
    o.insert("session_handle_token".into(), Value::from(st));
    let r = request(c, "CreateSession", &ht, &(o,), Duration::from_secs(15))?;
    let v = r.get("session_handle").ok_or("CreateSession: no session_handle")?;
    // Newer portals send an object path, older ones a string.
    if let Ok(p) = <&str>::try_from(&**v) {
        return Ok(p.to_string());
    }
    if let Ok(p) = ObjectPath::try_from(&**v) {
        return Ok(p.to_string());
    }
    Err("CreateSession: unreadable session_handle".into())
}

fn bind(c: &Connection, session: &str, shortcuts: &BTreeMap<String, Chord>, wait: Duration) -> Result<(), String> {
    let ht = token("khb");
    let mut list: Vec<(String, Opts)> = Vec::new();
    for (id, ch) in shortcuts {
        let mut o: Opts = HashMap::new();
        o.insert("description".into(), Value::from(if id == "kill" { "knowhow: stop all automations".to_string() } else { format!("knowhow: {id}") }));
        o.insert("preferred_trigger".into(), Value::from(trigger(ch)));
        list.push((id.clone(), o));
    }
    let mut o: Opts = HashMap::new();
    o.insert("handle_token".into(), Value::from(ht.clone()));
    let sess = ObjectPath::try_from(session.to_string()).map_err(|e| e.to_string())?;
    request(c, "BindShortcuts", &ht, &(sess, list, "", o), wait).map(|_| ())
}

fn close_session(c: &Connection, session: &str) {
    let _ = c.call_method(Some(DEST), session, Some("org.freedesktop.portal.Session"), "Close", &());
}

/// Wanted shortcuts: id -> chord. `kill` + `owner\u{1f}id` for each registration.
fn wanted(ctx: &HookCtx) -> BTreeMap<String, Chord> {
    let mut m = BTreeMap::new();
    if let Ok(t) = ctx.tracker.lock() {
        m.insert("kill".to_string(), t.kill_chord());
    }
    if let Ok(t) = ctx.table.read() {
        for r in &t.regs {
            if !t.suspended.contains(&r.owner) {
                m.insert(format!("{}/{}", r.owner, r.id), r.chord);
            }
        }
    }
    m
}

/// Feed one portal activation into the tracker as modifier+key events.
fn feed(ctx: &HookCtx, ch: &Chord, down: bool) {
    let mods: Vec<u8> = [chord::CTRL, chord::ALT, chord::SHIFT, chord::META].into_iter().filter(|b| ch.mods.has(*b)).collect();
    let Some(kc) = code_for_key(ch.key) else { return };
    let ev = |code: u32, down: bool| KeyEvent { code, down, kind: classify(code) };
    if down {
        for b in &mods {
            ctx.handle(ev(mod_code(*b), true));
        }
        ctx.handle(KeyEvent { code: kc, down: true, kind: Kind::Key(ch.key) });
    } else {
        ctx.handle(KeyEvent { code: kc, down: false, kind: Kind::Key(ch.key) });
        for b in mods.iter().rev() {
            ctx.handle(ev(mod_code(*b), false));
        }
    }
}

pub fn start(ctx: HookCtx) -> Result<(), String> {
    let conn = Connection::session().map_err(|e| format!("no D-Bus session bus: {e}"))?;
    // Probe: does the portal offer GlobalShortcuts at all?
    let probe = conn.call_method(
        Some(DEST),
        PATH,
        Some("org.freedesktop.DBus.Properties"),
        "Get",
        &(IFACE.to_string(), "version".to_string()),
    );
    if let Err(e) = probe {
        return Err(format!("GlobalShortcuts portal not available ({e})"));
    }
    let ctx = Arc::new(ctx);
    let current: Arc<Mutex<(String, BTreeMap<String, Chord>)>> = Arc::new(Mutex::new((String::new(), BTreeMap::new())));
    // Initial session + kill-switch bind, synchronous so a refusal is a start() error.
    let session = create_session(&conn)?;
    let want = wanted(&ctx);
    bind(&conn, &session, &want, Duration::from_secs(30))?;
    *current.lock().unwrap() = (session, want);

    // Signal pump.
    for (name, down) in [("act", true), ("deact", false)] {
        let it = signals(&conn, IFACE, if down { "Activated" } else { "Deactivated" }, None)?;
        let (ctx, current) = (ctx.clone(), current.clone());
        std::thread::Builder::new()
            .name(format!("kh-hook-portal-{name}"))
            .spawn(move || {
                for m in it.flatten() {
                    let body = m.body();
                    let Ok((sess, id, _ts, _o)) = body.deserialize::<(ObjectPath, String, u64, Results)>() else { continue };
                    let cur = current.lock().unwrap();
                    if cur.0 != sess.as_str() {
                        continue;
                    }
                    if let Some(ch) = cur.1.get(&id).copied() {
                        drop(cur);
                        feed(&ctx, &ch, down);
                    }
                }
            })
            .map_err(|e| e.to_string())?;
    }
    // Rebind when the table changes.
    std::thread::Builder::new()
        .name("kh-hook-portal-sync".into())
        .spawn(move || loop {
            std::thread::sleep(Duration::from_secs(1));
            let want = wanted(&ctx);
            if want == current.lock().unwrap().1 {
                continue;
            }
            let old = current.lock().unwrap().0.clone();
            close_session(&conn, &old);
            // Publish the new session *before* binding: activations can arrive right after the portal
            // acknowledges the bind, possibly before this thread wakes up again.
            let res = create_session(&conn).and_then(|s| {
                *current.lock().unwrap() = (s.clone(), want.clone());
                bind(&conn, &s, &want, Duration::from_secs(30))
            });
            match res {
                Ok(()) => {}
                Err(e) => {
                    current.lock().unwrap().1 = BTreeMap::new();
                    eprintln!("knowhow-computer-host: portal hotkey rebind failed: {e}");
                    std::thread::sleep(Duration::from_secs(10));
                }
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(())
}
