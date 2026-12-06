import { decideAutoConnect, isPinnedMcp } from "../../src/mcpSecurity";

const INTEGRITY = "sha512-abc";

describe("MCP autoConnect default (sf4)", () => {
  const pinned = { name: "p", command: "npx", args: ["-y", "@scope/pkg@1.2.3"], integrity: INTEGRITY };

  it("pinned (exact version + integrity) connects by default", () => {
    expect(isPinnedMcp(pinned)).toBe(true);
    expect(decideAutoConnect(pinned).connect).toBe(true);
  });

  it("exact version without integrity is NOT pinned", () => {
    const e = { ...pinned, integrity: undefined };
    expect(isPinnedMcp(e)).toBe(false);
    expect(decideAutoConnect(e).connect).toBe(false);
  });

  it.each(["@scope/pkg", "@scope/pkg@latest", "@scope/pkg@^1.2.0"])("unpinned %s does not auto-connect", (spec) => {
    const d = decideAutoConnect({ name: "u", command: "npx", args: ["-y", spec] });
    expect(d.connect).toBe(false);
    expect(d.refusedExplicit).toBeFalsy();
  });

  it("explicit autoConnect:true on an unpinned package is refused (and flagged for a warning)", () => {
    const d = decideAutoConnect({ name: "u", command: "npx", args: ["-y", "@scope/pkg@latest"], autoConnect: true });
    expect(d.connect).toBe(false);
    expect(d.refusedExplicit).toBe(true);
    expect(d.reason).toMatch(/knowhow mcp install/);
  });

  it("autoConnect:false always wins, even when pinned", () => {
    expect(decideAutoConnect({ ...pinned, autoConnect: false }).connect).toBe(false);
  });

  it("non-registry entries (own command / URL) connect only when explicitly enabled", () => {
    expect(decideAutoConnect({ name: "l", command: "/usr/local/bin/my-mcp" }).connect).toBe(false);
    expect(decideAutoConnect({ name: "l", command: "/usr/local/bin/my-mcp", autoConnect: true }).connect).toBe(true);
    expect(decideAutoConnect({ name: "r", url: "https://x.example/mcp" }).connect).toBe(false);
    expect(decideAutoConnect({ name: "r", url: "https://x.example/mcp", autoConnect: true }).connect).toBe(true);
  });
});
