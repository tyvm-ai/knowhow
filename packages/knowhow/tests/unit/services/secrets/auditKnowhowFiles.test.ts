import fs from "fs";
import os from "os";
import path from "path";
import { SecretRedactor } from "../../../../src/services/secrets/Redactor";
import {
  auditFile,
  collectAuditTargets,
  isReportOnlyFile,
} from "../../../../src/services/secrets/audit";

const SECRET = "fake-leaked-key-0123456789abcdef";

describe("secrets audit: .knowhow config/state files (CLI-6)", () => {
  let dir: string;
  let home: string;
  const w = (rel: string, content = "{}") => {
    const f = path.join(dir, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, content);
    return f;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-auditkh-"));
    home = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-auditkh-home-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("includes knowhow.json, backups, token files, tasks/docs/prompts by default", () => {
    const wanted = [
      w(".knowhow/knowhow.json"),
      w(".knowhow/knowhow.json.bak-123"),
      w(".knowhow/.jwt"),
      w(".knowhow/grafana.secret"),
      w(".knowhow/tasks/t1/notes.md"),
      w(".knowhow/docs/a.md"),
      w(".knowhow/prompts/p.mdx"),
    ];
    const targets = collectAuditTargets({ cwd: dir, home });
    expect(targets).toEqual(expect.arrayContaining(wanted));
  });

  it("never includes the vault, key files, .git, processes, node_modules or encrypted blobs", () => {
    const skipped = [
      w(".knowhow/.git/config"),
      w(".knowhow/secrets/vault.enc"),
      w(".knowhow/vault/group.json"),
      w(".knowhow/keys/k.txt"),
      w(".knowhow/id_ed25519"),
      w(".knowhow/id_ed25519.pub"),
      w(".knowhow/server.pem"),
      w(".knowhow/thing.enc"),
      w(".knowhow/processes/p1/stdout"),
      w(".knowhow/node_modules/x/index.js"),
    ];
    const targets = collectAuditTargets({ cwd: dir, home });
    for (const f of skipped) expect(targets).not.toContain(f);
    // processes only on request
    expect(collectAuditTargets({ cwd: dir, home, processes: true })).toContain(skipped[8]);
    // the vault is not added by --all either
    expect(collectAuditTargets({ cwd: dir, home, all: true })).not.toContain(skipped[1]);
  });

  it("explicit paths and config:false keep the old narrow behaviour", () => {
    const cfg = w(".knowhow/knowhow.json");
    const p = w(".knowhow/processes/p1/stdout");
    expect(collectAuditTargets({ cwd: dir, home, paths: [".knowhow/processes"] })).toEqual([p]);
    expect(collectAuditTargets({ cwd: dir, home, config: false })).not.toContain(cfg);
  });

  it("does not follow symlinks out of .knowhow", () => {
    const outside = path.join(home, "outside.txt");
    fs.writeFileSync(outside, "x");
    fs.mkdirSync(path.join(dir, ".knowhow"), { recursive: true });
    fs.symlinkSync(outside, path.join(dir, ".knowhow", "link.txt"));
    expect(collectAuditTargets({ cwd: dir, home })).not.toContain(path.resolve(outside));
  });

  it("classifies files the CLI reads at runtime as report-only", () => {
    expect(isReportOnlyFile(path.join(dir, ".knowhow/knowhow.json"))).toBe(true);
    expect(isReportOnlyFile(path.join(dir, ".knowhow/.jwt"))).toBe(true);
    expect(isReportOnlyFile(path.join(dir, ".knowhow/.jwt.backup"))).toBe(true);
    expect(isReportOnlyFile(path.join(dir, ".knowhow/grafana.secret"))).toBe(true);
    expect(isReportOnlyFile(path.join(dir, ".knowhow/tasks/t1/notes.md"))).toBe(false);
  });

  it("--fix reports but does not rewrite knowhow.json; it still redacts a task note", () => {
    const r = new SecretRedactor({ env: false, patterns: false });
    r.add("env://K", SECRET);
    const cfg = w(".knowhow/knowhow.json", `{"token":"${SECRET}"}`);
    const note = w(".knowhow/tasks/t1/notes.md", `key: ${SECRET}\n`);

    const a = auditFile(cfg, r, { fix: true, backup: false });
    expect(a.error).toMatch(/report only/);
    expect(a.fixed).toBeFalsy();
    expect(fs.readFileSync(cfg, "utf8")).toContain(SECRET);

    const b = auditFile(note, r, { fix: true, backup: false });
    expect(b.fixed).toBe(true);
    expect(fs.readFileSync(note, "utf8")).not.toContain(SECRET);
  });
});
