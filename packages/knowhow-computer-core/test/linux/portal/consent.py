#!/usr/bin/env python3
"""Test-only: auto-approve the xdg-desktop-portal-gnome consent dialog in the headless GNOME session.

Keyboard focus never lands on the dialog (and Tab order is awkward), so we drive the *pointer* through
GNOME's own org.gnome.Mutter.RemoteDesktop API (the session lives only as long as THIS D-Bus
connection, hence a long-running helper): wait for the "Remote Desktop" dialog window, switch on
"Allow Remote Interaction", click "Share". Coordinates are relative to the dialog (660x500, centred).
Needs gnome-shell --unsafe-mode (org.gnome.Shell.Eval / Introspect).

Usage: consent.py <token-file>      exits once the token file exists (=> approved) or after 10 min
"""
import sys, os, time, json
import gi
gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib

token_file = sys.argv[1]
bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
RD = "org.gnome.Mutter.RemoteDesktop"
S = RD + ".Session"
SH = "org.gnome.Shell"

def call(path, iface, method, args=None, sig=None, dest=RD):
    return bus.call_sync(dest, path, iface, method, GLib.Variant(sig, args) if sig else None,
                         None, Gio.DBusCallFlags.NONE, 5000, None)

def dialogs():
    ws = call("/org/gnome/Shell/Introspect", "org.gnome.Shell.Introspect", "GetWindows", dest=SH).unpack()[0]
    return [w for w in ws.values() if w.get("title") == "Remote Desktop"]

def pointer():
    r = call("/org/gnome/Shell", SH, "Eval", ("JSON.stringify(global.get_pointer())",), "(s)", dest=SH).unpack()[1]
    return json.loads(json.loads(r) if r.startswith('"') else r)

def screen_size():
    r = call("/org/gnome/Shell", SH, "Eval",
             ("JSON.stringify([global.stage.width, global.stage.height])",), "(s)", dest=SH).unpack()[1]
    return json.loads(json.loads(r) if r.startswith('"') else r)

def switch_on(x, y):
    """Screenshot via GNOME Shell and test whether the pixel at (x, y) is the accent blue (switch ON)."""
    gi.require_version("GdkPixbuf", "2.0")
    from gi.repository import GdkPixbuf
    f = "/tmp/consent-probe.png"
    call("/org/gnome/Shell/Screenshot", "org.gnome.Shell.Screenshot", "Screenshot", (False, False, f), "(bbs)", dest=SH)
    pb = GdkPixbuf.Pixbuf.new_from_file(f)
    i = int(y) * pb.get_rowstride() + int(x) * pb.get_n_channels()
    r, g, b = pb.get_pixels()[i:i + 3]
    return b > 180 and r < 120

path = call("/org/gnome/Mutter/RemoteDesktop", RD, "CreateSession").unpack()[0]
call(path, S, "Start")
print("mutter RD session", path, flush=True)

def goto(x, y):
    for _ in range(3):
        px, py = pointer()[:2]
        call(path, S, "NotifyPointerMotionRelative", (float(x - px), float(y - py)), "(dd)")
        time.sleep(0.25)

def click():
    for down in (True, False):
        call(path, S, "NotifyPointerButton", (272, down), "(ib)")
        time.sleep(0.1)

deadline = time.time() + 600
while time.time() < deadline and not os.path.exists(token_file):
    try:
        if dialogs():
            sw, sh = screen_size()
            cx, cy = sw / 2, sh / 2
            time.sleep(1.0)                      # let the dialog settle
            for attempt in range(6):             # click "Allow Remote Interaction", verify it turned blue
                goto(cx + 257, cy - 77); click()
                time.sleep(0.6)
                if switch_on(cx + 240, cy - 77):
                    break
                print("switch still off, retry", attempt, flush=True)
            goto(cx + 282, cy - 211); click()    # "Share"
            print("clicked Share", flush=True)
            time.sleep(3)
    except Exception as e:
        print("consent step failed:", e, flush=True)
    time.sleep(1)
print("token present:", os.path.exists(token_file), flush=True)
