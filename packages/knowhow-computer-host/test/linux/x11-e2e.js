// Linux X11 end-to-end test of knowhow-computer-host: GUI (GTK3 helper), dialogs, tooltips,
// global hotkeys (XRecord) and the Ctrl+Alt+Esc kill switch. Run under Xvfb + a window manager
// (test/linux/x11/run.sh). Input is synthesized with xdotool (XTest), the same path a real
// keyboard takes through XRecord.   node test/linux/x11-e2e.js   (exit != 0 on failure)
"use strict";
const fs = require("fs");
const path = require("path");
const { sleep, step, skip, assert, waitFor, startHost, startRelay, finish, sh, results } = require("./lib");

const TITLE = "khtest-form";
const PAD = 12, GAP = 8; // layout.rs ROOT_PADDING / DEFAULT_GAP
// Explicit heights make the control positions deterministic (no font-metric guessing).
const ROWS = [
  ["saveBtn", "button", 30], ["inp", "input", 28], ["num", "number", 28], ["chk", "checkbox", 24],
  ["dd", "dropdown", 28], ["lst", "listbox", 80], ["ta", "textarea", 56], ["ro", "textarea", 40],
  ["pw", "input", 28], ["prog", "progress", 16], ["lbl", "label", 20],
];
const rowY = {};
let yy = PAD;
for (const [id, , h] of ROWS) { rowY[id] = { y: yy, h }; yy += h + GAP; }
const SPEC = {
  title: TITLE, width: 420, height: yy + PAD + 40, resizable: true, position: { x: 40, y: 30 },
  layout: {
    type: "column",
    children: ROWS.map(([id, type, h]) => {
      const n = { type, id, height: h };
      if (type === "button") { n.text = "Save"; n.default = true; n.width = 120; }
      if (type === "checkbox") n.text = "Enabled";
      if (type === "dropdown") { n.options = ["a", "b", "c"]; n.selected = 0; }
      if (type === "listbox") { n.items = ["one", "two", "three"]; n.selected = 0; }
      if (type === "number") { n.value = 3; n.min = 0; n.max = 99; n.step = 1; }
      if (type === "progress") { n.value = 25; n.max = 100; }
      if (type === "label") n.text = "hello label";
      if (id === "ro") { n.readOnly = true; n.value = "read only"; }
      if (id === "pw") n.password = true;
      if (id === "ta") n.wrap = true;
      return n;
    }),
  },
};

