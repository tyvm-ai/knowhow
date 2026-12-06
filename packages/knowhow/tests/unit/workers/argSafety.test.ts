import { assertSafeId } from "../../../src/workers/argSafety";

const bad = [
  "--sync-remote",
  "-x",
  "../../etc/passwd",
  "a/b",
  "a..b",
  "x; touch pwned",
  "$(touch pwned)",
  "`id`",
  "a b",
  "a\nb",
  "a\0b",
  "",
  " ",
  "x".repeat(300),
];

describe("assertSafeId", () => {
  it.each(bad)("rejects %j", (v) => {
    expect(() => assertSafeId("taskId", v)).toThrow(/taskId/);
  });

  it("rejects non-strings", () => {
    expect(() => assertSafeId("taskId", 5 as any)).toThrow();
    expect(() => assertSafeId("taskId", { a: 1 } as any)).toThrow();
    expect(() => assertSafeId("taskId", ["a"] as any)).toThrow();
  });

  it.each([
    "1796572741-for-lets-move-the-preview",
    "remote:6f1c2d3e-aaaa-bbbb-cccc-1234567890ab",
    "Patcher",
    "gpt-5.1",
    "claude-sonnet-4.5",
  ])("accepts %s", (v) => {
    expect(() => assertSafeId("x", v)).not.toThrow();
  });

  it("accepts undefined/null (optional args)", () => {
    expect(() => assertSafeId("x", undefined)).not.toThrow();
    expect(() => assertSafeId("x", null)).not.toThrow();
  });

  it("model names may contain a slash but never traversal or leading dash", () => {
    expect(() => assertSafeId("model", "anthropic/claude-3.5", { slash: true })).not.toThrow();
    expect(() => assertSafeId("model", "../x", { slash: true })).toThrow();
    expect(() => assertSafeId("model", "/abs", { slash: true })).toThrow();
    expect(() => assertSafeId("model", "--foo", { slash: true })).toThrow();
    expect(() => assertSafeId("model", "anthropic/claude-3.5")).toThrow();
  });
});
