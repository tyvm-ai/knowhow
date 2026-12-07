//! Pure-Rust keymap for `zwp_virtual_keyboard_v1` (no libxkbcommon link needed).
//!
//! We generate an XKB text keymap whose keycodes are `evdev + 8`, containing a
//! fixed US layout plus a pool of dynamic "slots" (evdev 200..=254) that carry
//! arbitrary unicode characters. Typing an unmapped character allocates a slot
//! and re-uploads the keymap.

use crate::keys::Key;

pub const KEY_ESC: u32 = 1;
pub const KEY_BACKSPACE: u32 = 14;
pub const KEY_TAB: u32 = 15;
pub const KEY_ENTER: u32 = 28;
pub const KEY_LEFTCTRL: u32 = 29;
pub const KEY_LEFTSHIFT: u32 = 42;
pub const KEY_LEFTALT: u32 = 56;
pub const KEY_SPACE: u32 = 57;
pub const KEY_CAPSLOCK: u32 = 58;
pub const KEY_LEFTMETA: u32 = 125;

pub const SLOT_FIRST: u32 = 200;
pub const SLOT_LAST: u32 = 247;

/// XKB modifier bits as used in `zwp_virtual_keyboard_v1.modifiers`.
pub const MOD_SHIFT: u32 = 1;
pub const MOD_LOCK: u32 = 2;
pub const MOD_CTRL: u32 = 4;
pub const MOD_ALT: u32 = 8;
pub const MOD_META: u32 = 64;

/// (evdev code, unshifted, shifted) for printable US keys.
pub fn printable_table() -> Vec<(u32, char, char)> {
    let mut v = Vec::new();
    let rows: [(u32, &str, &str); 4] = [
        (2, "1234567890-=", "!@#$%^&*()_+"),
        (16, "qwertyuiop[]", "QWERTYUIOP{}"),
        (30, "asdfghjkl;'", "ASDFGHJKL:\""),
        (44, "zxcvbnm,./", "ZXCVBNM<>?"),
    ];
    for (start, lo, hi) in rows {
        for (i, (l, h)) in lo.chars().zip(hi.chars()).enumerate() {
            v.push((start + i as u32, l, h));
        }
    }
    v.push((41, '`', '~'));
    v.push((43, '\\', '|'));
    v.push((KEY_SPACE, ' ', ' '));
    v
}

/// (evdev code, xkb keysym name) for non-printable keys.
fn named_keys() -> Vec<(u32, String)> {
    let mut v: Vec<(u32, String)> = vec![
        (KEY_ESC, "Escape".into()),
        (KEY_BACKSPACE, "BackSpace".into()),
        (KEY_TAB, "Tab".into()),
        (KEY_ENTER, "Return".into()),
        (KEY_LEFTCTRL, "Control_L".into()),
        (KEY_LEFTSHIFT, "Shift_L".into()),
        (KEY_LEFTALT, "Alt_L".into()),
        (KEY_CAPSLOCK, "Caps_Lock".into()),
        (KEY_LEFTMETA, "Super_L".into()),
        (110, "Insert".into()),
        (111, "Delete".into()),
        (102, "Home".into()),
        (107, "End".into()),
        (104, "Prior".into()),
        (109, "Next".into()),
        (103, "Up".into()),
        (105, "Left".into()),
        (106, "Right".into()),
        (108, "Down".into()),
        (87, "F11".into()),
        (88, "F12".into()),
    ];
    for i in 0..10u32 {
        v.push((59 + i, format!("F{}", i + 1)));
    }
    for i in 0..12u32 {
        v.push((183 + i, format!("F{}", i + 13)));
    }
    v
}

fn cp(c: char) -> String {
    format!("U{:04X}", c as u32)
}

/// Evdev code for a non-char key.
pub fn named_code(k: Key) -> Option<u32> {
    Some(match k {
        Key::Control => KEY_LEFTCTRL,
        Key::Alt => KEY_LEFTALT,
        Key::Shift => KEY_LEFTSHIFT,
        Key::Meta => KEY_LEFTMETA,
        Key::Enter => KEY_ENTER,
        Key::Tab => KEY_TAB,
        Key::Space => KEY_SPACE,
        Key::Backspace => KEY_BACKSPACE,
        Key::Delete => 111,
        Key::Escape => KEY_ESC,
        Key::Insert => 110,
        Key::CapsLock => KEY_CAPSLOCK,
        Key::Left => 105,
        Key::Right => 106,
        Key::Up => 103,
        Key::Down => 108,
        Key::Home => 102,
        Key::End => 107,
        Key::PageUp => 104,
        Key::PageDown => 109,
        Key::F(n @ 1..=10) => 58 + n as u32,
        Key::F(11) => 87,
        Key::F(12) => 88,
        Key::F(n @ 13..=24) => 183 + (n as u32 - 13),
        _ => return None,
    })
}

