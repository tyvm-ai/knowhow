// Headless / degraded-start e2e of knowhow-computer-host on Linux. The host must start and serve IPC
// when there is no display, no GUI helper, or a helper that cannot load GTK; it logs why the GUI/tray
// is off and the kill-switch hook failure is reported actionably (never a crash).
//   node test/linux/headless-e2e.js      (no X server or Wayland compositor needed)
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { sleep, step, assert, waitFor, startHost, startRelay, finish, findBin, results } = require("./lib");

const BAD_ENV = { DISPLAY: "", WAYLAND_DISPLAY: "", XDG_RUNTIME_DIR: "", DBUS_SESSION_BUS_ADDRESS: "" };

async function scenario(name, opts, check) {
  await step(name, async () => {
    const h = await startHost(opts);
    let d;
    try {
      await sleep(600);
      assert(h.status.version || h.status.platform, "status missing: " + JSON.stringify(h.status));
      d = await startRelay(h, "hl");
      // IPC works: status roundtrip over the control channel
      const st = await h.control.req({ type: "status" });
      assert(st.ok, "status failed: " + JSON.stringify(st));
      // GUI requests degrade to an error reply (no UI backend), they must not hang or crash the host
      d.clear();
      const g = await d.req({ type: "guiCreate", windowId: "w", spec: { title: "x", width: 100, height: 100, layout: { type: "column", children: [] } }, show: true }, 8000);
      assert(g.ok === false && g.error, "guiCreate should fail without a GUI: " + JSON.stringify(g));
      assert(!h.exited, "host exited");
      await check(h, st.result || {});
    } finally {
      if (d) d.close();
      await h.stop();
    }
  });
}

async function main() {
  console.log("== host (headless / degraded) ==");
  await scenario("no DISPLAY/WAYLAND_DISPLAY: GUI disabled, host + IPC fine, hook error actionable", { env: BAD_ENV }, async (h, st) => {
    const log = h.log();
    assert(/GUI\/tray disabled: no DISPLAY or WAYLAND_DISPLAY/.test(log), "fallback log line missing:\n" + log);
    assert(!/GUI helper up/.test(log), "helper must not start headless");
    if (st.killSwitchArmed === false) {
      assert(st.hookError && st.hookError.length > 30, "hookError not actionable: " + JSON.stringify(st));
      assert(/kill switch NOT armed/.test(log), "NOT armed notice missing:\n" + log);
    }
    console.log("    kill switch armed=" + st.killSwitchArmed + (st.hookError ? " hookError=" + st.hookError.slice(0, 160) : ""));
  });

  await scenario("GUI helper binary missing: GUI disabled with a clear line", { env: { ...BAD_ENV, DISPLAY: ":77", KNOWHOW_COMPUTER_GUI_BIN: "/nonexistent/knowhow-computer-gui" }, noGui: true }, async (h) => {
    assert(/GUI\/tray disabled: GUI helper `knowhow-computer-gui` not found/.test(h.log()), "log:\n" + h.log());
  });

  // A helper that cannot load GTK (ld.so error => exits 127 before saying anything).
  const fake = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "khfake-")), "knowhow-computer-gui");
  fs.writeFileSync(fake, "#!/bin/sh\necho 'knowhow-computer-gui: error while loading shared libraries: libgtk-3.so.0: cannot open shared object file' >&2\nexit 127\n", { mode: 0o755 });
  await scenario("helper cannot load GTK (exits at once): GUI disabled, host unaffected", { env: { ...BAD_ENV, DISPLAY: ":77", KNOWHOW_COMPUTER_GUI_BIN: fake }, noGui: true }, async (h) => {
    assert(/GUI\/tray disabled: GUI helper exited or did not become ready/.test(h.log()), "log:\n" + h.log());
  });

  const real = findBin("knowhow-computer-gui", "KNOWHOW_COMPUTER_GUI_BIN");
  if (real) {
    await scenario("real helper, unreachable display (:77): GUI disabled", { env: { ...BAD_ENV, DISPLAY: ":77", KNOWHOW_COMPUTER_GUI_BIN: real }, noGui: true }, async (h) => {
      // libgtk present => helper says Failed; libgtk absent (bare image) => it dies at exec. Both degrade.
      assert(/GUI\/tray disabled: GUI helper (failed to start|exited or did not become ready)/.test(h.log()), "log:\n" + h.log());
    });
  } else {
    console.log("  (real GUI helper not built; skipping the unreachable-display scenario)");
  }

  await step("helper exits when the host dies (no orphan helper)", async () => {
    // Only meaningful with a display; skip silently when none is available.
    if (!process.env.DISPLAY || !real) return;
    const h = await startHost({ args: ["--no-tray"] });
    await waitFor(() => /GUI helper up/.test(h.log()), 8000, "helper up");
    const cp = require("child_process");
    const kids = () => cp.execSync(`pgrep -P ${h.proc.pid} || true`).toString().trim().split("\n").filter(Boolean);
    const before = kids(); // the helper is a direct child of the host
    assert(before.length >= 1, "helper process not found");
    h.proc.kill("SIGKILL");
    // alive = still has a cmdline (a reaped-by-nobody zombie in a container without init does not count)
    const alive = (pid) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").length > 0; } catch (_) { return false; } };
    await waitFor(() => before.every((p) => !alive(p)), 6000, "helper exit after host SIGKILL");
  });
}

main().then(() => process.exit(finish("host headless e2e")), (e) => { console.error(e); finish("host headless e2e"); process.exit(1); });
