//! Linux keyboard hook: backend selection + the key-code tables.
//!
//! Key codes in this module are *Linux input event codes* (`KEY_*` from
//! `linux/input-event-codes.h`, i.e. physical key positions, layout
//! independent). The X11 server numbers keys `evdev + 8`, which
//! `linux_x11` converts. So a chord like `ctrl+alt+z` means the key at the
//! physical QWERTY "Z" position, on every backend.
//!
//! Backends (observe-only on all of them; `consume` is not honoured):
//! * X11 (`DISPLAY`, no `WAYLAND_DISPLAY`): XRecord, system-wide.
//! * Wayland (`WAYLAND_DISPLAY`): xdg-desktop-portal GlobalShortcuts, then
//!   evdev (`/dev/input/event*`, needs the `input` group), then XRecord on
//!   XWayland (only sees XWayland clients; a warning is printed).
//! Override with `KNOWHOW_HOOK_BACKEND=x11|portal|evdev`.

use super::{HookCtx, INJECT_MARKER};
use crate::chord::{self, Key};
use crate::hotkeys::Kind;

pub const KEY_LCTRL: u32 = 29;
pub const KEY_RCTRL: u32 = 97;
pub const KEY_LSHIFT: u32 = 42;
pub const KEY_RSHIFT: u32 = 54;
pub const KEY_LALT: u32 = 56;
pub const KEY_RALT: u32 = 100;
pub const KEY_LMETA: u32 = 125;
pub const KEY_RMETA: u32 = 126;

const MODS: &[(u8, u32, u32)] = &[
    (chord::CTRL, KEY_LCTRL, KEY_RCTRL),
    (chord::ALT, KEY_LALT, KEY_RALT),
    (chord::SHIFT, KEY_LSHIFT, KEY_RSHIFT),
    (chord::META, KEY_LMETA, KEY_RMETA),
];

const LETTERS: &[(u32, &str)] = &[(16, "qwertyuiop"), (30, "asdfghjkl"), (44, "zxcvbnm")];

pub fn classify(code: u32) -> Kind {
    for (bit, l, r) in MODS {
        if code == *l || code == *r {
            return Kind::Mod(*bit);
        }
    }
    for (start, row) in LETTERS {
        if code >= *start && code < start + row.len() as u32 {
            return Kind::Key(Key::Char(row.as_bytes()[(code - start) as usize] as char));
        }
    }
    let key = match code {
        2..=10 => Key::Char((b'1' + (code - 2) as u8) as char),
        11 => Key::Char('0'),
        59..=68 => Key::F((code - 59 + 1) as u8),
        87 => Key::F(11),
        88 => Key::F(12),
        183..=194 => Key::F((code - 183 + 13) as u8),
        1 => Key::Esc,
        28 => Key::Enter,
        57 => Key::Space,
        15 => Key::Tab,
        14 => Key::Backspace,
        111 => Key::Delete,
        110 => Key::Insert,
        105 => Key::Left,
        103 => Key::Up,
        106 => Key::Right,
        108 => Key::Down,
        102 => Key::Home,
        107 => Key::End,
        104 => Key::PageUp,
        109 => Key::PageDown,
        _ => return Kind::Other,
    };
    Kind::Key(key)
}

pub fn code_for_key(key: Key) -> Option<u32> {
    Some(match key {
        Key::Char(c) if c.is_ascii_lowercase() => {
            let (start, row) = LETTERS.iter().find(|(_, r)| r.contains(c))?;
            start + row.find(c)? as u32
        }
        Key::Char('0') => 11,
        Key::Char(c) if c.is_ascii_digit() => 2 + (c as u32 - '1' as u32),
        Key::Char(_) => return None,
        Key::F(n) if (1..=10).contains(&n) => 59 + (n as u32 - 1),
        Key::F(11) => 87,
        Key::F(12) => 88,
        Key::F(n) if (13..=24).contains(&n) => 183 + (n as u32 - 13),
        Key::F(_) => return None,
        Key::Esc => 1,
        Key::Enter => 28,
        Key::Space => 57,
        Key::Tab => 15,
        Key::Backspace => 14,
        Key::Delete => 111,
        Key::Insert => 110,
        Key::Left => 105,
        Key::Up => 103,
        Key::Right => 106,
        Key::Down => 108,
        Key::Home => 102,
        Key::End => 107,
        Key::PageUp => 104,
        Key::PageDown => 109,
    })
}

