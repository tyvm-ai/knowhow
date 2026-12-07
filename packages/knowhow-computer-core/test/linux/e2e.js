// Linux end-to-end test for the native core (X11 backend; run under Xvfb + a
// window manager, see test/linux/x11/run.sh). Drives real xterm windows:
// pixel/screenshot checks, mouse + focus, typed (incl. unicode) text, hotkeys,
// clipboard round-trips (also against xclip), keyState, scroll, listWindows.
//
// Run: node test/linux/e2e.js      (exit code != 0 on any failure)
// Other Linux backends (wayland) may add `if (backend === "linux-wayland")` branches.
"use strict";
const { spawn, execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

if (process.platform !== "linux") {
  console.log("linux e2e: skipped (not linux)");
  process.exit(0);
}

const { ComputerCore } = require("../../index.js");
const core = new ComputerCore();
const backend = core.backendName();
const WL = backend === "linux-wayland";
// xdg-desktop-portal backend (GNOME/KDE Wayland): no window list / key state through the portal, so
// steps that need them are SKIPPED based on capabilities() rather than failed. Windows are started
// the same way as on Wayland (foot); the compositor gives a new window focus.
const PORTAL = backend === "linux-portal";
const CAPS = core.capabilities();
const HAS_WINDOWS = !!CAPS.windows;
const HAS_KEYSTATE = CAPS.keyState === true;
const HAS_CLIPBOARD = CAPS.clipboard === true;
const WLISH = WL || PORTAL; // launches foot instead of xterm
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const children = [];
const TMP = fs.mkdtempSync("/tmp/khe2e-");

function skip(name, why) {
  results.push({ name, ok: true, skipped: true, why, ms: 0 });
}

async function step(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
  } catch (e) {
    results.push({ name, ok: false, ms: Date.now() - t0, err: (e && e.message) || String(e) });
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function waitFor(fn, timeoutMs, what) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const v = fn();
      if (v) return v;
    } catch (e) {
      /* retry */
    }
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function hasCmd(cmd) {
  try {
    execFileSync("which", [cmd], { stdio: "ignore" });
    return true;
  } catch (e) {
    return false;
  }
}

function launch(cmd, args) {
  const child = spawn(cmd, args, {
    stdio: "ignore",
    env: { ...process.env, LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
  });
  children.push(child);
  return child;
}

function xterm(title, geometry, extra = []) {
  if (WLISH) {
    // foot terminal; sway.conf places/sizes windows by title. `extra` is [-bg, color, ...] (xterm style).
    const bg = extra[0] === "-bg" ? extra[1].replace("#", "") : null;
    const colors = bg ? ["-o", `colors.background=${bg}`, "-o", `colors.foreground=${bg}`, "-o", `cursor.color=${bg} ${bg}`] : [];
    launched.add(title);
    return launch("foot", [...(PORTAL && !HAS_WINDOWS ? ["--fullscreen"] : []), "-T", title, "-o", "colors.alpha=1", ...colors, "-e", "sh"]);
  }
  return launch("xterm", ["-T", title, "-geometry", geometry, "-u8", ...extra, "-e", "sh"]);
}

// Wayland exposes no window geometry through the protocol; the test asks sway (IPC) instead.
function swayBounds(title) {
  const walk = (n) => {
    if (n.name === title && n.rect) return n;
    for (const c of [...(n.nodes || []), ...(n.floating_nodes || [])]) {
      const r = walk(c);
      if (r) return r;
    }
    return null;
  };
  const tree = JSON.parse(execFileSync("swaymsg", ["-t", "get_tree", "-r"], { encoding: "utf8" }));
  const n = walk(tree);
  if (!n) return null;
  return { x: n.rect.x, y: n.rect.y, width: n.rect.width, height: n.rect.height };
}

// Portal without a window list: test windows are launched fullscreen, so a synthetic "window" covering the screen stands in.
const launched = new Set();
const findWin = (title) => {
  if (PORTAL && !HAS_WINDOWS) {
    const sz = core.screenSize();
    return launched.has(title) ? { id: title, title, active: true, bounds: { x: 0, y: 0, width: sz.width, height: sz.height } } : undefined;
  }
  const w = core.listWindows().find((w) => w.title === title);
  if (w && WL) {
    const b = swayBounds(title);
    if (!b) return undefined;
    return { ...w, bounds: b };
  }
  return w;
};
const hex = (d, i = 0) => "#" + [0, 1, 2].map((k) => d[i + k].toString(16).padStart(2, "0")).join("").toUpperCase();

function cleanup() {
  for (const c of children) {
    try {
      c.kill("SIGKILL");
    } catch (e) {
      /* ignore */
    }
  }
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (e) {
    /* ignore */
  }
}

(async () => {
  // ── basics ──
  const EXPECT = PORTAL ? "linux-portal" : WL ? "linux-wayland" : "linux-x11";
  await step(`backendName is ${EXPECT}`, async () => {
    assert(backend === EXPECT, `backendName() = ${backend}`);
  });

  await step("capabilities + permissions", async () => {
    const c = core.capabilities();
    if (PORTAL) {
      // honest reporting: unsupported things must carry a reason
      assert(c.input && c.capture, `capabilities: ${JSON.stringify(c)}`);
      if (!c.windows || c.keyState !== true || c.clipboard !== true) assert(c.reason, `unsupported features need a reason: ${JSON.stringify(c)}`);
    } else {
      assert(c.input && c.capture && c.windows, `capabilities: ${JSON.stringify(c)}`);
      assert(c.clipboard === true && c.keyState === true, `capabilities: ${JSON.stringify(c)}`);
    }
    const p = core.permissionsStatus();
    // the portal session is lazy: inputOk/captureOk only become true after the first use
    assert(p.platform === EXPECT && (PORTAL || (p.inputOk && p.captureOk)), `permissions: ${JSON.stringify(p)}`);
  });

  await step("displays + screenSize", async () => {
    const d = core.getDisplays();
    const s = core.screenSize();
    assert(d.length >= 1 && d.some((x) => x.primary), "need a primary display");
    const prim = d.find((x) => x.primary);
    assert(prim.width === s.width && prim.height === s.height, "primary display != screenSize");
    assert(s.width > 0 && s.height > 0, "bad screenSize");
  });

  await step("screenshot dimensions + RGBA length", async () => {
    const s = core.screenSize();
    const img = core.screenshot();
    assert(img.width === s.width && img.height === s.height, `${img.width}x${img.height} != ${s.width}x${s.height}`);
    assert(img.data.length === img.width * img.height * 4, `data length ${img.data.length}`);
    let opaque = true;
    for (let i = 3; i < img.data.length; i += 4 * 997) if (img.data[i] !== 255) opaque = false;
    assert(opaque, "alpha channel must be 255");
    const r = core.screenshot({ region: { x: 5, y: 7, width: 33, height: 21 } });
    assert(r.width === 33 && r.height === 21 && r.data.length === 33 * 21 * 4, "region screenshot size");
    const sc = core.screenshot({ scale: 0.5 });
    assert(sc.width === Math.round(s.width / 2) && sc.data.length === sc.width * sc.height * 4, "scaled screenshot size");
    let threw = false;
    try {
      core.screenshot({ scale: 2 });
    } catch (e) {
      threw = true;
    }
    assert(threw, "scale 2 must be rejected");
  });

  await step("pixelColor out of bounds throws", async () => {
    const s = core.screenSize();
    let threw = false;
    try {
      core.pixelColor(s.width + 10, 5);
    } catch (e) {
      threw = /out of bounds/.test(e.message);
    }
    assert(threw, "expected 'pixel out of bounds'");
  });

  // ── known pixel colour: solid red xterm ──
  const RED = "#FF0000";
  let redWin;
  await step("solid red window: listWindows bounds + pixelColor", async () => {
    xterm("khred", "40x10+300+200", ["-bg", RED, "-fg", RED, "-cr", RED, "-ms", RED]);
    redWin = await waitFor(() => findWin("khred"), 10000, "red xterm in listWindows");
    const b = redWin.bounds;
    const sz = core.screenSize();
    assert(b.width > 100 && b.height > 50, `bounds too small: ${JSON.stringify(b)}`);
    assert(b.x >= 0 && b.y >= 0 && b.x + b.width <= sz.width + 1 && b.y + b.height <= sz.height + 1, `bounds off screen: ${JSON.stringify(b)}`);
    if (PORTAL && !HAS_WINDOWS) {
      await sleep(1500); // let the fullscreen window map + repaint
    } else if (!WL) {
      assert(redWin.pid > 0, "pid missing");
      assert(/xterm/i.test(redWin.app), `app = ${redWin.app}`);
      assert(/xterm/i.test(redWin.exe || ""), `exe = ${redWin.exe}`);
    } else {
      assert(/foot/i.test(redWin.app), `app (app_id) = ${redWin.app}`);
    }
    await sleep(500);
    const x = Math.round(b.x + b.width / 2);
    const y = Math.round(b.y + b.height / 2);
    const color = await waitFor(() => (core.pixelColor(x, y) === RED ? RED : null), 5000, `pixelColor(${x},${y}) == ${RED} (got ${core.pixelColor(x, y)})`);
    assert(color === RED, "not red");
    const img = core.screenshot({ region: { x, y, width: 1, height: 1 } });
    assert(hex(img.data) === RED, `1x1 screenshot is ${hex(img.data)}`);
    assert(img.data[3] === 255, "alpha");
    const full = core.screenshot();
    assert(hex(full.data, (y * full.width + x) * 4) === RED, "full screenshot pixel is not red");
  });

  // ── mouse ──
  await step("moveMouse round-trip", async () => {
    const size = core.screenSize();
    for (const [x, y] of [
      [10, 10],
      [Math.floor(size.width / 2), Math.floor(size.height / 2)],
      [size.width - 20, size.height - 20],
    ]) {
      core.moveMouse(x, y);
      const p = core.mousePosition();
      assert(Math.abs(p.x - x) <= 1 && Math.abs(p.y - y) <= 1, `moved to ${x},${y} but mousePosition is ${p.x},${p.y}`);
    }
  });


  await step("mouseButton press/release does not throw", async () => {
    core.moveMouse(5, 5);
    core.mouseButton("left", true);
    core.mouseButton("left", false);
    core.click("middle");
  });

  // ── focus: click changes the active window ──
  let typeWin;
  if (PORTAL && !HAS_WINDOWS) {
    skip("click changes activeWindow", "capabilities().windows is false");
    await step("focus the typing terminal (fullscreen foot)", async () => {
      children[0].kill("SIGKILL");
      launched.delete("khred");
      xterm("khtype", "60x12+700+300");
      typeWin = findWin("khtype");
      await sleep(2000);
      core.moveMouse(100, 100);
      core.click("left");
      await sleep(300);
    });
  } else
  await step("click changes activeWindow", async () => {
    xterm("khtype", "60x12+700+300");
    typeWin = await waitFor(() => findWin("khtype"), 10000, "khtype xterm in listWindows");
    const center = (w) => [Math.round(w.bounds.x + w.bounds.width / 2), Math.round(w.bounds.y + w.bounds.height / 2)];
    const clickWin = async (title) => {
      const w = findWin(title);
      const [x, y] = center(w);
      core.moveMouse(x, y);
      await sleep(100);
      // A freshly mapped window may still be taking focus from the WM; retry the click.
      for (let attempt = 0; attempt < 3; attempt++) {
        core.click("left");
        const end = Date.now() + 1500;
        while (Date.now() < end && (core.activeWindow() || {}).title !== title) await sleep(100);
        if ((core.activeWindow() || {}).title === title) return;
      }
      throw new Error(`activeWindow != ${title} after clicking its centre (is ${(core.activeWindow() || {}).title})`);
    };
    await sleep(700);
    await clickWin("khred");
    const a = core.activeWindow();
    assert(a && a.active && a.id === redWin.id, "activeWindow should be khred");
    await clickWin("khtype");
    assert(core.listWindows().filter((w) => w.active).length === 1, "exactly one active window");
    const top = core.listWindows()[0];
    assert(top.title === "khtype", `front-most window is ${top.title}`);
  });

  // ── keyboard ──
  const read = (f) => fs.readFileSync(path.join(TMP, f), "utf8");
  // A file is "ready" once the shell redirect created it AND the command wrote to it.
  const hasContent = (f) => fs.existsSync(path.join(TMP, f)) && fs.statSync(path.join(TMP, f)).size > 0;
  const typeLine = async (text) => {
    core.typeText(text);
    core.pressKey("enter");
  };

  await step("typeText + Enter runs a command in the terminal", async () => {
    await sleep(300);
    await typeLine(`echo ok > ${TMP}/khtest`);
    await waitFor(() => hasContent("khtest"), 5000, "khtest file");
    assert(read("khtest").trim() === "ok", `khtest = ${JSON.stringify(read("khtest"))}`);
  });

  await step("typeText: case, symbols, unicode", async () => {
    // Mutter's RemoteDesktop NotifyKeyboardKeysym can only produce keysyms present in the active
    // keymap, so the portal backend is exercised with ASCII only (documented limitation).
    const text = PORTAL
      ? "Hello, World! ~`@#$%^&*()_+-={}[]|:;'<>?/ hello world"
      : "Hello, World! ~`@#$%^&*()_+-={}[]|:;'<>?/ héllo wörld → ✓ 日本 😀";
    // single quotes can't live inside '...', so read the text from a here-doc-free printf of its code points
    const cps = [...text].map((c) => c.codePointAt(0).toString(16));
    fs.writeFileSync(`${TMP}/expected.txt`, text);
    // type it into `cat > file` and finish with Ctrl-D
    await typeLine(`cat > ${TMP}/typed.txt`);
    await sleep(200);
    core.typeText(text);
    core.pressKey("enter");
    await sleep(200);
    core.hotkey(["control", "d"]);
    await waitFor(() => fs.existsSync(`${TMP}/typed.txt`) && fs.statSync(`${TMP}/typed.txt`).size >= Buffer.byteLength(text), 5000, "typed.txt");
    await sleep(200);
    const got = read("typed.txt").replace(/\n$/, "");
    assert(got === text, `typed text mismatch:\n  want ${JSON.stringify(text)}\n  got  ${JSON.stringify(got)} (cps ${cps.length})`);
  });

  await step("hotkey ctrl+c interrupts a running command", async () => {
    await typeLine(`sleep 60`);
    await sleep(500);
    core.hotkey(["control", "c"]);
    await sleep(300);
    await typeLine(`echo after > ${TMP}/hotkey`);
    await waitFor(() => hasContent("hotkey"), 5000, "hotkey file (ctrl+c did not interrupt sleep?)");
    assert(read("hotkey").trim() === "after", "hotkey file content");
  });

  await step("key(): shifted char via pressKey, held Shift via key()", async () => {
    await typeLine(`cat > ${TMP}/keys.txt`);
    await sleep(200);
    core.pressKey("A");
    core.pressKey("!");
    core.hotkey(["shift", "b"]);
    core.pressKey("c");
    core.pressKey("space");
    core.pressKey("tab");
    core.pressKey("enter");
    await sleep(200);
    core.hotkey(["control", "d"]);
    await waitFor(() => fs.existsSync(`${TMP}/keys.txt`) && fs.statSync(`${TMP}/keys.txt`).size >= 5, 5000, "keys.txt");
    await sleep(200);
    assert(read("keys.txt") === "A!Bc \t\n", `keys.txt = ${JSON.stringify(read("keys.txt"))}`);
  });

  if (!HAS_KEYSTATE) skip("keyState tracks held keys", "capabilities().keyState is not true");
  else await step("keyState tracks held keys", async () => {
    for (const k of ["shift", "control", "alt", "meta"]) {
      assert(core.keyState(k) === false, `${k} should start released`);
      core.key(k, true);
      const down = core.keyState(k);
      const downPhys = core.keyState(k, true);
      core.key(k, false);
      assert(down === true && downPhys === true, `${k} should be down after key(${k}, true)`);
      assert(core.keyState(k) === false, `${k} should be released after key(${k}, false)`);
    }
    core.key("a", true);
    assert(core.keyState("a") === true, "'a' held");
    core.key("a", false);
    assert(core.keyState("a") === false, "'a' released");
  });

  await step("scroll does not throw (all directions)", async () => {
    core.moveMouse(typeWin.bounds.x + 50, typeWin.bounds.y + 50);
    core.scroll(0, -3);
    core.scroll(0, 3);
    core.scroll(2, 0);
    core.scroll(-2, 0);
    core.scroll(0, 0);
  });

  // ── clipboard ──
  if (!HAS_CLIPBOARD) skip("clipboard set/get round-trip (+ change count)", "capabilities().clipboard is not true");
  else await step("clipboard set/get round-trip (+ change count)", async () => {
    const c0 = core.clipboardChangeCount();
    const text = `kh clip ✓ é 日本 ${Date.now()}`;
    core.clipboardSetText(text);
    assert(core.clipboardGetText() === text, "get != set");
    assert(core.clipboardChangeCount() !== c0, "change count did not change after set");
    core.clipboardSetText("second");
    assert(core.clipboardGetText() === "second", "second set");
  });

  if ((WL || (PORTAL && HAS_CLIPBOARD)) && hasCmd("wl-copy")) {
    await step("clipboard is visible to other Wayland clients (wl-paste)", async () => {
      const text = `from-core ✓ ${Date.now()}\nline2`;
      core.clipboardSetText(text);
      const out = execFileSync("wl-paste", ["--no-newline"], { encoding: "utf8", timeout: 5000 });
      assert(out === text, `wl-paste = ${JSON.stringify(out)}`);
    });

    await step("core reads text owned by another client (wl-copy)", async () => {
      const before = core.clipboardChangeCount();
      const text = `from-wl-copy ✓ ${Date.now()}`;
      execFileSync("wl-copy", [text], { stdio: "ignore", timeout: 5000 });
      await sleep(300);
      const got = core.clipboardGetText();
      assert(got === text, `core read ${JSON.stringify(got)}`);
      assert(core.clipboardChangeCount() !== before, "change count did not change on foreign owner");
    });
  }

  if (!WL && hasCmd("xclip")) {
    await step("clipboard is visible to other X clients (xclip -o)", async () => {
      const text = `from-core ✓ ${Date.now()}\nline2`;
      core.clipboardSetText(text);
      const out = execFileSync("xclip", ["-selection", "clipboard", "-o"], { encoding: "utf8", timeout: 5000 });
      assert(out === text, `xclip -o = ${JSON.stringify(out)}`);
    });

    await step("core reads text owned by another client (xclip -i)", async () => {
      const before = core.clipboardChangeCount();
      const text = `from-xclip ✓ ${Date.now()}`;
      execFileSync("xclip", ["-selection", "clipboard", "-i"], { input: text, stdio: ["pipe", "ignore", "ignore"], timeout: 5000 });
      await sleep(300);
      const got = core.clipboardGetText();
      assert(got === text, `core read ${JSON.stringify(got)}`);
      assert(core.clipboardChangeCount() !== before, "change count did not change on foreign owner");
    });
  }

  if (!HAS_CLIPBOARD) skip("clipboard text round-trips through typeText", "capabilities().clipboard is not true");
  else await step("clipboard text round-trips through typeText", async () => {
    core.clipboardSetText("pasted-ok");
    // the keyState step typed a bare "a" into the shell line; clear it (Ctrl+U)
    core.hotkey(["control", "u"]);
    await typeLine(`echo ${core.clipboardGetText()} > ${TMP}/paste`);
    await waitFor(() => hasContent("paste"), 5000, "paste file");
    assert(read("paste").trim() === "pasted-ok", "paste content");
  });

  await step("beep does not throw", async () => {
    core.beep();
  });

  if (!HAS_WINDOWS) skip("listWindows: ordering, ids, bounds", "capabilities().windows is false");
  else await step("listWindows: ordering, ids, bounds", async () => {
    const wins = core.listWindows();
    const t = wins.find((w) => w.title === "khtype");
    const r = wins.find((w) => w.title === "khred");
    assert(t && r, "both test windows listed");
    assert(wins.indexOf(t) < wins.indexOf(r), "khtype (focused last) should be in front of khred");
    assert(new Set(wins.map((w) => w.id)).size === wins.length, "ids unique");
    // Wayland (foreign-toplevel) has no geometry/pid: bounds are zeroed there by design.
    if (!WL) for (const w of wins) assert(w.bounds.width > 0 && w.bounds.height > 0, `bad bounds ${JSON.stringify(w)}`);
    // closing a window removes it
    if (WL) children[0].kill("SIGKILL");
    else process.kill(redWin.pid, "SIGKILL");
    await waitFor(() => !findWin("khred"), 5000, "khred to disappear");
  });

  cleanup();
  const w = Math.max(...results.map((r) => r.name.length));
  console.log(`\nLinux e2e results (backend: ${backend}, DISPLAY=${process.env.DISPLAY || ""} WAYLAND_DISPLAY=${process.env.WAYLAND_DISPLAY || ""})`);
  for (const r of results) {
    console.log(`${r.skipped ? "SKIP" : r.ok ? "PASS" : "FAIL"}  ${r.name.padEnd(w)}  ${String(r.ms).padStart(5)}ms${r.skipped ? "  " + r.why : r.ok ? "" : "  " + r.err}`);
  }
  const failed = results.filter((r) => !r.ok).length;
  const skipped = results.filter((r) => r.skipped).length;
  console.log(`\n${results.length - failed - skipped}/${results.length - skipped} passed${skipped ? ` (${skipped} skipped: unsupported per capabilities())` : ""}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [`### Linux e2e (${backend})`, "", "| step | result | ms | detail |", "|---|---|---|---|"]
      .concat(results.map((r) => `| ${r.name} | ${r.skipped ? "SKIP" : r.ok ? "PASS" : "FAIL"} | ${r.ms} | ${r.skipped ? r.why : r.ok ? "" : String(r.err).replace(/\|/g, "\\|").replace(/\n/g, " ")} |`))
      .join("\n");
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
  }
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  cleanup();
  console.error("linux e2e crashed:", e);
  process.exit(1);
});
