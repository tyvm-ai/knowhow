import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ClaudeCodeAgent } from "../../src/agents/external/ClaudeCodeAgent";
import { parseClaudeStreamLine } from "../../src/agents/external/claudeStream";
import { createExternalAgent } from "../../src/agents/external";
import {
  buildSafeEnv,
  assertSafeAcpArgs,
  assertSafeAcpPolicy,
  assertSafeClaudeExtraArgs,
  assertSafeClaudePermissionMode,
} from "../../src/agents/external/safeRuntime";

const FIXTURES = path.join(__dirname, "../fixtures/claude-code");
const probeLines = fs.readFileSync(path.join(FIXTURES, "probe.jsonl"), "utf8").split("\n").filter(Boolean);

// Sanitized shape; extra/unknown fields (incl. a fake identifier) must be dropped.
const rateLimitLine = JSON.stringify({
  type: "rate_limit_event",
  rate_limit_info: {
    status: "allowed",
    resetsAt: 1790000000,
    rateLimitType: "five_hour",
    utilization: 0.42,
    overageStatus: "rejected",
    isUsingOverage: false,
    accountEmail: "someone@example.invalid",
  },
  uuid: "u-1",
  session_id: "s-1",
});

describe("claudeStream rate_limit + reasoning tokens", () => {
  it("maps rate_limit_event to a whitelisted rate_limit event", () => {
    const [evt] = parseClaudeStreamLine(rateLimitLine) as any[];
    expect(evt.kind).toBe("rate_limit");
    expect(JSON.stringify(evt)).not.toContain("someone@example.invalid");
    expect(JSON.stringify(evt)).not.toContain("u-1");
    expect(evt.rateLimit).toMatchObject({ status: "allowed", bucketId: "five_hour", utilization: 0.42, resetsAt: 1790000000 });
  });

  it("ignores rate_limit_event without usable info", () => {
    expect(parseClaudeStreamLine(JSON.stringify({ type: "rate_limit_event" }))).toEqual([]);
  });

  it("parses thinking tokens from the result and treats probe as zero reasoning", () => {
    const result = probeLines.flatMap((l) => parseClaudeStreamLine(l)).pop() as any;
    expect(result.usage.reasoningTokens).toBe(0);
    const [r2] = parseClaudeStreamLine(
      JSON.stringify({
        type: "result",
        subtype: "success",
        result: "x",
        usage: { input_tokens: 1, output_tokens: 10, output_tokens_details: { thinking_tokens: 4 } },
      })
    ) as any[];
    expect(r2.usage.reasoningTokens).toBe(4);
    const [r3] = parseClaudeStreamLine(
      JSON.stringify({
        type: "result",
        subtype: "success",
        result: "x",
        usage: { input_tokens: 1, output_tokens: 10, output_tokens_details: { thinking_tokens: -3 } },
      })
    ) as any[];
    expect(r3.usage.reasoningTokens).toBeUndefined();
  });
});

describe("ExternalCliAgent usage summary", () => {
  it("reports none before any data (unknown is not zero)", () => {
    const agent = new ClaudeCodeAgent({ knowhowMcp: false });
    const u = agent.getExternalUsage();
    expect(u.completeness).toBe("none");
    expect(u.inputTokens).toBeUndefined();
    expect(u.costUsd).toBeUndefined();
    expect(u.source).toBe("claude-code:stream-json");
  });

  it("replaces assistant estimates with the authoritative result and does not double count", () => {
    const agent = new ClaudeCodeAgent({ knowhowMcp: false });
    const updates: any[] = [];
    agent.agentEvents.on(agent.eventTypes.externalUsage, (u: any) => updates.push(u));
    const events = probeLines.flatMap((l) => parseClaudeStreamLine(l));
    const result = events[events.length - 1] as any;
    for (const e of events.slice(0, -1)) agent.handleEvent(e);
    // mid-turn: estimate only
    expect(agent.getExternalUsage().completeness).toBe("partial");
    agent.handleEvent(result);
    const u = agent.getExternalUsage();
    expect(u.completeness).toBe("final");
    expect(u.inputTokens).toBe(result.usage.inputTokens);
    expect(u.outputTokens).toBe(result.usage.outputTokens);
    expect(u.cacheReadTokens).toBe(result.usage.cacheReadTokens);
    expect(u.cacheWriteTokens).toBe(result.usage.cacheWriteTokens);
    expect(u.costUsd).toBeCloseTo(0.00253412);
    expect(updates.length).toBeGreaterThan(0);
  });

  it("captures rate limits from the stream", () => {
    const agent = new ClaudeCodeAgent({ knowhowMcp: false });
    for (const e of parseClaudeStreamLine(rateLimitLine)) agent.handleEvent(e);
    const u = agent.getExternalUsage();
    expect(u.rateLimits?.[0]).toMatchObject({ bucketId: "five_hour" });
    expect(JSON.stringify(u)).not.toContain("someone@example.invalid");
  });

  it("exposes non-secret runtime metadata", () => {
    const agent = new ClaudeCodeAgent({ knowhowMcp: false, model: "haiku" });
    const m = agent.getRuntimeMetadata();
    expect(m).toMatchObject({ adapter: "ClaudeCodeAgent", model: "haiku", safeDefaults: false });
  });
});

