// Compiles native/macos_ax_snap.swift to native/.build/macos_ax_snap (macOS only). Never fails the build:
// Smart Snap compiles lazily at runtime if this is skipped.
const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
if (process.platform !== "darwin") { console.log("[build:native] skipped (not macOS)"); process.exit(0); }
const dir = path.join(__dirname, "..", "native");
const out = path.join(dir, ".build");
fs.mkdirSync(out, { recursive: true });
const r = spawnSync("swiftc", ["-O", path.join(dir, "macos_ax_snap.swift"), "-o", path.join(out, "macos_ax_snap")], { stdio: "inherit" });
if (r.status !== 0) console.warn("[build:native] swiftc failed or is missing; Smart Snap will try to compile on first use");
