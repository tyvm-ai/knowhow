#!/usr/bin/env node
/**
 * Offline integration smoke test: `knowhow agent --runtime claude-code|codex` delegating to
 * external runtimes, using FAKE `claude` (stream-json) and `codex-acp` (ACP
 * JSON-RPC) executables. No logins, no provider/network, no real CLIs.
 *
 *   node packages/knowhow/scripts/runtime-delegation-smoke.cjs [--keep] [--verbose]
 *
 * Needs compiled output (`npm run build` in packages/knowhow and
 * packages/knowhow-module-acp). Everything runs in a temp HOME + workspace with NO agents defined in
 * knowhow.json (the runtime flag selects a trusted built-in adapter). Fakes log to
 * a file next to themselves (__dirname), because safe-mode runtimes hand the child
 * an allowlisted env (FAKE_LOG would be stripped);
 * PATH is prefixed with a dir holding the fakes so the real presets' default
 * commands (`claude`, `codex-acp`) resolve to them. Sentinel API keys are put in
 * the parent env and must be STRIPPED from the child env (subscription auth).
 * Exits non-zero on any failure.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const KEEP = process.argv.includes("--keep");
const VERBOSE = process.argv.includes("--verbose");
const TIMEOUT_MS = Number(process.env.SMOKE_TIMEOUT_MS || 60000);
const pkgRoot = path.resolve(__dirname, "..");
const cliBin = path.join(pkgRoot, "bin", "knowhow.js");
const acpEntry = path.resolve(pkgRoot, "..", "knowhow-module-acp", "ts_build", "index.js");

const CLAUDE_FAKE = `#!/usr/bin/env node
// fake claude: stream-json in/out
const fs = require("fs");
const e = process.env;
const LOG = require("path").join(__dirname, "fake.log"); // not env: safe mode strips it
fs.appendFileSync(LOG, JSON.stringify({ bin: "claude", argv: process.argv.slice(2), cwd: process.cwd(),
  env: { OPENAI_API_KEY: e.OPENAI_API_KEY, ANTHROPIC_API_KEY: e.ANTHROPIC_API_KEY, HOME: e.HOME } }) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "system", subtype: "init", session_id: "fake-claude-session", model: "fake-claude", tools: [], mcp_servers: [] });
require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  if (m.type !== "user") return;
  const c = m.message && m.message.content;
  fs.appendFileSync(LOG, JSON.stringify({ bin: "claude", prompt: typeof c === "string" ? c : JSON.stringify(c) }) + "\\n");
  out({ type: "assistant", message: { content: [{ type: "text", text: "FAKE_CLAUDE_REPLY" }] } });
  out({ type: "result", subtype: "success", result: "FAKE_CLAUDE_DONE", is_error: false, total_cost_usd: 0, session_id: "fake-claude-session" });
});
`;

const CODEX_FAKE = `#!/usr/bin/env node
// fake codex-acp: minimal ACP agent over newline-delimited JSON-RPC
const fs = require("fs");
const e = process.env;
const LOG = require("path").join(__dirname, "fake.log"); // not env: safe mode strips it
const log = (o) => fs.appendFileSync(LOG, JSON.stringify(o) + "\\n");
log({ bin: "codex-acp", argv: process.argv.slice(2), cwd: process.cwd(),
  env: { OPENAI_API_KEY: e.OPENAI_API_KEY, OPENAI_BASE_URL: e.OPENAI_BASE_URL, CODEX_API_KEY: e.CODEX_API_KEY, HOME: e.HOME } });
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  if (m.id === undefined || m.id === null || !m.method) return; // notifications / responses
  log({ bin: "codex-acp", method: m.method });
  switch (m.method) {
    case "initialize":
      return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
    case "session/new":
      return send({ id: m.id, result: { sessionId: "fake-codex-session" } });
    case "session/prompt": {
      const text = (m.params.prompt || []).map((p) => p.text || "").join("");
      log({ bin: "codex-acp", prompt: text });
      send({ method: "session/update", params: { sessionId: m.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FAKE_CODEX_REPLY" } } } });
      return send({ id: m.id, result: { stopReason: "end_turn" } });
    }
    default:
      return send({ id: m.id, result: {} });
  }
});
`;

const failures = [];
const check = (cond, msg) => {
  if (cond) console.log("  ok   " + msg);
  else { console.log("  FAIL " + msg); failures.push(msg); }
};

function runCli(args, env, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliBin, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => { out += "\n[smoke] TIMEOUT, killing"; child.kill("SIGKILL"); }, TIMEOUT_MS);
    child.on("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal, out }); });
  });
}
const readLog = (file) =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];

async function main() {
  for (const [p, hint] of [[path.join(pkgRoot, "ts_build", "src", "cli.js"), "npm run build in packages/knowhow"],
                           [acpEntry, "npm run build in packages/knowhow-module-acp"]]) {
    if (!fs.existsSync(p)) { console.error(`Missing ${p} (${hint})`); process.exit(2); }
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-runtime-smoke-"));
  const home = path.join(root, "home");
  const ws = path.join(root, "workspace");
  const bin = path.join(root, "bin");
  const logFile = path.join(bin, "fake.log"); // fakes write next to themselves
  for (const d of [home, path.join(home, ".knowhow"), path.join(ws, ".knowhow"), bin]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(bin, "claude"), CLAUDE_FAKE, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "codex-acp"), CODEX_FAKE, { mode: 0o755 });
  fs.writeFileSync(path.join(ws, ".knowhow", "knowhow.json"), JSON.stringify({
    modules: [acpEntry],
  }, null, 2));

  const env = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HOME: home, USERPROFILE: home,
    // sentinels: must NOT reach the fakes (subscription auth strips them)
    OPENAI_API_KEY: "sk-SMOKE-LEAK-openai", OPENAI_BASE_URL: "http://127.0.0.1:9/leak", CODEX_API_KEY: "sk-SMOKE-LEAK-codex",
    ANTHROPIC_API_KEY: "sk-SMOKE-LEAK-anthropic",
    NO_COLOR: "1", CI: "1",
  };
  console.log(`temp root: ${root}`);

  const cases = [
    { runtime: "claude-code", bin: "claude", reply: "FAKE_CLAUDE_DONE", leakKeys: ["ANTHROPIC_API_KEY"] },
    { runtime: "codex", bin: "codex-acp", reply: "FAKE_CODEX_REPLY", leakKeys: ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY"] },
  ];
  for (const c of cases) {
    console.log(`\n[${c.runtime}] knowhow agent --runtime ${c.runtime}`);
    fs.rmSync(logFile, { force: true });
    const prompt = `smoke-prompt-${c.bin}`;
    const r = await runCli(["agent", "--runtime", c.runtime, "--input", prompt, "--no-plugins", "--no-sync-remote"], env, ws);
    if (VERBOSE || r.code !== 0) console.log(r.out.split("\n").map((l) => "    | " + l).join("\n"));
    const log = readLog(logFile);
    const start = log.find((e) => e.bin === c.bin && e.argv);
    check(r.code === 0, `CLI exited 0 (got ${r.code}${r.signal ? "/" + r.signal : ""})`);
    check(!!start, `fake ${c.bin} was spawned`);
    check(!!start && fs.realpathSync(start.cwd) === fs.realpathSync(ws), `${c.bin} ran in the temp workspace`);
    check(!!start && fs.realpathSync(start.env.HOME) === fs.realpathSync(home), `${c.bin} saw the isolated HOME`);
    for (const k of c.leakKeys) check(!!start && start.env[k] === undefined, `${k} stripped from ${c.bin} env`);
    check(log.some((e) => e.bin === c.bin && typeof e.prompt === "string" && e.prompt.includes(prompt)), `${c.bin} received the user prompt`);
    check(r.out.includes(c.reply), `final output contains ${c.reply}`);
    check(!r.out.includes("SMOKE-LEAK"), "no sentinel secret printed");
  }
  const ranCodex = ["initialize", "session/new", "session/prompt"];
  // (re-read from last run only holds codex; ok since codex ran last)
  const methods = readLog(logFile).filter((e) => e.method).map((e) => e.method);
  console.log("\n[ACP handshake]");
  for (const m of ranCodex) check(methods.includes(m), `codex-acp handled ${m}`);

  if (KEEP) console.log(`\nkept ${root}`); else fs.rmSync(root, { recursive: true, force: true });
  console.log(failures.length ? `\nFAILED (${failures.length}):\n - ${failures.join("\n - ")}` : "\nPASS");
  process.exit(failures.length ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
