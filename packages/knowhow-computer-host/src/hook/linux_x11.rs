//! X11 hook via the XRecord extension: every key press/release the server
//! delivers, for all clients, regardless of focus, NumLock/CapsLock state or
//! layout (we see raw keycodes, `evdev = keycode - 8`).
//!
//! XRecord is observe-only: a matched chord is *not* swallowed (the focused
//! application still receives it). It also cannot tell XTest-injected keys
//! from real ones, so `INJECT_MARKER` filtering is not possible here.
//! Works on XWayland too, but there it only sees XWayland clients' keys.

use super::{linux::classify, HookCtx};
use crate::hotkeys::KeyEvent;
use x11rb::connection::{Connection, RequestConnection};
use x11rb::wrapper::ConnectionExt as _;
use x11rb::protocol::record::{self, ConnectionExt as _};
use x11rb::protocol::xproto::{KEY_PRESS_EVENT, KEY_RELEASE_EVENT};
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::rust_connection::RustConnection;

pub fn start(ctx: HookCtx) -> Result<(), String> {
    let (ctl, _) = RustConnection::connect(None).map_err(|e| format!("cannot connect to the X server: {e}"))?;
    let (data, _) = RustConnection::connect(None).map_err(|e| format!("cannot connect to the X server: {e}"))?;
    if ctl
        .extension_information(record::X11_EXTENSION_NAME)
        .map_err(|e| e.to_string())?
        .is_none()
    {
        return Err("the X server has no RECORD extension (needed for global hotkeys); \
                    enable it in xorg.conf (Section \"Extensions\")"
            .into());
    }
    let rc = ctl.generate_id().map_err(|e| e.to_string())?;
    let range = record::Range {
        device_events: record::Range8 { first: KEY_PRESS_EVENT, last: KEY_RELEASE_EVENT },
        ..Default::default()
    };
    ctl.record_create_context(rc, 0, &[record::CS::ALL_CLIENTS.into()], &[range])
        .map_err(|e| e.to_string())?
        .check()
        .map_err(|e| format!("XRecordCreateContext failed: {e}"))?;
    // Make sure the context exists server-side before the data connection enables it.
    ctl.sync().map_err(|e| e.to_string())?;
    let (rtx, rrx) = std::sync::mpsc::channel::<Result<(), String>>();
    std::thread::Builder::new()
        .name("kh-hook-x11".into())
        .spawn(move || {
            let _keep = ctl; // control connection must stay open
            let cookie = match data.record_enable_context(rc) {
                Ok(c) => c,
                Err(e) => {
                    let _ = rtx.send(Err(format!("XRecordEnableContext failed: {e}")));
                    return;
                }
            };
            if let Err(e) = data.flush() {
                let _ = rtx.send(Err(e.to_string()));
                return;
            }
            let _ = rtx.send(Ok(()));
            for reply in cookie {
                let Ok(reply) = reply else { break };
                if reply.category != 0 {
                    continue; // 0 = FromServer; others are start/end markers
                }
                // element_header = 0: plain back-to-back 32-byte core events
                for ev in reply.data.chunks_exact(32) {
                    let down = match ev[0] & 0x7f {
                        KEY_PRESS_EVENT => true,
                        KEY_RELEASE_EVENT => false,
                        _ => continue,
                    };
                    let Some(code) = (ev[1] as u32).checked_sub(8) else { continue };
                    ctx.handle(KeyEvent { code, down, kind: classify(code) });
                }
            }
            eprintln!("knowhow-computer-host: X11 key hook stopped (X connection closed)");
        })
        .map_err(|e| format!("spawn hook thread: {e}"))?;
    rrx.recv().map_err(|_| "hook thread died during startup".to_string())?
}

/// XTest fake key-up for each evdev code (best effort).
pub fn release(codes: &[u32]) {
    let Ok((conn, screen)) = RustConnection::connect(None) else { return };
    let root = conn.setup().roots[screen].root;
    for c in codes.iter().filter(|c| **c > 0 && **c + 8 <= 255) {
        let _ = conn.xtest_fake_input(KEY_RELEASE_EVENT, (*c + 8) as u8, 0, root, 0, 0, 0);
    }
    let _ = conn.sync();
}
