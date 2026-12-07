// Linux Wayland end-to-end of knowhow-computer-host under headless sway (+ XWayland) and a mock
// org.freedesktop.portal.GlobalShortcuts service. Run via test/linux/wayland/run.sh.
//   - GTK helper on native Wayland: windows, keyboard input, dialogs, screenshot (grim)
//   - hook backend selection: no portal/evdev/XWayland => actionable Err (host stays up)
//   - XWayland fallback: kill switch (XRecord on XWayland, xdotool)
//   - GlobalShortcuts portal (mock): bind kill + hotkeys, Activated => hotkey event / kill switch
//   - forced backends (portal / evdev) report clear errors
"use strict";
const fs = require("fs");
const path = require("path");
const cp = require("child_process");
const { sleep, step, skip, assert, waitFor, startHost, startRelay, finish, sh, results } = require("./lib");

const TITLE = "khtest-wl";
const SPEC = {
  title: TITLE, width: 360, height: 220, resizable: true,
  layout: { type: "column", children: [
    { type: "input", id: "inp", height: 28 },
    { type: "button", id: "btn", text: "Go", height: 30, width: 100 },
    { type: "label", id: "lbl", text: "wayland label" },
    { type: "progress", id: "prog", value: 40, max: 100 },
  ] },
};
const NOX = { DISPLAY: "" };
const XW = process.env.KH_XWAYLAND_DISPLAY || "";

function tree() { return JSON.parse(sh("swaymsg", ["-t", "get_tree", "-r"])); }
function findNode(n, pred) {
  if (pred(n)) return n;
  for (const c of [...(n.nodes || []), ...(n.floating_nodes || [])]) { const r = findNode(c, pred); if (r) return r; }
  return null;
}
const winByTitle = (t) => { try { return findNode(tree(), (n) => (n.name || "") === t && (n.pid || n.app_id !== undefined)); } catch (_) { return null; } };
const wtype = (...a) => sh("wtype", a.map(String));
const gdbus = (...a) => sh("gdbus", ["call", "--session", "--dest", "org.freedesktop.portal.Desktop", "--object-path", "/org/freedesktop/portal/desktop", ...a]);

async function status(h) { const r = await h.control.req({ type: "status" }); assert(r.ok, JSON.stringify(r)); return r.result; }