/// Modifier bit contributed by a key's evdev code.
pub fn mod_bit(code: u32) -> u32 {
    match code {
        KEY_LEFTSHIFT => MOD_SHIFT,
        KEY_LEFTCTRL => MOD_CTRL,
        KEY_LEFTALT => MOD_ALT,
        KEY_LEFTMETA => MOD_META,
        _ => 0,
    }
}

/// Dynamic-slot allocator + keymap generator.
#[derive(Default)]
pub struct KeyMap {
    slots: Vec<char>,
    /// Bumped whenever the keymap text changes (so callers know to re-upload).
    pub generation: u64,
}

impl KeyMap {
    pub fn new() -> Self {
        KeyMap { slots: Vec::new(), generation: 1 }
    }

    /// Resolve a character to `(evdev code, needs_shift, keymap_changed)`.
    pub fn resolve_char(&mut self, c: char) -> (u32, bool, bool) {
        match c {
            '\n' | '\r' => return (KEY_ENTER, false, false),
            '\t' => return (KEY_TAB, false, false),
            _ => {}
        }
        for (code, lo, hi) in printable_table() {
            if c == lo {
                return (code, false, false);
            }
            if c == hi {
                return (code, true, false);
            }
        }
        if let Some(i) = self.slots.iter().position(|&s| s == c) {
            return (SLOT_FIRST + i as u32, false, false);
        }
        let cap = (SLOT_LAST - SLOT_FIRST + 1) as usize;
        if self.slots.len() >= cap {
            self.slots.clear();
        }
        self.slots.push(c);
        self.generation += 1;
        (SLOT_FIRST + (self.slots.len() - 1) as u32, false, true)
    }

    /// Resolve a `Key` (for hold/release use) to `(evdev code, needs_shift)`.
    pub fn resolve_key(&mut self, k: Key) -> Option<(u32, bool, bool)> {
        match k {
            Key::Char(c) => Some(self.resolve_char(c)),
            other => named_code(other).map(|c| (c, false, false)),
        }
    }
}


impl KeyMap {
    /// Full XKB text keymap (keycode = evdev + 8).
    pub fn to_xkb(&self) -> String {
        let mut codes = String::new();
        let mut syms = String::new();
        let mut all: Vec<(u32, String)> = Vec::new();
        for (code, lo, hi) in printable_table() {
            if lo == hi {
                all.push((code, format!("[ {} ]", cp(lo))));
            } else {
                all.push((code, format!("[ {}, {} ]", cp(lo), cp(hi))));
            }
        }
        for (code, name) in named_keys() {
            all.push((code, format!("[ {} ]", name)));
        }
        for (i, c) in self.slots.iter().enumerate() {
            all.push((SLOT_FIRST + i as u32, format!("[ {} ]", cp(*c))));
        }
        for (code, def) in &all {
            codes.push_str(&format!("    <K{}> = {};\n", code, code + 8));
            syms.push_str(&format!("    key <K{}> {{ {} }};\n", code, def));
        }
        format!(
            "xkb_keymap {{\n\
             xkb_keycodes \"knowhow\" {{\n    minimum = 8;\n    maximum = 255;\n{codes}}};\n\
             xkb_types \"knowhow\" {{ include \"complete\" }};\n\
             xkb_compat \"knowhow\" {{ include \"complete\" }};\n\
             xkb_symbols \"knowhow\" {{\n{syms}\
             \x20   modifier_map Shift {{ <K{ls}> }};\n\
             \x20   modifier_map Lock {{ <K{cl}> }};\n\
             \x20   modifier_map Control {{ <K{lc}> }};\n\
             \x20   modifier_map Mod1 {{ <K{la}> }};\n\
             \x20   modifier_map Mod4 {{ <K{lm}> }};\n\
             }};\n\
             }};\n",
            codes = codes,
            syms = syms,
            ls = KEY_LEFTSHIFT,
            cl = KEY_CAPSLOCK,
            lc = KEY_LEFTCTRL,
            la = KEY_LEFTALT,
            lm = KEY_LEFTMETA,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_ascii_and_slots() {
        let mut km = KeyMap::new();
        assert_eq!(km.resolve_char('a'), (30, false, false));
        assert_eq!(km.resolve_char('A'), (30, true, false));
        assert_eq!(km.resolve_char('!'), (2, true, false));
        let (c, s, ch) = km.resolve_char('é');
        assert_eq!((c, s, ch), (SLOT_FIRST, false, true));
        assert_eq!(km.resolve_char('é'), (SLOT_FIRST, false, false));
        let xkb = km.to_xkb();
        assert!(xkb.contains("U00E9"));
        assert!(xkb.contains("modifier_map Shift { <K42> };"));
    }
}
