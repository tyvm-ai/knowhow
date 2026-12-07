//! Persistence of the RemoteDesktop `restore_token` so the user only approves once.
//! File: `$XDG_CONFIG_HOME/knowhow/computer-portal.json` (fallback `~/.config/knowhow/...`).
//! Format: `{"restore_token":"..."}` (tiny, hand-parsed: no serde_json dependency).

use std::path::PathBuf;

pub fn token_path() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .filter(|v| !v.is_empty())
                .map(|h| PathBuf::from(h).join(".config"))
        })?;
    Some(base.join("knowhow").join("computer-portal.json"))
}

pub fn encode(token: &str) -> String {
    let mut esc = String::new();
    for c in token.chars() {
        match c {
            '"' => esc.push_str("\\\""),
            '\\' => esc.push_str("\\\\"),
            c if (c as u32) < 0x20 => {}
            c => esc.push(c),
        }
    }
    format!("{{\"restore_token\":\"{esc}\"}}\n")
}

pub fn decode(s: &str) -> Option<String> {
    let key = "\"restore_token\"";
    let rest = &s[s.find(key)? + key.len()..];
    let rest = rest.trim_start().strip_prefix(':')?.trim_start().strip_prefix('"')?;
    let mut out = String::new();
    let mut it = rest.chars();
    while let Some(c) = it.next() {
        match c {
            '"' => return if out.is_empty() { None } else { Some(out) },
            '\\' => out.push(it.next()?),
            c => out.push(c),
        }
    }
    None
}

pub fn load() -> Option<String> {
    decode(&std::fs::read_to_string(token_path()?).ok()?)
}

/// Best effort (a read-only home must not break input); file is chmod 600.
pub fn save(token: &str) {
    let Some(p) = token_path() else { return };
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if std::fs::write(&p, encode(token)).is_ok() {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        for t in ["abc-123", "a\"b\\c", "uuid 1234"] {
            assert_eq!(decode(&encode(t)).as_deref(), Some(t));
        }
    }

    #[test]
    fn decode_rejects_garbage() {
        assert_eq!(decode(""), None);
        assert_eq!(decode("{}"), None);
        assert_eq!(decode("{\"restore_token\":\"\"}"), None);
        assert_eq!(decode("{\"restore_token\":\"unterminated"), None);
        assert_eq!(decode("{\"restore_token\": 5}"), None);
    }
}