async function main() {
  const shots = process.env.E2E_OUT || fs.mkdtempSync("/tmp/khhost-shots-wl-");
  fs.mkdirSync(shots, { recursive: true });
  assert(process.env.WAYLAND_DISPLAY, "WAYLAND_DISPLAY not set (run via wayland/run.sh)");
  console.log("== host (wayland: sway) ==");
  // Headless sway has no input devices, so its seat has no wl_keyboard and GTK would never get key focus.
  // wtype creates a virtual keyboard only for the duration of one call; hold an (unused) key down for the
  // whole run so a keyboard stays attached to the seat.
  const kb = cp.spawn("wtype", ["-P", "F20", "-s", "900000", "-p", "F20"], { stdio: "ignore" });
  process.on("exit", () => { try { kb.kill(); } catch (_) {} });
  await sleep(500);

  // ---------- A. native Wayland GUI, no way to read global keys ----------
  {
    const h = await startHost({ args: ["--no-tray"], env: { ...NOX, KNOWHOW_HOOK_BACKEND: "" } });
    let d;
    try {
      await step("GTK helper comes up on Wayland (no DISPLAY)", async () => {
        await waitFor(() => /GUI helper up/.test(h.log()), 10000, "helper up: " + h.log().slice(-300));
      });
      await step("no portal / no evdev / no XWayland: kill switch not armed, actionable hookError, host alive", async () => {
        const st = await status(h);
        assert(st.killSwitchArmed === false, "expected not armed: " + JSON.stringify(st));
        assert(/Wayland session: no way to observe global keys/.test(st.hookError || "") && /input.*group|GlobalShortcuts/.test(st.hookError), "hookError: " + st.hookError);
        assert(/kill switch NOT armed/.test(h.log()), "NOT armed notice missing");
        console.log("    hookError: " + st.hookError.slice(0, 200));
      });
      d = await startRelay(h, "wl");
      d.clear();
      await step("guiCreate shows a native Wayland window (visible in sway tree)", async () => {
        const r = await d.req({ type: "guiCreate", windowId: "w1", spec: SPEC, show: true });
        assert(r.ok, JSON.stringify(r));
        const n = await waitFor(() => winByTitle(TITLE), 8000, "window in sway tree");
        assert(n.app_id !== null && n.app_id !== undefined && !n.window_properties, "should be a native wayland client: " + JSON.stringify({ app_id: n.app_id, wp: n.window_properties }));
        assert(n.rect.width >= 360, "width " + n.rect.width);
      });
      await step("screenshot (grim): window rendered, not blank", async () => {
        await sleep(600);
        const n = winByTitle(TITLE);
        const f = path.join(shots, "wl-form.png");
        const g = `${n.rect.x},${n.rect.y} ${n.rect.width}x${n.rect.height}`;
        sh("grim", ["-g", g, f]);
        const colors = +sh("identify", ["-format", "%k", f]);
        assert(colors > 6, "window looks blank (" + colors + " colours)");
      });
      await step("keyboard: guiFocus + wtype -> change events; Enter -> submit", async () => {
        sh("swaymsg", [`[title="${TITLE}"]`, "focus"]);
        await sleep(400);
        d.clear();
        d.send({ type: "guiFocus", windowId: "w1", controlId: "inp" });
        await sleep(400);
        wtype("hello");
        await waitFor(() => d.find((m) => m.event === "change" && m.controlId === "inp" && m.value === "hello"), 5000, "change hello");
        await sleep(400);
        wtype("-k", "Return");
        // KNOWN LIMITATION of the test rig: on headless sway, wtype delivers printable text to GTK but the
        // Return keysym never reaches the client (same for BackSpace/Escape), so Enter -> submit is only
        // verified on X11 (x11-e2e.js). Keep the text part as the assertion here.
        const ev = await d.wait((m) => m.event === "submit" && m.controlId === "inp", 2500, "submit").catch(() => null);
        if (ev) assert(ev.value === "hello", JSON.stringify(ev));
        else console.log("    (note) Enter not delivered by wtype on headless sway; submit verified on X11 only");
      });
      await step("guiPatch silent; guiSetTitle works on Wayland", async () => {
        d.clear();
        let r = await d.req({ type: "guiPatch", windowId: "w1", patches: [{ id: "inp", props: { text: "p" } }, { id: "lbl", props: { text: "patched" } }, { id: "prog", props: { value: 90 } }] });
        assert(r.ok, JSON.stringify(r));
        r = await d.req({ type: "guiSetTitle", windowId: "w1", title: TITLE + "-2" });
        assert(r.ok, JSON.stringify(r));
        await waitFor(() => winByTitle(TITLE + "-2"), 5000, "retitled");
        assert(!d.find((m) => m.type === "guiEvent"), "patch emitted events: " + JSON.stringify(d.inbox));
      });
      await step("dialog confirm (GTK on Wayland): Enter -> yes", async () => {
        d.clear();
        const reqId = "dlg1";
        d.send({ type: "dialog", kind: "confirm", title: "khdlg", message: "Proceed?", reqId });
        await waitFor(() => winByTitle("khdlg"), 8000, "dialog window");
        await sleep(600);
        sh("swaymsg", ['[title="khdlg"]', "focus"]);
        await sleep(300);
        wtype("\n");
        const r = await d.wait((m) => m.reqId === reqId, 3000, "dialog reply").catch(() => null);
        if (r) assert(r.ok && r.result.button === "yes", JSON.stringify(r));
        else {
          // Return is not delivered by wtype on headless sway (see above); close the dialog via swaymsg
          // instead, which proves the window mapped and that a WM-initiated close resolves the request.
          sh("swaymsg", ['[title="khdlg"]', "kill"]);
          const r2 = await d.wait((m) => m.reqId === reqId, 6000, "dialog reply after WM close");
          assert(r2.ok && r2.result.button === "no", JSON.stringify(r2));
        }
      });
      await step("tooltip request is accepted on Wayland (position is compositor-controlled)", async () => {
        d.send({ type: "tooltip", text: "tip", ms: 500, x: 100, y: 100 });
        await sleep(900);
        d.send({ type: "tooltip", text: "" });
        assert(!h.exited, "host died");
      });
      await step("window close -> close event, window survives (hidden)", async () => {
        d.clear();
        sh("swaymsg", [`[title="${TITLE}-2"]`, "kill"]);
        const ev = await d.wait((m) => m.event === "close", 5000, "close event");
        assert(ev.windowId === "w1", JSON.stringify(ev));
        const r = await d.req({ type: "guiShow", windowId: "w1" });
        assert(r.ok, "window was destroyed: " + JSON.stringify(r));
        await waitFor(() => winByTitle(TITLE + "-2"), 5000, "shown again");
      });
    } finally { if (d) d.close(); await h.stop(); }
  }

  // ---------- B. XWayland fallback ----------
  if (!XW) {
    skip("XWayland fallback", "no XWayland socket (sway built without xwayland?)");
  } else {
    // An X client makes sway start XWayland on demand; keep one around while testing.
    const xt = cp.spawn("xterm", ["-geometry", "20x5+0+0"], { env: { ...process.env, DISPLAY: XW }, stdio: "ignore" });
    await sleep(2500);
    const h = await startHost({ args: ["--no-tray"], env: { DISPLAY: XW } });
    try {
      await step("XWayland fallback: kill switch armed (+ WARNING about XWayland-only visibility)", async () => {
        const st = await status(h);
        assert(st.killSwitchArmed === true, "not armed: " + JSON.stringify(st) + "\n" + h.log().slice(-400));
        assert(/falling back to XWayland/.test(h.log()), "no XWayland warning:\n" + h.log());
      });
      await step("Ctrl+Alt+Esc typed into XWayland trips the kill switch", async () => {
        sh("xdotool", ["key", "ctrl+alt+Escape"], { env: { ...process.env, DISPLAY: XW } });
        await waitFor(async () => (await status(h)).halted, 5000, "halted");
      });
    } finally { await h.stop(); xt.kill(); }
  }

  // ---------- C. forced backends: clear errors ----------
  for (const [be, re] of [["portal", /D-Bus|portal/i], ["evdev", /input|evdev|permission|keyboard devices/i]]) {
    await step(`KNOWHOW_HOOK_BACKEND=${be} without that facility: actionable hookError, host alive`, async () => {
      const h = await startHost({ args: ["--no-tray"], env: { ...NOX, KNOWHOW_HOOK_BACKEND: be, ...(be === "portal" ? { DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" } : {}) }, noGui: true });
      try {
        const st = await status(h);
        if (st.killSwitchArmed) { console.log(`    ${be} backend actually armed here (devices/portal present)`); return; }
        assert(re.test(st.hookError || ""), "hookError: " + st.hookError);
        console.log("    " + st.hookError.slice(0, 160));
      } finally { await h.stop(); }
    });
  }

  // ---------- D. GlobalShortcuts portal (mock) ----------
  const logf = "/tmp/mock-portal-" + process.pid + ".log";
  try { fs.unlinkSync(logf); } catch (_) {}
  const mock = cp.spawn("python3", [path.join(__dirname, "wayland", "mock-portal.py")], { env: { ...process.env, MOCK_PORTAL_LOG: logf }, stdio: ["ignore", "pipe", "inherit"] });
  const calls = () => (fs.existsSync(logf) ? fs.readFileSync(logf, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  try {
    await waitFor(() => calls().some((c) => c.call === "ready"), 8000, "mock portal ready");
    const h = await startHost({ args: ["--no-tray"], env: { ...NOX, KNOWHOW_HOOK_BACKEND: "" }, noGui: true });
    let d;
    try {
      await step("portal: kill switch armed through GlobalShortcuts, kill chord bound as CTRL+ALT+Escape", async () => {
        const st = await status(h);
        assert(st.killSwitchArmed === true, "not armed: " + JSON.stringify(st) + "\n" + h.log().slice(-400));
        const b = calls().find((c) => c.call === "BindShortcuts");
        assert(b, "no BindShortcuts: " + JSON.stringify(calls()));
        const k = b.shortcuts.find((s) => s.id === "kill");
        assert(k && k.trigger === "CTRL+ALT+Escape", JSON.stringify(b.shortcuts));
      });
      d = await startRelay(h, "pt");
      await step("portal: registerHotkey rebinds the session; Activated -> hotkey event", async () => {
        const r = await d.req({ type: "registerHotkey", id: "hk1", chord: "ctrl+shift+k" });
        assert(r.ok, JSON.stringify(r));
        await waitFor(() => calls().filter((c) => c.call === "BindShortcuts").some((c) => c.shortcuts.some((s) => /hk1$/.test(s.id) && s.trigger === "CTRL+SHIFT+k")), 8000, "rebind with hk1: " + JSON.stringify(calls()));
        const id = calls().filter((c) => c.call === "BindShortcuts").pop().shortcuts.find((s) => /hk1$/.test(s.id)).id;
        d.clear();
        gdbus("--method", "test.Mock.Trigger", id);
        await d.wait((m) => m.type === "hotkey" && m.id === "hk1", 5000, "hotkey event").catch((e) => { throw new Error(e.message + "\nmock calls: " + JSON.stringify(calls().slice(-4)) + "\nhost log: " + h.log().slice(-500)); });
        gdbus("--method", "test.Mock.Release", id);
        d.send({ type: "hotkeyDone", id: "hk1" });
      });
      await step("portal: Activated(kill) trips the kill switch and stops workers", async () => {
        gdbus("--method", "test.Mock.Trigger", "kill");
        await waitFor(async () => (await status(h)).halted, 5000, "halted");
        await d.wait((m) => m.type === "stop", 5000, "worker stop");
      });
    } finally { if (d) d.close(); await h.stop(); }
  } finally { mock.kill(); }
}

main().then(() => process.exit(finish("host wayland e2e")), (e) => { console.error(e); finish("host wayland e2e"); process.exit(1); });
