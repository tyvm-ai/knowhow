// Shared harness for the Linux host e2e tests (x11 / wayland / headless).
//
// Starts a real `knowhow-computer-host --foreground` with a throw-away $HOME, authenticates a
// *control* client (host.token) and starts test/linux/relay-worker.js as an approved automation.
// The relay worker exposes the plain worker protocol on a unix socket ($KH_RELAY), so the test
// "driver" can send registerHotkey / guiCreate / dialog / tooltip ... and receive guiEvent / hotkey
// exactly like a real worker (see PROTOCOL.md).
"use strict";
const { spawn, execFileSync } = require("child_process");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

function skip(name, why) {
  results.push({ name, ok: true, skipped: true, why, ms: 0 });
  console.log(`  - SKIP ${name} (${why})`);
}
async function step(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
  } catch (e) {
    results.push({ name, ok: false, ms: Date.now() - t0, err: (e && e.message) || String(e) });
    console.log(`  ✗ ${name}: ${(e && e.message) || e}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(60);
  }
  throw new Error(`timed out waiting for ${what}${last ? ` (${last.message})` : ""}`);
}

/** NDJSON client with an inbox you can wait on. */
class Client {
  constructor(sock) {
    this.sock = sock;
    this.inbox = [];
    this.buf = "";
    this.nextId = 1;
  }
  connect(path) {
    return new Promise((resolve, reject) => {
      this.sock = net.createConnection(path);
      this.sock.on("connect", resolve);
      this.sock.on("error", reject);
      this.sock.on("data", (d) => {
        this.buf += d.toString();
        let i;
        while ((i = this.buf.indexOf("\n")) >= 0) {
          const line = this.buf.slice(0, i);
          this.buf = this.buf.slice(i + 1);
          if (line.trim()) {
            try {
              this.inbox.push(JSON.parse(line));
            } catch (_) {}
          }
        }
      });
    });
  }
  send(obj) {
    this.sock.write(JSON.stringify(obj) + "\n");
  }
  /** Send with a reqId; resolve with the reply object. */
  async req(obj, ms = 8000) {
    const reqId = `r${this.nextId++}`;
    this.send({ ...obj, reqId });
    const r = await waitFor(() => this.take((m) => m.reqId === reqId), ms, `reply to ${obj.type}`);
    return r;
  }
  /** Remove and return the first inbox message matching pred. */
  take(pred) {
    const i = this.inbox.findIndex(pred);
    return i >= 0 ? this.inbox.splice(i, 1)[0] : null;
  }
  find(pred) {
    return this.inbox.find(pred) || null;
  }
  wait(pred, ms, what) {
    return waitFor(() => this.take(pred), ms, what);
  }
  clear() {
    this.inbox.length = 0;
  }
  close() {
    try {
      this.sock.destroy();
    } catch (_) {}
  }
}

function pkgDir() {
  return path.resolve(__dirname, "..", "..");
}

/** Locate host / gui helper binaries (env first, then cargo target dirs). */
function findBin(name, envVar) {
  const cands = [
    process.env[envVar],
    process.env.CARGO_TARGET_DIR && path.join(process.env.CARGO_TARGET_DIR, "release", name),
    process.env.CARGO_TARGET_DIR && path.join(process.env.CARGO_TARGET_DIR, "debug", name),
    path.join(pkgDir(), "target", "release", name),
    path.join(pkgDir(), "bin", `${process.platform}-${process.arch}`, name),
  ].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return c;
  return null;
}

/**
 * Start the host. opts: { env, args, noGui }.
 * Returns { proc, home, log(), control, stop() }.
 */
async function startHost(opts = {}) {
  const hostBin = findBin("knowhow-computer-host", "KNOWHOW_COMPUTER_HOST_BIN");
  assert(hostBin, "knowhow-computer-host binary not found (build it or set KNOWHOW_COMPUTER_HOST_BIN)");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "khhost-home-"));
  const relay = path.join(home, "relay.sock");
  const relayScript = path.join(__dirname, "relay-worker.js");
  const env = {
    ...process.env,
    HOME: home,
    KH_RELAY: relay,
    ...(opts.env || {}),
  };
  delete env.KNOWHOW_CU_NO_UI;
  if (!opts.noGui) {
    const gui = findBin("knowhow-computer-gui", "KNOWHOW_COMPUTER_GUI_BIN");
    if (gui && !env.KNOWHOW_COMPUTER_GUI_BIN) env.KNOWHOW_COMPUTER_GUI_BIN = gui;
  }
  // Pre-approve the relay automation (approvals.json: real path -> {approvedAt}).
  const cu = path.join(home, ".knowhow", "computer-use");
  fs.mkdirSync(cu, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(cu, "approvals.json"),
    JSON.stringify({ approvals: { [fs.realpathSync(relayScript)]: { approvedAt: Date.now() } } })
  );
  const logPath = path.join(home, "host.out");
  const logFd = fs.openSync(logPath, "w");
  const proc = spawn(
    hostBin,
    ["--foreground", ...(opts.args || []), "--node", process.execPath, "--runner", relayScript],
    { env, stdio: ["ignore", logFd, logFd] }
  );
  const h = {
    proc,
    home,
    relay,
    relayScript,
    env,
    log: () => fs.readFileSync(logPath, "utf8"),
    exited: false,
  };
  proc.on("exit", () => (h.exited = true));
  const sockPath = path.join(home, ".knowhow", "run", "host.sock");
  await waitFor(() => fs.existsSync(sockPath), 15000, `host socket (log: ${h.log().slice(-400)})`);
  const control = new Client();
  await control.connect(sockPath);
  const token = fs.readFileSync(path.join(cu, "host.token"), "utf8").trim();
  const hello = await control.req({ type: "hello", role: "control", token });
  assert(hello.ok, "control hello failed: " + JSON.stringify(hello));
  h.control = control;
  h.newControl = async () => {
    const c = new Client();
    await c.connect(sockPath);
    const r = await c.req({ type: "hello", role: "control", token });
    assert(r.ok, "control hello failed");
    return c;
  };
  h.status = hello.result;
  h.stop = async () => {
    try {
      control.send({ type: "shutdown" });
    } catch (_) {}
    await waitFor(() => h.exited, 4000, "host exit").catch(() => proc.kill("SIGKILL"));
    control.close();
  };
  return h;
}

/** Start the relay worker through the host; returns a driver Client speaking the worker protocol. */
async function startRelay(h, name = "relay") {
  const r = await h.control.req({ type: "start", automationPath: h.relayScript, name });
  assert(r.ok, "start failed: " + JSON.stringify(r));
  await waitFor(() => fs.existsSync(h.relay), 8000, "relay socket");
  const d = new Client();
  await d.connect(h.relay);
  h.worker = r.result.worker;
  return d;
}

function finish(title) {
  const real = results.filter((r) => !r.skipped);
  const pass = real.filter((r) => r.ok).length;
  const skipped = results.filter((r) => r.skipped).length;
  const failed = real.filter((r) => !r.ok);
  console.log(`\n${title}: ${pass}/${real.length} passed, ${skipped} skipped`);
  for (const f of failed) console.log(`  FAIL ${f.name}: ${f.err}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `### ${title}\n- passed: ${pass}/${real.length}, skipped: ${skipped}\n` +
          failed.map((f) => `- FAIL ${f.name}: ${f.err}\n`).join("")
      );
    } catch (_) {}
  }
  return failed.length === 0 ? 0 : 1;
}

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
}

module.exports = { sleep, step, skip, assert, waitFor, Client, startHost, startRelay, finish, sh, findBin, results, pkgDir };
