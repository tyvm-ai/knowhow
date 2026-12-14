import { defaultConfig } from "../../src/config";
import { applyMigrations } from "../../src/migrations";
import {
  PLAYWRIGHT_MCP_VERSION,
  findUnpinnedMcpPackages,
  pinPlaywrightMcpEntries,
  warnUnpinnedMcpPackages,
  _resetMcpPinWarnings,
} from "../../src/mcpSecurity";

describe("CLI-2 default config", () => {
  it("pins @playwright/mcp to an exact version, not @latest", () => {
    const browser = defaultConfig.mcps.find((m) => m.name === "browser")!;
    expect(JSON.stringify(browser.args)).not.toMatch(/latest/);
    expect(browser.args).toContain(`@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`);
    expect(PLAYWRIGHT_MCP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
  it("is opt-in (autoConnect false)", () => {
    const browser = defaultConfig.mcps.find((m) => m.name === "browser")!;
    expect((browser as any).autoConnect).toBe(false);
  });
  it("default config has no unpinned runner packages", () => {
    expect(findUnpinnedMcpPackages(defaultConfig.mcps)).toEqual([]);
  });
});

describe("CLI-2 migration", () => {
  it("rewrites @latest to the pinned version and leaves autoConnect alone", () => {
    const cfg = {
      plugins: { enabled: ["x"], disabled: [] },
      mcps: [
        { name: "browser", command: "npx", args: ["-y", "@playwright/mcp@latest", "--browser", "chrome"] },
        { name: "other", command: "npx", args: ["-y", "some-mcp@latest"] },
        { name: "pinned", command: "npx", args: ["-y", "@playwright/mcp@0.0.50"] },
      ],
    };
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    const { modified, config } = applyMigrations(cfg);
    expect(modified).toBe(true);
    expect(config.mcps[0].args[1]).toBe(`@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`);
    expect(config.mcps[0].autoConnect).toBeUndefined();
    expect(config.mcps[1].args).toEqual(["-y", "some-mcp@latest"]);
    expect(config.mcps[2].args).toEqual(["-y", "@playwright/mcp@0.0.50"]);
    jest.restoreAllMocks();
  });
  it("pinPlaywrightMcpEntries handles unversioned and is idempotent", () => {
    const mcps = [{ name: "b", command: "npx", args: ["-y", "@playwright/mcp"] }];
    expect(pinPlaywrightMcpEntries(mcps)).toBe(true);
    expect(mcps[0].args[1]).toBe(`@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`);
    expect(pinPlaywrightMcpEntries(mcps)).toBe(false);
  });
});

describe("CLI-2 unpinned warning", () => {
  beforeEach(() => {
    _resetMcpPinWarnings();
    delete process.env.KNOWHOW_SUPPRESS_MCP_PIN_WARNING;
  });
  afterEach(() => jest.restoreAllMocks());

  it("warns once for npx/bunx/pnpm dlx unpinned packages, naming entries only", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const mcps = [
      { name: "a", command: "npx", args: ["-y", "foo-mcp@latest"] },
      { name: "b", command: "bunx", args: ["bar-mcp"] },
      { name: "c", command: "pnpm", args: ["dlx", "@s/baz@^1.0.0"] },
      { name: "ok", command: "npx", args: ["-y", "good@1.2.3"] },
      { name: "local", command: "node", args: ["server.js"] },
    ];
    expect(warnUnpinnedMcpPackages(mcps, "cfg")).toEqual(["a", "b", "c"]);
    expect(warnUnpinnedMcpPackages(mcps, "cfg")).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/a \(foo-mcp@latest\)/);
    expect(warn.mock.calls[0][0]).toContain("knowhow mcp pin\n");
    expect(warn.mock.calls[0][0]).not.toContain("@playwright");
    warnUnpinnedMcpPackages(mcps, "~/.knowhow/knowhow.json");
    expect(warn.mock.calls[1][0]).toContain("knowhow mcp pin --global");
    expect(warn.mock.calls[0][0]).not.toMatch(/good/);
  });
  it("can be suppressed by env", () => {
    process.env.KNOWHOW_SUPPRESS_MCP_PIN_WARNING = "1";
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    warnUnpinnedMcpPackages([{ name: "a", command: "npx", args: ["foo"] }], "cfg2");
    expect(warn).not.toHaveBeenCalled();
  });
});
