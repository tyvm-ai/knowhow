import { CallGuard } from "../../../src/workers/callGuard";

const call = (id: any, name: any, args: any = {}) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

describe("CallGuard", () => {
  let allowed: string[];
  let audit: string[];
  let guard: CallGuard;
  beforeEach(() => {
    allowed = ["kh_fs_read"];
    audit = [];
    guard = new CallGuard({
      allowedTools: () => allowed,
      audit: (l) => audit.push(l),
    });
  });

  it("allows an allowed tools/call and audits name + arg keys only", () => {
    const v = guard.inspect(call(1, "kh_fs_read", { path: "SECRET-VALUE" }));
    expect(v.ok).toBe(true);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toContain("ALLOW");
    expect(audit[0]).toContain("kh_fs_read");
    expect(audit[0]).toContain("args=[path]");
    expect(audit[0]).not.toContain("SECRET-VALUE");
  });

  it("denies tools that are not in the current allowlist (even if registered elsewhere)", () => {
    const v = guard.inspect(call(1, "execCommand", { command: "id" }));
    expect(v.ok).toBe(false);
    expect(v.code).toBe(-32601);
    expect(v.id).toBe(1);
    expect(audit[0]).toContain("DENY");
    expect(audit[0]).not.toContain("id\"");
  });

  it("evaluates the allowlist per call (config reload)", () => {
    expect(guard.inspect(call(1, "kh_git_status")).ok).toBe(false);
    allowed.push("kh_git_status");
    expect(guard.inspect(call(2, "kh_git_status")).ok).toBe(true);
    allowed = [];
    expect(guard.inspect(call(3, "kh_git_status")).ok).toBe(false);
  });

  it("rejects replayed / duplicate request ids", () => {
    expect(guard.inspect(call("a", "kh_fs_read")).ok).toBe(true);
    const v = guard.inspect(call("a", "kh_fs_read"));
    expect(v.ok).toBe(false);
    expect(v.message).toMatch(/duplicate request id/);
  });

  it("treats number 1 and string '1' as different ids", () => {
    expect(guard.inspect(call(1, "kh_fs_read")).ok).toBe(true);
    expect(guard.inspect(call("1", "kh_fs_read")).ok).toBe(true);
  });

  it("a denied call still burns its id", () => {
    guard.inspect(call(9, "nope"));
    expect(guard.inspect(call(9, "kh_fs_read")).ok).toBe(false);
  });

  it("reset() forgets ids for a new connection", () => {
    guard.inspect(call(1, "kh_fs_read"));
    guard.reset();
    expect(guard.inspect(call(1, "kh_fs_read")).ok).toBe(true);
  });

  it("rejects tools/call without an id (notification) and without a name", () => {
    expect(guard.inspect({ jsonrpc: "2.0", method: "tools/call", params: { name: "kh_fs_read" } }).ok).toBe(false);
    expect(guard.inspect(call(5, undefined)).ok).toBe(false);
    expect(guard.inspect(call(6, { toString: "x" })).ok).toBe(false);
  });

  it("rejects batches, non-objects and object ids", () => {
    expect(guard.inspect([call(1, "kh_fs_read")]).ok).toBe(false);
    expect(guard.inspect("x").ok).toBe(false);
    expect(guard.inspect(null).ok).toBe(false);
    expect(guard.inspect(call({ a: 1 }, "kh_fs_read")).ok).toBe(false);
  });

  it("passes non tools/call methods and responses through (but still dedups request ids)", () => {
    expect(guard.inspect({ jsonrpc: "2.0", id: 1, method: "tools/list" }).ok).toBe(true);
    expect(guard.inspect({ jsonrpc: "2.0", id: 1, method: "tools/list" }).ok).toBe(false);
    expect(guard.inspect({ jsonrpc: "2.0", id: 77, result: {} }).ok).toBe(true);
    expect(guard.inspect({ jsonrpc: "2.0", method: "notifications/initialized" }).ok).toBe(true);
  });

  it("bounds replay memory", () => {
    const g = new CallGuard({ allowedTools: () => ["t"], maxIds: 3 });
    for (let i = 0; i < 10; i++) expect(g.inspect(call(i, "t")).ok).toBe(true);
    // oldest were forgotten, newest still remembered
    expect(g.inspect(call(9, "t")).ok).toBe(false);
    expect(g.inspect(call(0, "t")).ok).toBe(true);
  });

  it("errorResponse is a valid JSON-RPC error", () => {
    const v = guard.inspect(call(4, "bad"));
    expect(CallGuard.errorResponse(v)).toEqual({
      jsonrpc: "2.0",
      id: 4,
      error: { code: -32601, message: expect.stringContaining("not allowed") },
    });
  });
});
