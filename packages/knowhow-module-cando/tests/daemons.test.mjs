import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import net from "node:net";

const require = createRequire(import.meta.url);
const m = require("../ts_build/index.js");

const FAKE_DAEMON = `
const http = require("http");
const a = process.argv.slice(2);
const port = Number(a[a.indexOf("--api-port") + 1]);
http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url.startsWith("/v1/web")) return res.end(JSON.stringify({ url: "u", text: "fake", observedAt: 1, observer: "fake", source: "origin", agreement: 1, args: a }));
  res.end(JSON.stringify({ peerId: "fakepeer", args: a }));
}).listen(port, "127.0.0.1", () => console.log("api http://127.0.0.1:" + port));
process.on("SIGTERM", () => process.exit(0));
`;

const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

test("parseApps / buildArgs", () => {
  assert.deepEqual(m.parseApps("web,poe"), ["web", "poe"]);
  assert.deepEqual(m.parseApps("all"), ["web", "search", "poe"]);
  assert.deepEqual(m.parseApps("web-cache,poe-trade,web"), ["web", "poe"]);
  assert.throws(() => m.parseApps("nope"), /unknown app/);
  process.env.CANDO_WEB_URL = "http://127.0.0.1:4999";
  const a = m.buildArgs("web", { share: true, allowPrivate: true, bootstrap: "/ip4/1.2.3.4/tcp/1", extraArgs: { web: ["-v"] } }, "/tmp/d");
  assert.deepEqual(a.slice(0, 1), ["start"]);
  assert.ok(a.includes("--share") && a.includes("--allow-private") && a.includes("-v"));
  assert.equal(a[a.indexOf("--api-port") + 1], "4999");
  assert.equal(a[a.indexOf("--bootstrap") + 1], "/ip4/1.2.3.4/tcp/1");
  const p = m.buildArgs("poe", { share: true, allowPrivate: true, origin: "http://o" }, "/tmp/d");
  assert.ok(!p.includes("--share") && !p.includes("--allow-private"), "poe-trade has neither flag");
  assert.equal(p[p.indexOf("--origin") + 1], "http://o");
  assert.ok(m.buildArgs("poe", { live: true }, "/tmp/d").includes("--live"));
  assert.deepEqual(m.APP_ENTRY.poe, "apps/poe-trade/dist/node/cli.js");
  delete process.env.CANDO_WEB_URL;
});

test("start/stop/logs/status/autoStart against a fake daemon", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kh-cando-ut-"));
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(path.join(repo, "apps/web-cache/dist"), { recursive: true });
  fs.writeFileSync(path.join(repo, "apps/web-cache/dist/cli.js"), FAKE_DAEMON);
  const port = await freePort();
  const env = { CANDO_REPO: repo, CANDO_DATA_DIR: path.join(tmp, "data"), CANDO_WEB_URL: `http://127.0.0.1:${port}` };
  const saved = {};
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; process.env[k] = env[k]; }
  t.after(async () => {
    await m.stopDaemon("web").catch(() => {});
    for (const k of Object.keys(env)) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
    delete process.env.CANDO_AUTOSTART;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // missing app build -> clear error
  await assert.rejects(m.startDaemon("search"), /not built|npm run build|not found/i);

  assert.equal((await m.stopDaemon("web")).status, "not-running");
  const r = await m.startDaemon("web", { allowPrivate: true });
  assert.equal(r.status, "started");
  assert.equal(r.apiUrl, `http://127.0.0.1:${port}`);
  assert.ok(m.isAlive(r.pid));
  assert.equal(m.readPid(m.getSettings().dataDir, "web").pid, r.pid);
  assert.equal((await m.startDaemon("web")).status, "already-running");

  const got = await m.candoGet({ url: "http://x/" });
  assert.equal(got.text, "fake");
  const st = await m.candoStatus();
  assert.equal(st.web.up, true);
  assert.equal(st.web.peerId, "fakepeer");
  assert.match(m.tailLog("web", 5), /api http:\/\/127\.0\.0\.1:/);

  const s = await m.stopDaemon("web");
  assert.ok(["stopped", "killed"].includes(s.status));
  assert.equal(m.isAlive(r.pid), false);
  await assert.rejects(m.candoGet({ url: "http://x/" }), /knowhow cando start --apps web/);

  // autoStart: tool call with the daemon down starts it and retries
  process.env.CANDO_AUTOSTART = "1";
  const auto = await m.candoGet({ url: "http://x/" });
  assert.equal(auto.text, "fake");
  assert.equal(m.isAlive(m.readPid(m.getSettings().dataDir, "web").pid), true);
  // candoStatus must NOT autostart other daemons
  const st2 = await m.candoStatus();
  assert.equal(st2.search.up, false);
  assert.equal(fs.existsSync(m.pidFile(m.getSettings().dataDir, "search")), false);
});
