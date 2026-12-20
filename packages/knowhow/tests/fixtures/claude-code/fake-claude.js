#!/usr/bin/env node
// Fake `claude -p` for tests: records argv/env, replays probe.jsonl for every
// stdin user line (one "turn" per line), stays alive until stdin closes.
const fs = require("fs");
const path = require("path");

const record = process.env.FAKE_CLAUDE_RECORD;
if (record) {
  fs.writeFileSync(
    record,
    JSON.stringify({
      argv: process.argv.slice(2),
      hasApiKey: Boolean(process.env.ANTHROPIC_API_KEY),
      envKeys: Object.keys(process.env),
    })
  );
}

const lines = fs
  .readFileSync(path.join(__dirname, "probe.jsonl"), "utf8")
  .split("\n")
  .filter(Boolean);

let turn = 0;
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    const msg = JSON.parse(line);
    if (msg.type !== "user") continue;
    turn++;
    const out = turn === 1 ? lines : lines.slice(1); // init only once
    for (const l of out) {
      const evt = JSON.parse(l);
      if (evt.type === "result") {
        evt.result = `turn ${turn}: ${evt.result}`;
        evt.total_cost_usd = 0.001 * turn; // cumulative per process
      }
      process.stdout.write(JSON.stringify(evt) + "\n");
    }
  }
});
process.stdin.on("end", () => process.exit(0));