pub fn mod_code(bit: u8) -> u32 {
    MODS.iter().find(|m| m.0 == bit).map(|m| m.1).unwrap_or(0)
}

/// Release `codes` + all modifiers (XTest fake key-up). Only possible with an
/// X server (X11 or XWayland); a no-op otherwise.
pub fn release_input(codes: &[u32]) {
    let mut all: Vec<u32> = codes.to_vec();
    for (_, l, r) in MODS {
        all.push(*l);
        all.push(*r);
    }
    all.sort_unstable();
    all.dedup();
    super::linux_x11::release(&all);
}

fn env(k: &str) -> Option<String> {
    std::env::var(k).ok().filter(|v| !v.is_empty())
}

pub fn start(ctx: HookCtx) -> Result<(), String> {
    let _ = INJECT_MARKER; // X11/evdev cannot tag input; see README
    let forced = env("KNOWHOW_HOOK_BACKEND").map(|v| v.to_ascii_lowercase());
    match forced.as_deref() {
        Some("x11") => return super::linux_x11::start(ctx),
        Some("portal") => return super::linux_portal::start(ctx),
        Some("evdev") => return super::linux_evdev::start(ctx),
        Some(o) => return Err(format!("KNOWHOW_HOOK_BACKEND={o}: expected x11|portal|evdev")),
        None => {}
    }
    let wayland = env("WAYLAND_DISPLAY").is_some();
    let x11 = env("DISPLAY").is_some();
    if !wayland {
        if x11 {
            return super::linux_x11::start(ctx);
        }
        return Err("no DISPLAY or WAYLAND_DISPLAY: no graphical session, the global hotkey hook cannot be armed".into());
    }
    // Wayland: the contexts are consumed by a successful start, so each
    // backend gets a fresh clone of the shared handles.
    let mut why: Vec<String> = Vec::new();
    match super::linux_portal::start(ctx.share()) {
        Ok(()) => return Ok(()),
        Err(e) => why.push(format!("portal GlobalShortcuts: {e}")),
    }
    match super::linux_evdev::start(ctx.share()) {
        Ok(()) => return Ok(()),
        Err(e) => why.push(format!("evdev: {e}")),
    }
    if x11 {
        eprintln!(
            "knowhow-computer-host: WARNING Wayland session without portal/evdev key access ({}); \
             falling back to XWayland: hotkeys and the kill switch only see keys typed into XWayland windows",
            why.join("; ")
        );
        return super::linux_x11::start(ctx);
    }
    Err(format!(
        "Wayland session: no way to observe global keys ({}). Fix: add your user to the `input` group \
         (then re-login) for the evdev fallback, or run on a compositor with the GlobalShortcuts portal \
         (KDE Plasma 5.27+/6, GNOME 48+, Hyprland)",
        why.join("; ")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn code_tables_round_trip() {
        let mut keys: Vec<Key> = ('a'..='z').chain('0'..='9').map(Key::Char).collect();
        keys.extend((1..=24).map(Key::F));
        keys.extend([
            Key::Esc, Key::Enter, Key::Space, Key::Tab, Key::Backspace, Key::Delete, Key::Insert,
            Key::Left, Key::Up, Key::Right, Key::Down, Key::Home, Key::End, Key::PageUp, Key::PageDown,
        ]);
        for k in keys {
            let c = code_for_key(k).unwrap_or_else(|| panic!("no code for {k:?}"));
            assert_eq!(classify(c), Kind::Key(k), "code {c}");
        }
    }

    #[test]
    fn known_evdev_codes() {
        assert_eq!(code_for_key(Key::Esc), Some(1));
        assert_eq!(code_for_key(Key::Char('z')), Some(44));
        assert_eq!(code_for_key(Key::Char('a')), Some(30));
        assert_eq!(code_for_key(Key::Char('0')), Some(11));
        assert_eq!(classify(KEY_RCTRL), Kind::Mod(chord::CTRL));
        assert_eq!(mod_code(chord::ALT), KEY_LALT);
        assert_eq!(classify(58), Kind::Other); // caps lock
    }

    #[test]
    fn portal_trigger_syntax() {
        let c = chord::Chord::parse_for("ctrl+alt+esc", false).unwrap();
        assert_eq!(super::super::linux_portal::trigger(&c), "CTRL+ALT+Escape");
    }
}
