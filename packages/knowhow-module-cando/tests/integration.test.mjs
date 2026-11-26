// Opt-in: CANDO_IT=1 npm test. Needs a built CanDo repo (CANDO_REPO, default ~/dev/cyg).
// Starts a real web-cache daemon + the web-cache local origin on temp ports/dirs, calls the tools, kills everything.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const require = createRequire(import.meta.url);
const m = require("../ts_build/index.js");
const skip = process.env.CANDO_IT !== "1" && "set CANDO_IT=1 to run against real daemons";

test("real web-cache daemon via knowhow-module-cando", { skip }, async (t) => {
  const repo = m.getSettings().repoDir;
  const originEntry = path.join(repo, "apps/web-cache/dist/origin.js");
  assert.ok(fs.existsSync(originEntry), `build CanDo first: ${originEntry}`);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kh-cando-it-"));
  process.env.CANDO_DATA_DIR = dataDir;
  process.env.CANDO_WEB_URL = "http://127.0.0.1:4767";
  const origin = spawn(process.execPath, [originEntry, "--port", "8098"], { stdio: "ignore" });
  t.after(async () => {
    origin.kill("SIGTERM");
    await m.stopDaemon("web");
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  await new Promise((r) => setTimeout(r, 800));
  const started = await m.startDaemon("web", { allowPrivate: true, share: true });
  assert.equal(started.status, "started");
  assert.equal((await m.startDaemon("web")).status, "already-running");
  const url = "http://127.0.0.1:8098/article/hello";
  const first = await m.candoGet({ url });
  assert.equal(first.provenance.source, "origin");
  assert.match(first.text, /CanDo/);
  const second = await m.candoGet({ url, mode: "cache-only" });
  assert.equal(second.provenance.source, "local");
  assert.equal((await m.candoHistory({ url })).count, 1);
  const st = await m.candoStatus();
  assert.equal(st.web.up, true);
  assert.equal(st.search.up, false);
  assert.equal((await m.stopDaemon("web")).status, "stopped");
});
