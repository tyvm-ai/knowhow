// Test "automation": the host starts this as an approved worker (--node node --runner this file).
// It performs the worker `hello` itself, then becomes a transparent NDJSON relay between the
// host and the test driver, which connects to $KH_RELAY (a unix socket) and so speaks the plain
// worker protocol (registerHotkey / gui* / dialog / tooltip ...) without needing a worker token.
"use strict";
const net = require("net");
const fs = require("fs");

const relayPath = process.env.KH_RELAY;
const host = net.createConnection(process.env.KNOWHOW_HOST_ENDPOINT);
let driver = null;
const pending = [];
let helloDone = false;
let buf = "";

function toDriver(line) {
  if (driver) driver.write(line + "\n");
  else pending.push(line);
}

host.on("connect", () => {
  host.write(
    JSON.stringify({
      type: "hello",
      role: "worker",
      workerId: process.env.KNOWHOW_HOST_WORKER_ID,
      name: process.env.KNOWHOW_HOST_NAME,
      token: process.env.KNOWHOW_CU_WORKER_TOKEN,
      reqId: "relay-hello",
    }) + "\n"
  );
});
host.on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line) continue;
    if (!helloDone) {
      const m = JSON.parse(line);
      if (m.reqId === "relay-hello") {
        helloDone = true;
        if (!m.ok) { console.error("relay hello failed", line); process.exit(3); }
        const srv = net.createServer((c) => {
          driver = c;
          let b = "";
          c.on("data", (x) => host.write(x));
          c.on("close", () => { driver = null; });
          for (const l of pending.splice(0)) c.write(l + "\n");
        });
        try { fs.unlinkSync(relayPath); } catch (_) {}
        srv.listen(relayPath, () => console.log("relay ready " + relayPath));
        continue;
      }
    }
    toDriver(line);
    try {
      if (JSON.parse(line).type === "stop") setTimeout(() => process.exit(0), 50);
    } catch (_) {}
  }
});
host.on("close", () => process.exit(0));
// The host sends `stop` then SIGTERM; stay alive long enough to forward the stop event.
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 150));
