// Windows end-to-end test for the native core (runs in the manual
// `computer-native` GitHub workflow on windows-latest, or on a real Windows box).
// Drives a real Notepad window: type unicode, select-all/copy, verify the
// clipboard round-trip, screenshot + pixel checks, mouse round-trip, keyState.
//
// Run: node test/windows/e2e.js      (exit code != 0 on any failure)
"use strict";
const { spawn, execSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

if (process.platform !== "win32") {
  console.log("windows e2e: skipped (not win32)");
  process.exit(0);
}

const { ComputerCore } = require("../../index.js");
const core = new ComputerCore();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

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
  let last;
  while (Date.now() < end) {
    try {
      last = fn();
      if (last) return last;
    } catch (e) {
      /* retry */
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function findNotepad() {
  const wins = core.listWindows();
  return wins.find((w) => (w.exe || "").toLowerCase().startsWith("notepad") && w.bounds.width > 50);
}

function killNotepad() {
  try {
    execSync("taskkill /F /IM notepad.exe /T", { stdio: "ignore" });
  } catch (e) {
    /* none running */
  }
  // Windows 11 Notepad is a packaged app; its host may be named differently.
  try {
    execSync("taskkill /F /IM Notepad.exe", { stdio: "ignore" });
  } catch (e) {
    /* ignore */
  }
}

(async () => {
  const textFile = path.join(os.tmpdir(), "knowhow-e2e.txt");
  fs.writeFileSync(textFile, "");
  const sample = "héllo wörld 😀 日本語 knowhow";
  let win;

  await step("capabilities", async () => {
    const c = core.capabilities();
    for (const k of ["input", "capture", "windows", "clipboard", "keyState"]) {
      assert(c[k] === true, `capabilities().${k} should be true, got ${c[k]}`);
    }
  });

  await step("launch notepad + listWindows", async () => {
    killNotepad();
    // `start` detaches properly for the packaged Win11 app too.
    spawn("cmd.exe", ["/c", "start", "", "notepad.exe", textFile], { detached: true, stdio: "ignore" }).unref();
    win = await waitFor(findNotepad, 20000, "a Notepad window in listWindows()");
    assert(win.bounds.width > 0 && win.bounds.height > 0, "notepad bounds are empty");
  });

  await step("click focuses notepad", async () => {
    const b = win.bounds;
    core.moveMouse(Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2));
    core.click("left");
    await sleep(500);
    const active = core.activeWindow();
    assert(active && (active.exe || "").toLowerCase().startsWith("notepad"), `active window is ${active && active.exe}`);
  });

  await step("typeText unicode + clipboard round-trip", async () => {
    core.clipboardSetText("__sentinel__");
    core.typeText(sample);
    await sleep(500);
    core.hotkey(["control", "a"]);
    await sleep(200);
    core.hotkey(["control", "c"]);
    await sleep(500);
    const got = core.clipboardGetText();
    assert(got === sample, `clipboard ${JSON.stringify(got)} != typed ${JSON.stringify(sample)}`);
  });

  await step("clipboard set/get unicode + changeCount", async () => {
    const before = core.clipboardChangeCount();
    core.clipboardSetText("ünïcode ✓ 😀");
    assert(core.clipboardGetText() === "ünïcode ✓ 😀", "unicode clipboard mismatch");
    assert(core.clipboardChangeCount() !== before, "changeCount did not change after set");
    core.clipboardSetText("");
    const empty = core.clipboardGetText();
    assert(empty === "" || empty === null, `empty clipboard returned ${JSON.stringify(empty)}`);
  });

  await step("screenSize + screenshot dims", async () => {
    const size = core.screenSize();
    assert(size.width > 0 && size.height > 0, "screenSize not positive");
    const img = core.screenshot();
    assert(img.data.length === img.width * img.height * 4, "RGBA length mismatch");
    assert(img.width === size.width && img.height === size.height, `screenshot ${img.width}x${img.height} != screenSize ${size.width}x${size.height}`);
    const half = core.screenshot({ scale: 0.5 });
    assert(Math.abs(half.width - Math.round(size.width / 2)) <= 1, "scale 0.5 width wrong");
  });

  await step("pixelColor matches screenshot", async () => {
    const b = win.bounds;
    const x = Math.round(b.x + b.width / 2);
    const y = Math.round(b.y + b.height / 2);
    const color = core.pixelColor(x, y);
    assert(/^#[0-9A-F]{6}$/.test(color), `bad colour ${color}`);
    const img = core.screenshot({ region: { x, y, width: 1, height: 1 } });
    const hex = "#" + [0, 1, 2].map((i) => img.data[i].toString(16).padStart(2, "0")).join("").toUpperCase();
    assert(hex === color, `pixelColor ${color} != 1x1 screenshot ${hex}`);
  });

  await step("moveMouse round-trip (+-1px)", async () => {
    const size = core.screenSize();
    for (const [x, y] of [[10, 10], [Math.floor(size.width / 2), Math.floor(size.height / 2)], [size.width - 20, size.height - 20]]) {
      core.moveMouse(x, y);
      await sleep(100);
      const p = core.mousePosition();
      assert(Math.abs(p.x - x) <= 1 && Math.abs(p.y - y) <= 1, `moved to ${x},${y} but mousePosition is ${p.x},${p.y}`);
    }
  });

  await step("keyState", async () => {
    assert(core.keyState("shift") === false, "shift should start released");
    core.key("shift", true);
    await sleep(100);
    const down = core.keyState("shift");
    core.key("shift", false);
    await sleep(100);
    assert(down === true, "shift should be down after key(shift,true)");
    assert(core.keyState("shift") === false, "shift should be released after key(shift,false)");
  });

  killNotepad();
  try {
    fs.unlinkSync(textFile);
  } catch (e) {
    /* ignore */
  }

  const w = Math.max(...results.map((r) => r.name.length));
  console.log("\nWindows e2e results");
  for (const r of results) {
    console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name.padEnd(w)}  ${String(r.ms).padStart(5)}ms${r.ok ? "" : "  " + r.err}`);
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = ["### Windows e2e", "", "| step | result | ms | detail |", "|---|---|---|---|"]
      .concat(results.map((r) => `| ${r.name} | ${r.ok ? "PASS" : "FAIL"} | ${r.ms} | ${r.ok ? "" : String(r.err).replace(/\|/g, "\\|")} |`))
      .join("\n");
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
  }
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  killNotepad();
  console.error("windows e2e crashed:", e);
  process.exit(1);
});