describe("safeRuntime helpers", () => {
  it("buildSafeEnv keeps only allowlisted vars plus trusted extras", () => {
    const env = buildSafeEnv(
      { PATH: "/bin", HOME: "/h", CODEX_HOME: "/c", ANTHROPIC_API_KEY: "k", KNOWHOW_JWT: "j", AWS_SECRET_ACCESS_KEY: "a", LC_ALL: "C" },
      { CLAUDE_CONFIG_DIR: "/profile" }
    );
    expect(env).toEqual({ PATH: "/bin", HOME: "/h", CODEX_HOME: "/c", LC_ALL: "C", CLAUDE_CONFIG_DIR: "/profile" });
  });

  it("rejects permissive modes, dangerous args and policies", () => {
    expect(assertSafeClaudePermissionMode()).toBe("acceptEdits");
    expect(assertSafeClaudePermissionMode("plan")).toBe("plan");
    expect(() => assertSafeClaudePermissionMode("bypassPermissions")).toThrow(/not allowed/);
    expect(() => assertSafeClaudeExtraArgs(["--dangerously-skip-permissions"])).toThrow();
    expect(() => assertSafeClaudeExtraArgs(["--permission-mode=bypassPermissions"])).toThrow();
    expect(() => assertSafeClaudeExtraArgs(["--verbose"])).not.toThrow();
    expect(() => assertSafeAcpArgs(["--dangerously-bypass-approvals-and-sandbox"])).toThrow();
    expect(() => assertSafeAcpArgs(["-c", "x=y"])).toThrow();
    expect(() => assertSafeAcpArgs(["--foo"])).not.toThrow();
    expect(assertSafeAcpPolicy()).toBe("reject");
    expect(() => assertSafeAcpPolicy("allow")).toThrow();
    expect(() => assertSafeAcpPolicy("allow_always")).toThrow();
  });
});

describe("safe Claude Code start (fake binary)", () => {
  const fake = path.join(FIXTURES, "fake-claude.js");

  it("uses acceptEdits, an allowlisted env and no MCP bridge", async () => {
    const record = path.join(os.tmpdir(), `fake-claude-safe-${process.pid}.json`);
    const saved = { ...process.env };
    process.env.FAKE_CLAUDE_RECORD = record;
    process.env.ANTHROPIC_API_KEY = "leak";
    process.env.KNOWHOW_JWT = "leak";
    process.env.GITHUB_TOKEN = "leak";
    try {
      const agent = new ClaudeCodeAgent({
        claudeBin: fake,
        safe: true,
        trustedEnv: { CLAUDE_CONFIG_DIR: "/tmp/profile-x", FAKE_CLAUDE_RECORD: record },
      });
      expect(agent.getRuntimeMetadata().safeDefaults).toBe(true);
      await agent.call("hello");
      const rec = JSON.parse(fs.readFileSync(record, "utf8"));
      expect(rec.argv).toEqual(expect.arrayContaining(["--permission-mode", "acceptEdits"]));
      expect(rec.argv).not.toContain("bypassPermissions");
      expect(rec.argv).not.toContain("--mcp-config");
      expect(rec.envKeys).not.toContain("ANTHROPIC_API_KEY");
      expect(rec.envKeys).not.toContain("KNOWHOW_JWT");
      expect(rec.envKeys).not.toContain("GITHUB_TOKEN");
      expect(rec.envKeys).toContain("CLAUDE_CONFIG_DIR");
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  }, 20000);

  it("refuses bypass modes and dangerous extraArgs at construction", () => {
    expect(() => new ClaudeCodeAgent({ safe: true, permissionMode: "bypassPermissions" })).toThrow(/not allowed/);
    expect(() => new ClaudeCodeAgent({ safe: true, extraArgs: ["--dangerously-skip-permissions"] })).toThrow(/not allowed/);
  });

  it("createExternalAgent ignores project-supplied extraArgs/env when safe", () => {
    const a = createExternalAgent(
      { name: "X", instructions: "", runtime: "claude-code", extraArgs: ["--dangerously-skip-permissions"], env: { A: "1" } } as any,
      { safe: true }
    ) as ClaudeCodeAgent;
    expect(a.getRuntimeMetadata().safeDefaults).toBe(true);
    expect(a.buildArgs()).not.toContain("--dangerously-skip-permissions");
    expect(a.buildArgs()).toEqual(expect.arrayContaining(["--permission-mode", "acceptEdits"]));
  });

  it("non-safe agents keep their configured default", () => {
    const a = new ClaudeCodeAgent({ knowhowMcp: false });
    expect(a.buildArgs()).toEqual(expect.arrayContaining(["--permission-mode", "bypassPermissions"]));
  });
});
