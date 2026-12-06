import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  ensureWorkerConsent,
  ConsentDeps,
  ConsentRecord,
  CONSENT_VERSION,
  readConsent,
  writeConsent,
  consentNotice,
} from "../../../src/workers/consent";
import { withTypedTools } from "../../../src/worker";
import { TYPED_TOOL_NAMES } from "../../../src/workers/typed";

function makeDeps(over: Partial<ConsentDeps> & { answer?: string } = {}) {
  let stored: ConsentRecord | undefined = over.read ? over.read() : undefined;
  const printed: string[] = [];
  const questions: string[] = [];
  const deps: ConsentDeps = {
    isTTY: true,
    env: {},
    read: () => stored,
    write: (r) => {
      stored = r;
    },
    ask: async (q) => {
      questions.push(q);
      return over.answer ?? "";
    },
    print: (t) => printed.push(t),
    now: () => new Date("2026-01-02T03:04:05.000Z"),
    ...over,
  };
  if (!over.read) deps.read = () => stored;
  if (!over.write) deps.write = (r) => { stored = r; };
  return { deps, printed, questions, get stored() { return stored; } };
}

describe("ensureWorkerConsent", () => {
  it("prompts on first run, requires literally 'yes', and persists", async () => {
    const t = makeDeps({ answer: "yes" });
    const r = await ensureWorkerConsent({}, t.deps);
    expect(r).toEqual({ accepted: true, source: "prompt" });
    expect(t.printed.join("\n")).toMatch(/REMOTE CONTROL WARNING/);
    expect(t.printed.join("\n")).toMatch(/--sandbox/);
    expect(t.stored).toEqual({
      version: CONSENT_VERSION,
      remoteControlAt: "2026-01-02T03:04:05.000Z",
    });
  });

  it.each(["", "y", "no", "YES PLEASE", "yes; touch pwned"])("declines %j and persists nothing", async (answer) => {
    const t = makeDeps({ answer });
    const r = await ensureWorkerConsent({}, t.deps);
    expect(r.accepted).toBe(false);
    expect(r.source).toBe("declined");
    expect(t.stored).toBeUndefined();
  });

  it("accepts 'YES' / ' yes ' (case and whitespace insensitive)", async () => {
    expect((await ensureWorkerConsent({}, makeDeps({ answer: " YES " }).deps)).accepted).toBe(true);
  });

  it("does not ask again once accepted", async () => {
    const t = makeDeps({ answer: "yes" });
    await ensureWorkerConsent({}, t.deps);
    const again = await ensureWorkerConsent({}, { ...t.deps, ask: async () => { throw new Error("must not prompt"); } });
    expect(again).toEqual({ accepted: true, source: "persisted" });
  });

  it("re-asks when --full-access is requested without prior full-access consent, and then persists both", async () => {
    const t = makeDeps({ answer: "yes" });
    await ensureWorkerConsent({}, t.deps);
    expect(t.questions).toHaveLength(1);
    const r = await ensureWorkerConsent({ fullAccess: true }, t.deps);
    expect(r.source).toBe("prompt");
    expect(t.questions).toHaveLength(2);
    expect(t.questions[1]).toMatch(/raw shell/i);
    expect(t.printed.join("\n")).toMatch(/raw SHELL/);
    expect(t.stored).toMatchObject({ remoteControlAt: "2026-01-02T03:04:05.000Z", fullAccessAt: "2026-01-02T03:04:05.000Z" });
    // full-access consent now persisted: no more prompts for either mode
    const noAsk = { ...t.deps, ask: async () => { throw new Error("must not prompt"); } };
    expect((await ensureWorkerConsent({ fullAccess: true }, noAsk)).source).toBe("persisted");
    expect((await ensureWorkerConsent({}, noAsk)).source).toBe("persisted");
  });

  it("declining the full-access prompt keeps the earlier remote-control consent intact", async () => {
    const t = makeDeps({ answer: "yes" });
    await ensureWorkerConsent({}, t.deps);
    const before = t.stored;
    const r = await ensureWorkerConsent({ fullAccess: true }, { ...t.deps, ask: async () => "no" });
    expect(r.accepted).toBe(false);
    expect(t.stored).toEqual(before);
  });

  it("asks again when the consent version changes", async () => {
    const t = makeDeps({ answer: "yes", read: () => undefined });
    // an old-version record is treated as absent by readConsent
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kh-consent-"));
    try {
      const file = path.join(tmp, "c.json");
      fs.writeFileSync(file, JSON.stringify({ version: CONSENT_VERSION - 1, remoteControlAt: "x" }));
      expect(readConsent(file)).toBeUndefined();
      expect(await ensureWorkerConsent({}, t.deps)).toMatchObject({ source: "prompt" });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed when not interactive and no flag is given", async () => {
    const t = makeDeps({ isTTY: false, answer: "yes" });
    const r = await ensureWorkerConsent({}, t.deps);
    expect(r.accepted).toBe(false);
    expect(r.source).toBe("non-interactive");
    expect(r.message).toMatch(/--accept-remote-control/);
    expect(t.questions).toHaveLength(0);
    expect(t.stored).toBeUndefined();
    expect(t.printed.join("\n")).toMatch(/REMOTE CONTROL WARNING/);
  });

  it("non-interactive with persisted consent still works, but full-access needs its own consent", async () => {
    const seeded = makeDeps({ answer: "yes" });
    await ensureWorkerConsent({}, seeded.deps);
    const nonTty = { ...seeded.deps, isTTY: false };
    expect((await ensureWorkerConsent({}, nonTty)).accepted).toBe(true);
    expect((await ensureWorkerConsent({ fullAccess: true }, nonTty)).accepted).toBe(false);
  });

  it("--accept-remote-control bypasses the prompt for this run without persisting", async () => {
    const t = makeDeps({ isTTY: false });
    expect(await ensureWorkerConsent({ acceptFlag: true }, t.deps)).toEqual({ accepted: true, source: "flag" });
    expect(await ensureWorkerConsent({ acceptFlag: true, fullAccess: true }, t.deps)).toEqual({ accepted: true, source: "flag" });
    expect(t.stored).toBeUndefined();
    expect(t.questions).toHaveLength(0);
  });

  it.each(["1", "true", "YES"])("KNOWHOW_ACCEPT_REMOTE_CONTROL=%s accepts", async (v) => {
    const t = makeDeps({ isTTY: false, env: { KNOWHOW_ACCEPT_REMOTE_CONTROL: v } });
    expect((await ensureWorkerConsent({}, t.deps)).source).toBe("env");
  });

  it.each(["0", "false", "", "no"])("KNOWHOW_ACCEPT_REMOTE_CONTROL=%j does not accept", async (v) => {
    const t = makeDeps({ isTTY: false, env: { KNOWHOW_ACCEPT_REMOTE_CONTROL: v } });
    expect((await ensureWorkerConsent({}, t.deps)).accepted).toBe(false);
  });

  it("mentions the shell only for --full-access", () => {
    expect(consentNotice(false)).not.toMatch(/raw SHELL/);
    expect(consentNotice(true)).toMatch(/raw SHELL/);
  });

  it("states plainly that agents can read/change files and run programs as your user", () => {
    for (const full of [false, true]) {
      expect(consentNotice(full)).toMatch(/agents can read and change files and run programs as your user/);
    }
  });
});

describe("consent file", () => {
  it("is written with private permissions and read back", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kh-consent-"));
    try {
      const file = path.join(tmp, "nested", "worker-consent.json");
      writeConsent({ version: CONSENT_VERSION, remoteControlAt: "t" }, file);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(readConsent(file)).toEqual({ version: CONSENT_VERSION, remoteControlAt: "t" });
      fs.writeFileSync(file, "{not json");
      expect(readConsent(file)).toBeUndefined();
      expect(readConsent(path.join(tmp, "missing.json"))).toBeUndefined();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("withTypedTools", () => {
  it("adds missing kh_* tools to an old allowedTools list", () => {
    const out = withTypedTools(["listAllowedPorts"], [...TYPED_TOOL_NAMES, "listAllowedPorts"]);
    for (const n of TYPED_TOOL_NAMES) expect(out).toContain(n);
    expect(out).toContain("listAllowedPorts");
  });

  it("never adds raw shell tools, keeps an empty list empty and does not duplicate", () => {
    expect(withTypedTools([], TYPED_TOOL_NAMES)).toEqual([]);
    const out = withTypedTools(["kh_fs_read"], [...TYPED_TOOL_NAMES, "execCommand"]);
    expect(out).not.toContain("execCommand");
    expect(out.filter((n) => n === "kh_fs_read")).toHaveLength(1);
  });

  it("only adds tools that are registered", () => {
    expect(withTypedTools(["a"], ["a"])).toEqual(["a"]);
  });
});