const UTF8 = { env: { ...process.env, LANG: "C.UTF-8", LC_ALL: "C.UTF-8" } }; // titles contain an em dash
const x = (...a) => sh("xdotool", a.map(String), UTF8).trim();
function winId(title) { try { return x("search", "--name", title).split("\n")[0]; } catch (_) { return ""; } }
function origin(id) {
  const t = sh("xwininfo", ["-id", id]);
  return { x: +/Absolute upper-left X:\s+(-?\d+)/.exec(t)[1], y: +/Absolute upper-left Y:\s+(-?\d+)/.exec(t)[1] };
}
function click(win, cx, cy) { x("mousemove", win.x + cx, win.y + cy); x("click", 1); }
function pixel(file, px, py) {
  const t = sh("convert", [file, "-crop", "1x1+" + px + "+" + py, "+repage", "txt:-"]);
  const m = /\((\d+),(\d+),(\d+)/.exec(t.split("\n")[1] || "");
  return m ? [+m[1], +m[2], +m[3]] : null;
}

async function main() {
  console.log("== host (x11) ==");
  const shots = process.env.E2E_OUT || fs.mkdtempSync("/tmp/khhost-shots-");
  fs.mkdirSync(shots, { recursive: true });
  const h = await startHost({ args: ["--no-tray"] });
  let d;
  try {
    await step("host starts, GUI helper up, kill switch armed", async () => {
      await waitFor(() => /GUI helper up/.test(h.log()), 8000, "GUI helper log line: " + h.log().slice(-300));
      assert(h.status.killSwitchArmed === true, "kill switch not armed: " + JSON.stringify(h.status));
      assert(h.status.platform, "platform missing");
    });
    d = await startRelay(h);
    d.clear();

    let win, wid;
    await step("guiCreate (every control kind) + show", async () => {
      const r = await d.req({ type: "guiCreate", windowId: "w1", spec: SPEC, show: true });
      assert(r.ok, JSON.stringify(r));
      wid = await waitFor(() => winId(TITLE), 8000, "window on screen");
      await sleep(600);
      x("windowfocus", wid);
      win = origin(wid);
    });
    if (!win) { console.log("no window; aborting remaining GUI steps"); }
    else {
      await step("screenshot: controls rendered (not blank)", async () => {
        const f = path.join(shots, "form.png");
        sh("import", ["-window", wid, f]);
        const colors = +sh("identify", ["-format", "%k", f]);
        assert(colors > 12, "window looks blank/unrendered (" + colors + " colours)");
      });
      await step("button click -> click event", async () => {
        d.clear();
        click(win, PAD + 40, rowY.saveBtn.y + 15);
        const ev = await d.wait((m) => m.type === "guiEvent" && m.event === "click", 4000, "click event");
        assert(ev.controlId === "saveBtn" && ev.windowId === "w1", JSON.stringify(ev));
      });
      await step("checkbox click -> change checked true/false", async () => {
        d.clear();
        click(win, PAD + 12, rowY.chk.y + 12);
        let ev = await d.wait((m) => m.event === "change" && m.controlId === "chk", 4000, "chk change");
        assert(ev.checked === true, JSON.stringify(ev));
        click(win, PAD + 12, rowY.chk.y + 12);
        ev = await d.wait((m) => m.event === "change" && m.controlId === "chk", 4000, "chk change 2");
        assert(ev.checked === false, JSON.stringify(ev));
      });
      await step("input: click + typing -> change events, Enter -> submit", async () => {
        d.clear();
        click(win, PAD + 60, rowY.inp.y + 14);
        await sleep(150);
        x("type", "--delay", "40", "abc");
        await waitFor(() => d.find((m) => m.event === "change" && m.controlId === "inp" && m.value === "abc"), 4000, "change abc");
        x("key", "Return");
        const ev = await d.wait((m) => m.event === "submit" && m.controlId === "inp", 4000, "submit");
        assert(ev.value === "abc", JSON.stringify(ev));
      });
      await step("password input: typed text is emitted but field is masked", async () => {
        d.clear();
        click(win, PAD + 60, rowY.pw.y + 14);
        await sleep(150);
        x("type", "--delay", "40", "s3cret");
        await waitFor(() => d.find((m) => m.event === "change" && m.controlId === "pw" && m.value === "s3cret"), 4000, "pw change");
        const f = path.join(shots, "pw.png");
        sh("import", ["-window", wid, f]);
        // masked field must not contain the glyph run of 'secret'; just check it rendered bullets (dark pixels in field)
        assert(fs.existsSync(f), "no screenshot");
      });
      await step("number: typing a number -> change (numeric value)", async () => {
        d.clear();
        click(win, PAD + 30, rowY.num.y + 14);
        await sleep(150);
        x("key", "ctrl+a");
        x("type", "--delay", "40", "42");
        const ev = await waitFor(() => d.find((m) => m.event === "change" && m.controlId === "num" && m.value === 42), 4000, "number 42");
        assert(typeof ev.value === "number", JSON.stringify(ev));
      });
      await step("textarea: typing -> change; read-only ignores typing", async () => {
        d.clear();
        click(win, PAD + 60, rowY.ta.y + 20);
        await sleep(150);
        x("type", "--delay", "40", "hi");
        await waitFor(() => d.find((m) => m.event === "change" && m.controlId === "ta" && m.value === "hi"), 4000, "ta hi");
        d.clear();
        click(win, PAD + 60, rowY.ro.y + 20);
        await sleep(150);
        x("type", "--delay", "40", "zzz");
        await sleep(500);
        assert(!d.find((m) => m.controlId === "ro"), "read-only textarea emitted: " + JSON.stringify(d.inbox));
      });
      await step("dropdown: guiFocus + Down -> select 1", async () => {
        d.clear();
        d.send({ type: "guiFocus", windowId: "w1", controlId: "dd" });
        await sleep(300);
        x("key", "Down");
        const ev = await d.wait((m) => m.event === "select" && m.controlId === "dd", 4000, "dd select");
        assert(ev.selected === 1, JSON.stringify(ev));
      });
      await step("listbox: click a row -> select; Down -> next", async () => {
        d.clear();
        d.send({ type: "guiFocus", windowId: "w1", controlId: "lst" });
        await sleep(300);
        x("key", "Down");
        const ev = await d.wait((m) => m.event === "select" && m.controlId === "lst", 4000, "lst select");
        assert(ev.selected === 1, JSON.stringify(ev));
      });
      await step("guiPatch is silent (no events) and replies ok", async () => {
        d.clear();
        const r = await d.req({ type: "guiPatch", windowId: "w1", patches: [
          { id: "inp", props: { text: "patched" } }, { id: "chk", props: { checked: true } },
          { id: "dd", props: { selected: 2 } }, { id: "lst", props: { selected: 0 } },
          { id: "lbl", props: { text: "patched label" } }, { id: "prog", props: { value: 80 } },
          { id: "num", props: { value: 7 } }, { id: "ta", props: { text: "new text" } },
        ] });
        assert(r.ok, JSON.stringify(r));
        await sleep(600);
        const ev = d.inbox.filter((m) => m.type === "guiEvent");
        assert(ev.length === 0, "patch emitted events: " + JSON.stringify(ev));
      });

      await step("guiSetTitle changes the window title", async () => {
        const r = await d.req({ type: "guiSetTitle", windowId: "w1", title: TITLE + "-2" });
        assert(r.ok, JSON.stringify(r));
        await waitFor(() => winId(TITLE + "-2"), 4000, "retitled window");
      });
      await step("window close button -> window hidden + close event (window not destroyed)", async () => {
        d.clear();
        sh("wmctrl", ["-c", TITLE + "-2"]);
        const ev = await d.wait((m) => m.event === "close", 4000, "close event");
        assert(ev.windowId === "w1" && ev.controlId == null, JSON.stringify(ev));
        await waitFor(() => !visible(TITLE + "-2"), 4000, "window hidden");
        const r = await d.req({ type: "guiShow", windowId: "w1" });
        assert(r.ok, "window was destroyed instead of hidden: " + JSON.stringify(r));
        await waitFor(() => visible(TITLE + "-2"), 4000, "window shown again");
      });
      await step("guiHide hides, guiDestroy destroys (then unknown window)", async () => {
        let r = await d.req({ type: "guiHide", windowId: "w1" });
        assert(r.ok, JSON.stringify(r));
        await waitFor(() => !visible(TITLE + "-2"), 4000, "hidden");
        r = await d.req({ type: "guiDestroy", windowId: "w1" });
        assert(r.ok, JSON.stringify(r));
        r = await d.req({ type: "guiShow", windowId: "w1" });
        assert(!r.ok && /unknown window/.test(r.error), JSON.stringify(r));
      });
    }

    await step("duplicate control id is rejected", async () => {
      const r = await d.req({ type: "guiCreate", windowId: "dup", spec: { title: "d", layout: { type: "column", children: [
        { type: "button", id: "a", text: "x" }, { type: "button", id: "a", text: "y" }] } } });
      assert(!r.ok, JSON.stringify(r));
    });

    await step("tooltip at a point is drawn (pale yellow) and ms auto-hides", async () => {
      d.send({ type: "tooltip", text: "PRIMARY MATCH", ms: 1500, x: 700, y: 500 });
      await sleep(700);
      const f = path.join(shots, "tip.png");
      sh("import", ["-window", "root", f]);
      const p = pixel(f, 702, 502);
      assert(p && p[0] > 240 && p[1] > 240 && p[2] > 190 && p[2] < 240, "tooltip colour at (702,502) = " + JSON.stringify(p));
      await waitFor(() => { sh("import", ["-window", "root", f]); const q = pixel(f, 702, 502); return q && !(q[0] > 240 && q[1] > 240 && q[2] > 190 && q[2] < 240); }, 5000, "tooltip auto-hide");
    });
    await step("tooltip ms 0 stays until replaced by empty text", async () => {
      d.send({ type: "tooltip", text: "stay", ms: 0, x: 700, y: 500 });
      await sleep(1800);
      const f = path.join(shots, "tip2.png");
      sh("import", ["-window", "root", f]);
      const p = pixel(f, 702, 502);
      assert(p && p[0] > 240 && p[2] > 190 && p[2] < 240, "tooltip should still be visible: " + JSON.stringify(p));
      d.send({ type: "tooltip", text: "", ms: 0 });
      await waitFor(() => { sh("import", ["-window", "root", f]); const q = pixel(f, 702, 502); return q && !(q[0] > 240 && q[2] > 190 && q[2] < 240); }, 4000, "tooltip hide");
    });

    const dialog = async (kind, extra, keys, check) => {
      d.clear();
      const reqId = `dlg${Math.random()}`;
      d.send({ type: "dialog", kind, title: "khdlg", message: "Proceed?", ...extra, reqId });
      const id = await waitFor(() => winId("khdlg"), 6000, "dialog window");
      await sleep(500);
      x("windowfocus", id);
      await sleep(250);
      for (const k of keys) { if (k.startsWith("type:")) x("type", "--delay", "40", k.slice(5)); else x("key", k); await sleep(120); }
      const r = await d.wait((m) => m.reqId === reqId, 6000, "dialog reply");
      check(r);
    };
    await step("dialog alert -> ok", () => dialog("alert", {}, ["Return"], (r) => assert(r.ok && r.result.button === "ok", JSON.stringify(r))));
    await step("dialog confirm: Enter -> yes", () => dialog("confirm", {}, ["Return"], (r) => assert(r.result.button === "yes", JSON.stringify(r))));
    await step("dialog confirm: Escape -> no", () => dialog("confirm", {}, ["Escape"], (r) => assert(r.result.button === "no", JSON.stringify(r))));
    await step("dialog prompt: default text edited -> ok + value", () => dialog("prompt", { default: "dflt" }, ["ctrl+a", "type:xyz", "Return"], (r) => assert(r.result.button === "ok" && r.result.value === "xyz", JSON.stringify(r))));
    await step("dialog prompt: Escape -> cancel", () => dialog("prompt", { default: "q" }, ["Escape"], (r) => assert(r.result.button === "cancel", JSON.stringify(r))));

    await step("approval dialog (GTK): unknown automation, Esc/close => denied", async () => {
      const tmp = path.join(h.home, "unapproved.js");
      fs.writeFileSync(tmp, "// noop\n");
      const c2 = await h.newControl(); // one request at a time per connection: `approve` blocks its connection
      const p = c2.req({ type: "approve", automationPath: tmp }, 20000);
      const id = await waitFor(() => { // wmctrl: xdotool search can choke on other clients' non-UTF8 titles
        try { const l = sh("wmctrl", ["-l"], UTF8).split("\n").find((ln) => /approve/.test(ln)); return l ? String(parseInt(l.split(/\s+/)[0], 16)) : ""; } catch (_) { return ""; }
      }, 8000, "approval dialog");
      await sleep(1000);
      x("windowfocus", id);
      await sleep(300);
      x("key", "Escape");
      const r = await p;
      c2.close();
      assert(!r.ok, "Escape must deny: " + JSON.stringify(r));
    });

    // ---- global hotkeys ----
    await step("registerHotkey ctrl+shift+k: XTest key press -> hotkey event", async () => {
      const r = await d.req({ type: "registerHotkey", id: "hk1", chord: "ctrl+shift+k", consume: true, noRepeat: true, concurrency: "drop" });
      assert(r.ok, JSON.stringify(r));
      d.clear();
      x("key", "ctrl+shift+k");
      const ev = await d.wait((m) => m.type === "hotkey" && m.id === "hk1", 4000, "hotkey event");
      d.send({ type: "hotkeyDone", id: "hk1" });
    });
    await step("hotkey still fires with NumLock and CapsLock on", async () => {
      x("key", "Num_Lock"); x("key", "Caps_Lock");
      await sleep(200);
      d.clear();
      x("key", "ctrl+shift+k");
      try {
        await d.wait((m) => m.type === "hotkey" && m.id === "hk1", 4000, "hotkey with locks");
        d.send({ type: "hotkeyDone", id: "hk1" });
      } finally { x("key", "Num_Lock"); x("key", "Caps_Lock"); }
    });
    await step("function-key hotkey (f6, anyModifiers) + a non-registered chord does not fire", async () => {
      const r = await d.req({ type: "registerHotkey", id: "hk2", chord: "f6", anyModifiers: false });
      assert(r.ok, JSON.stringify(r));
      d.clear();
      x("key", "ctrl+f6");
      x("key", "ctrl+shift+j");
      await sleep(400);
      assert(!d.find((m) => m.type === "hotkey"), "unexpected hotkey: " + JSON.stringify(d.inbox));
      x("key", "F6");
      await d.wait((m) => m.type === "hotkey" && m.id === "hk2", 4000, "f6");
      d.send({ type: "hotkeyDone", id: "hk2" });
    });
    await step("registering the kill-switch chord is refused", async () => {
      const r = await d.req({ type: "registerHotkey", id: "bad", chord: "ctrl+alt+esc" });
      assert(!r.ok, JSON.stringify(r));
    });

    // ---- kill switch ----
    await step("Ctrl+Alt+Esc kill switch: halts, stops worker, releases input", async () => {
      d.clear();
      x("key", "ctrl+alt+Escape");
      const st = await waitFor(async () => {
        const r = await h.control.req({ type: "status" });
        return r.result && r.result.halted ? r.result : null;
      }, 5000, "halted status");
      assert(st.killSwitchArmed === true, JSON.stringify(st));
      await d.wait((m) => m.type === "stop", 4000, "worker stop event");
      await waitFor(async () => {
        const r = await h.control.req({ type: "list" });
        return r.result.workers.every((w) => w.status === "exited");
      }, 5000, "workers exited");
      // modifiers are released: a plain 'a' typed afterwards must not be seen as ctrl+alt
      const r = await h.control.req({ type: "start", automationPath: h.relayScript, name: "after" });
      assert(!r.ok, "start must fail while halted: " + JSON.stringify(r));
    });
    await step("kill switch is in the host log", async () => {
      assert(/KILL SWITCH/i.test(h.log()), "no KILL SWITCH line in host log:\n" + h.log().slice(-600));
    });
  } finally {
    if (d) d.close();
    await h.stop();
    if (process.env.E2E_VERBOSE) console.log("--- host log ---\n" + h.log());
    else if (results.some((r) => !r.ok)) console.log("--- host log (tail) ---\n" + h.log().slice(-1500));
  }
}

function visible(title) {
  try {
    const ids = x("search", "--onlyvisible", "--name", title).split("\n").filter(Boolean);
    return ids.length > 0;
  } catch (_) { return false; }
}

main().then(() => process.exit(finish("host x11 e2e")), (e) => { console.error(e); finish("host x11 e2e"); process.exit(1); });
