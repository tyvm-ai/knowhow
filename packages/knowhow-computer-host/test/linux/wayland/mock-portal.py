#!/usr/bin/env python3
"""Test-only mock of org.freedesktop.portal.Desktop's GlobalShortcuts interface (what KDE/GNOME 48+ provide).

Implements version, CreateSession, BindShortcuts (+ the Request.Response signals) and Session.Close, and logs
every call as JSON lines to $MOCK_PORTAL_LOG. Test control (not part of the portal): the interface
`test.Mock` on the same object has Trigger(id) / Release(id), which emit Activated / Deactivated for the
current session, the way the compositor does when the user presses a bound chord.

Usage: mock-portal.py            (needs a session bus; python3-dbus + python3-gi)
"""
import json, os, sys, time
import dbus, dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib

DBusGMainLoop(set_as_default=True)
LOG = os.environ.get("MOCK_PORTAL_LOG", "/tmp/mock-portal.log")
PATH = "/org/freedesktop/portal/desktop"
IFACE = "org.freedesktop.portal.GlobalShortcuts"
state = {"session": None, "shortcuts": []}


def log(**kw):
    kw["t"] = time.time()
    with open(LOG, "a") as f:
        f.write(json.dumps(kw) + "\n")


def sender_token(sender):
    return sender.lstrip(":").replace(".", "_")


class Session(dbus.service.FallbackObject):
    def __init__(self, bus):
        dbus.service.FallbackObject.__init__(self, bus, PATH + "/session")

    @dbus.service.method("org.freedesktop.portal.Session", in_signature="", out_signature="", rel_path_keyword="rel")
    def Close(self, rel=None):
        log(call="Session.Close", path=PATH + "/session" + (rel or ""))
        if state["session"] == PATH + "/session" + (rel or ""):
            state["session"] = None


class Portal(dbus.service.Object):
    def __init__(self, bus):
        dbus.service.Object.__init__(self, bus, PATH)
        self.bus = bus

    # -- Properties (version) --
    @dbus.service.method(dbus.PROPERTIES_IFACE, in_signature="ss", out_signature="v")
    def Get(self, iface, prop):
        if iface == IFACE and prop == "version":
            return dbus.UInt32(1)
        raise dbus.exceptions.DBusException("org.freedesktop.DBus.Error.UnknownProperty", prop)

    @dbus.service.method(dbus.PROPERTIES_IFACE, in_signature="s", out_signature="a{sv}")
    def GetAll(self, iface):
        return {"version": dbus.UInt32(1)} if iface == IFACE else {}

    def respond(self, sender, token, results, code=0):
        req = "%s/request/%s/%s" % (PATH, sender_token(sender), token)
        def emit():
            Request(self.bus, req).emit_response(code, results)
            return False
        GLib.timeout_add(50, emit)
        return dbus.ObjectPath(req)

    @dbus.service.method(IFACE, in_signature="a{sv}", out_signature="o", sender_keyword="sender")
    def CreateSession(self, options, sender=None):
        tok = str(options.get("session_handle_token", "s"))
        sess = "%s/session/%s/%s" % (PATH, sender_token(sender), tok)
        state["session"] = sess
        log(call="CreateSession", session=sess)
        return self.respond(sender, str(options.get("handle_token", "t")), {"session_handle": sess})

    @dbus.service.method(IFACE, in_signature="oa(sa{sv})sa{sv}", out_signature="o", sender_keyword="sender")
    def BindShortcuts(self, session, shortcuts, parent, options, sender=None):
        sc = [{"id": str(i), "trigger": str(o.get("preferred_trigger", "")), "description": str(o.get("description", ""))} for i, o in shortcuts]
        state["shortcuts"] = sc
        log(call="BindShortcuts", session=str(session), shortcuts=sc)
        results = {"shortcuts": dbus.Array([(i, {"trigger_description": dbus.String(o.get("preferred_trigger", ""))}) for i, o in shortcuts], signature="(sa{sv})")}
        return self.respond(sender, str(options.get("handle_token", "t")), results)

    @dbus.service.signal(IFACE, signature="osta{sv}")
    def Activated(self, session, shortcut_id, timestamp, options):
        pass

    @dbus.service.signal(IFACE, signature="osta{sv}")
    def Deactivated(self, session, shortcut_id, timestamp, options):
        pass

    @dbus.service.method("test.Mock", in_signature="s", out_signature="b")
    def Trigger(self, sid):
        if not state["session"]:
            return False
        log(call="Trigger", id=sid)
        self.Activated(dbus.ObjectPath(state["session"]), sid, dbus.UInt64(int(time.time() * 1e6)), {})
        return True

    @dbus.service.method("test.Mock", in_signature="s", out_signature="b")
    def Release(self, sid):
        if not state["session"]:
            return False
        self.Deactivated(dbus.ObjectPath(state["session"]), sid, dbus.UInt64(int(time.time() * 1e6)), {})
        return True


class Request(dbus.service.Object):
    def emit_response(self, code, results):
        self.Response(dbus.UInt32(code), results)

    @dbus.service.signal("org.freedesktop.portal.Request", signature="ua{sv}")
    def Response(self, code, results):
        pass


bus = dbus.SessionBus()
name = dbus.service.BusName("org.freedesktop.portal.Desktop", bus, do_not_queue=True)
Session(bus)
Portal(bus)
log(call="ready")
print("mock portal up", flush=True)
GLib.MainLoop().run()
