//! Platform backend selection. Compile-time dispatch picks the native backend
//! for the target OS; unsupported targets get the `StubBackend` so the crate
//! always builds and the TS layer can fall back to the CLI-adapter driver.

use crate::backend::Backend;

pub mod stub;

#[cfg(target_os = "macos")]
pub mod macos;

#[cfg(target_os = "windows")]
pub mod windows;

#[cfg(target_os = "linux")]
pub mod linux_x11;

#[cfg(target_os = "linux")]
pub mod linux_wayland;

#[cfg(target_os = "linux")]
pub mod linux_portal;

#[cfg(target_os = "macos")]
pub mod macos_accessibility;
#[cfg(target_os = "macos")]
pub mod macos_overlay;
#[cfg(target_os = "macos")]
pub mod macos_stream;

/// Construct the backend for the current platform.
pub fn create_backend() -> Box<dyn Backend> {
    #[cfg(target_os = "macos")]
    {
        return Box::new(macos::MacBackend::new());
    }

    #[cfg(target_os = "windows")]
    {
        return Box::new(windows::WinBackend::new());
    }

    #[cfg(target_os = "linux")]
    {
        return create_linux_backend();
    }

    #[allow(unreachable_code)]
    Box::new(stub::StubBackend::new("unknown"))
}

/// Linux backend selection: `KNOWHOW_COMPUTER_BACKEND` (x11|wayland|portal|stub) override, else
/// with WAYLAND_DISPLAY: wlroots Wayland protocols, then the xdg-desktop-portal backend (GNOME/KDE;
/// probe only, no consent dialog), then X11/XWayland (if DISPLAY) with a reason note; without it
/// X11 (if DISPLAY); else a stub with a reason.
#[cfg(target_os = "linux")]
fn create_linux_backend() -> Box<dyn Backend> {
    let env = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
    let forced = env("KNOWHOW_COMPUTER_BACKEND").map(|v| v.to_ascii_lowercase());
    let portal = || -> Box<dyn Backend> {
        match linux_portal::PortalBackend::try_new() {
            Ok(b) => Box::new(b),
            Err(e) => Box::new(stub::StubBackend::with_reason("linux", format!("Portal backend unavailable: {e}"))),
        }
    };
    let x11 = |note: Option<String>| -> Box<dyn Backend> {
        match linux_x11::X11Backend::try_new() {
            Ok(b) => Box::new(b.with_note(note)),
            Err(e) => Box::new(stub::StubBackend::with_reason("linux", format!("X11 backend unavailable: {}", e.reason))),
        }
    };
    match forced.as_deref() {
        Some("stub") => {
            return Box::new(stub::StubBackend::with_reason(
                "linux",
                "KNOWHOW_COMPUTER_BACKEND=stub".to_string(),
            ))
        }
        Some("x11") => return x11(None),
        Some("portal") => return portal(),
        Some("wayland") => {
            return match linux_wayland::WaylandBackend::try_new() {
                Ok(b) => Box::new(b),
                Err(e) => Box::new(stub::StubBackend::with_reason(
                    "linux",
                    format!("Wayland backend unavailable: {e}"),
                )),
            }
        }
        _ => {}
    }
    if env("WAYLAND_DISPLAY").is_some() {
        match linux_wayland::WaylandBackend::try_new() {
            Ok(b) => return Box::new(b),
            Err(e) => {
                let mut why = format!("Wayland backend unavailable ({e})");
                // GNOME/KDE: no wlroots protocols, but the portal can do input + capture.
                match linux_portal::PortalBackend::try_new() {
                    Ok(b) => return Box::new(b),
                    Err(pe) => why = format!("{why}; portal backend unavailable ({pe})"),
                }
                if env("DISPLAY").is_some() {
                    // XWayland / X11 fallback, degradation surfaced in capabilities().reason
                    return x11(Some(format!("{why}; using X11/XWayland fallback")));
                }
                return Box::new(stub::StubBackend::with_reason("linux", why));
            }
        }
    }
    if env("DISPLAY").is_some() {
        return x11(None);
    }
    Box::new(stub::StubBackend::with_reason(
        "linux",
        "no DISPLAY or WAYLAND_DISPLAY: no graphical session to control".to_string(),
    ))
}
