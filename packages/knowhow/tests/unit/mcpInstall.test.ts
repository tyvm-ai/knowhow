import {
  applyUpdates,
  defaultMcpName,
  NpmRegistry,
  parseInstallSpec,
  parseNpmView,
  pinEntryIfUnpinned,
  planInstall,
  planUpdates,
} from "../../src/services/mcpInstall";
import { McpConfig } from "../../src/types";
import { replaceRunnerPackageSpec } from "../../src/mcpSecurity";

const INTEGRITY_1 = "sha512-AAAA";
const INTEGRITY_2 = "sha512-BBBB";

/** Fake registry: latest is 2.0.0; a few known versions. */
function fakeRegistry(over: Record<string, { version: string; integrity?: string }> = {}): NpmRegistry & { calls: string[] } {
  const calls: string[] = [];
  const known: Record<string, { version: string; integrity?: string }> = {
    "@scope/mcp@latest": { version: "2.0.0", integrity: INTEGRITY_2 },
    "@scope/mcp@1.0.0": { version: "1.0.0", integrity: INTEGRITY_1 },
    "@scope/mcp@2.0.0": { version: "2.0.0", integrity: INTEGRITY_2 },
    "@scope/mcp@^1": { version: "1.4.2", integrity: "sha512-CCCC" },
    "other@latest": { version: "0.5.0", integrity: "sha512-OTHER" },
    ...over,
  };
  return {
    calls,
    resolve(name, requested) {
      const key = `${name}@${requested ?? "latest"}`;
      calls.push(key);
      const hit = known[key];
      if (!hit) throw new Error(`No match found for version ${requested} of ${name}`);
      return { name, ...hit };
    },
  };
}

describe("parseInstallSpec", () => {
  it("splits names, scoped names and versions", () => {
    expect(parseInstallSpec("pkg")).toEqual({ name: "pkg", requested: undefined });
    expect(parseInstallSpec("@scope/mcp@1.2.3")).toEqual({ name: "@scope/mcp", requested: "1.2.3" });
    expect(parseInstallSpec("@scope/mcp@latest")).toEqual({ name: "@scope/mcp", requested: "latest" });
  });
  it.each(["pkg; rm -rf ~", "-g", "--foo", "git+https://x/y.git", "https://x/y.tgz", "file:../x", "npm:other@1", "../x", ""])(
    "rejects %j",
    (bad) => {
      expect(() => parseInstallSpec(bad)).toThrow(/Invalid package spec/);
    }
  );
  it("derives server names", () => {
    expect(defaultMcpName("@playwright/mcp")).toBe("playwright-mcp");
    expect(defaultMcpName("plain")).toBe("plain");
  });
});

describe("parseNpmView", () => {
  it("reads version + integrity from the object form", () => {
    expect(parseNpmView("p", JSON.stringify({ version: "1.2.3", "dist.integrity": "sha512-X" }))).toEqual({
      name: "p",
      version: "1.2.3",
      integrity: "sha512-X",
    });
  });
  it("takes the newest entry of an array (range match)", () => {
    const out = JSON.stringify([
      { version: "1.0.0", "dist.integrity": "a" },
      { version: "1.4.2", "dist.integrity": "b" },
    ]);
    expect(parseNpmView("p", out).version).toBe("1.4.2");
  });
  it("accepts a bare version string without integrity", () => {
    expect(parseNpmView("p", '"3.0.0"')).toEqual({ name: "p", version: "3.0.0", integrity: undefined });
  });
  it.each(['{"version":"latest"}', '{"version":"^1.0.0"}', "{}", "not json", '""'])(
    "refuses non-exact / invalid output %s",
    (out) => {
      expect(() => parseNpmView("p", out)).toThrow();
    }
  );
});

describe("planInstall (mcp install)", () => {
  it("@latest resolves to the exact version and never lands in config", () => {
    const reg = fakeRegistry();
    const plan = planInstall([], "@scope/mcp@latest", {}, reg);
    expect(plan.action).toBe("add");
    expect(plan.entry).toEqual({
      name: "scope-mcp",
      command: "npx",
      args: ["-y", "@scope/mcp@2.0.0"],
      integrity: INTEGRITY_2,
    });
    expect(JSON.stringify(plan.entry)).not.toContain("latest");
  });

  it("no version resolves to the newest exact version", () => {
    const plan = planInstall([], "@scope/mcp", {}, fakeRegistry());
    expect(plan.entry.args).toEqual(["-y", "@scope/mcp@2.0.0"]);
  });

  it("an explicit exact version is verified against the registry and pinned", () => {
    const reg = fakeRegistry();
    const plan = planInstall([], "@scope/mcp@1.0.0", {}, reg);
    expect(plan.entry.args).toEqual(["-y", "@scope/mcp@1.0.0"]);
    expect(plan.entry.integrity).toBe(INTEGRITY_1);
    expect(reg.calls).toEqual(["@scope/mcp@1.0.0"]);
  });

  it("a range is resolved to an exact version", () => {
    const plan = planInstall([], "@scope/mcp@^1", {}, fakeRegistry());
    expect(plan.entry.args).toEqual(["-y", "@scope/mcp@1.4.2"]);
  });

  it("fails (and writes nothing) when the version does not exist", () => {
    expect(() => planInstall([], "@scope/mcp@9.9.9", {}, fakeRegistry())).toThrow(/No match found/);
  });

  it("passes extra args, env and autoConnect:false", () => {
    const plan = planInstall(
      [],
      "@scope/mcp@1.0.0",
      { name: "mine", extraArgs: ["--headless"], env: { A: "vault://g/A" }, autoConnect: false },
      fakeRegistry()
    );
    expect(plan.entry).toMatchObject({
      name: "mine",
      args: ["-y", "@scope/mcp@1.0.0", "--headless"],
      env: { A: "vault://g/A" },
      autoConnect: false,
    });
  });

  it("existing pinned entry + no version: stays on its pin (unchanged)", () => {
    const mcps: McpConfig[] = [
      { name: "scope-mcp", command: "npx", args: ["-y", "@scope/mcp@1.0.0"], integrity: INTEGRITY_1 },
    ];
    const reg = fakeRegistry();
    const plan = planInstall(mcps, "@scope/mcp", {}, reg);
    expect(plan.action).toBe("unchanged");
    expect(reg.calls).toEqual(["@scope/mcp@1.0.0"]);
  });

  it("--update bumps an existing pin to the newest version and keeps other args", () => {
    const mcps: McpConfig[] = [
      { name: "scope-mcp", command: "npx", args: ["-y", "@scope/mcp@1.0.0", "--headless"], integrity: INTEGRITY_1, autoConnect: false },
    ];
    const plan = planInstall(mcps, "@scope/mcp", { update: true }, fakeRegistry());
    expect(plan.action).toBe("update");
    expect(plan.from).toBe("1.0.0");
    expect(plan.entry.args).toEqual(["-y", "@scope/mcp@2.0.0", "--headless"]);
    expect(plan.entry.integrity).toBe(INTEGRITY_2);
    expect(plan.entry.autoConnect).toBe(false);
    // input is not mutated by planning
    expect(mcps[0].args).toEqual(["-y", "@scope/mcp@1.0.0", "--headless"]);
  });

  it("existing UNPINNED entry gets pinned even without --update", () => {
    const mcps: McpConfig[] = [{ name: "scope-mcp", command: "npx", args: ["-y", "@scope/mcp@latest"] }];
    const plan = planInstall(mcps, "@scope/mcp", {}, fakeRegistry());
    expect(plan.action).toBe("update");
    expect(plan.from).toBe("unpinned");
    expect(plan.entry.args).toEqual(["-y", "@scope/mcp@2.0.0"]);
  });

  it("flags a same-version registry content change (integrity mismatch) and does not repin", () => {
    const mcps: McpConfig[] = [
      { name: "scope-mcp", command: "npx", args: ["-y", "@scope/mcp@2.0.0"], integrity: "sha512-OLD" },
    ];
    const plan = planInstall(mcps, "@scope/mcp@2.0.0", {}, fakeRegistry());
    expect(plan.integrityChanged).toBe(true);
  });

  it("refuses to hijack an entry of the same name that runs a different package", () => {
    const mcps: McpConfig[] = [{ name: "scope-mcp", command: "npx", args: ["-y", "other@1.0.0"] }];
    expect(() => planInstall(mcps, "@scope/mcp@1.0.0", {}, fakeRegistry())).toThrow(/already exists and runs other@1.0.0/);
  });

  it("refuses to overwrite a non-npx entry of the same name", () => {
    const mcps: McpConfig[] = [{ name: "scope-mcp", url: "https://example.com/mcp" }];
    expect(() => planInstall(mcps, "@scope/mcp@1.0.0", {}, fakeRegistry())).toThrow(/does not launch/);
  });
});

describe("planUpdates / applyUpdates (mcp update)", () => {
  const base = (): McpConfig[] => [
    { name: "old", command: "npx", args: ["-y", "@scope/mcp@1.0.0"], integrity: INTEGRITY_1 },
    { name: "unpinned", command: "npx", args: ["-y", "other@latest"] },
    { name: "current", command: "npx", args: ["-y", "@scope/mcp@2.0.0"], integrity: INTEGRITY_2 },
    { name: "remote", url: "https://example.com/mcp" },
    { name: "local-bin", command: "/usr/local/bin/server", args: [] },
  ];

  it("pins floating specs within their ranges without querying existing pins", () => {
    const mcps = base();
    mcps.push({ name: "range", command: "bunx", args: ["@scope/mcp@^1"] });
    const registry = fakeRegistry();
    const plan = planUpdates(mcps, { pinOnly: true }, registry);
    expect(registry.calls).toEqual(["other@latest", "@scope/mcp@^1"]);
    expect(applyUpdates(mcps, plan)).toEqual(["unpinned", "range"]);
    expect(mcps[5].args).toEqual(["@scope/mcp@1.4.2"]);
  });

  it("classifies update / pin / current and ignores non-npx entries", () => {
    const items = planUpdates(base(), {}, fakeRegistry());
    expect(items.map((i) => [i.name, i.status])).toEqual([
      ["old", "update"],
      ["unpinned", "pin"],
      ["current", "current"],
    ]);
  });

  it("applyUpdates writes exact versions only, never @latest", () => {
    const mcps = base();
    const changed = applyUpdates(mcps, planUpdates(mcps, {}, fakeRegistry()));
    expect(changed).toEqual(["old", "unpinned"]);
    expect(mcps[0].args).toEqual(["-y", "@scope/mcp@2.0.0"]);
    expect(mcps[0].integrity).toBe(INTEGRITY_2);
    expect(mcps[1].args).toEqual(["-y", "other@0.5.0"]);
    expect(mcps[1].integrity).toBe("sha512-OTHER");
    expect(JSON.stringify(mcps)).not.toContain("latest");
  });

  it("named update only touches that server; --to pins a specific version", () => {
    const mcps = base();
    const items = planUpdates(mcps, { name: "old", to: "1.0.0" }, fakeRegistry());
    expect(items).toHaveLength(1);
    expect(items[0].status).toBe("current");
  });

  it("errors for an unknown name and for a non-npx server", () => {
    expect(() => planUpdates(base(), { name: "nope" }, fakeRegistry())).toThrow(/not found/);
    expect(() => planUpdates(base(), { name: "remote" }, fakeRegistry())).toThrow(/no version to update/);
  });

  it("reports registry errors per server without aborting the others and never applies them", () => {
    const reg = fakeRegistry();
    const mcps: McpConfig[] = [
      { name: "gone", command: "npx", args: ["-y", "missing-pkg@1.0.0"] },
      { name: "old", command: "npx", args: ["-y", "@scope/mcp@1.0.0"] },
    ];
    const items = planUpdates(mcps, {}, reg);
    expect(items[0].status).toBe("error");
    expect(items[1].status).toBe("update");
    expect(applyUpdates(mcps, items)).toEqual(["old"]);
    expect(mcps[0].args).toEqual(["-y", "missing-pkg@1.0.0"]);
  });

  it("does not auto-apply when integrity changed for the same version", () => {
    const mcps: McpConfig[] = [{ name: "c", command: "npx", args: ["-y", "@scope/mcp@2.0.0"], integrity: "sha512-OLD" }];
    const items = planUpdates(mcps, {}, fakeRegistry());
    expect(items[0].status).toBe("integrity-changed");
    expect(applyUpdates(mcps, items)).toEqual([]);
    expect(mcps[0].integrity).toBe("sha512-OLD");
  });
});

describe("pinEntryIfUnpinned (mcp add)", () => {
  it.each([
    [["-y", "@scope/mcp@latest"], ["-y", "@scope/mcp@2.0.0"]],
    [["-y", "@scope/mcp"], ["-y", "@scope/mcp@2.0.0"]],
    [["-y", "@scope/mcp@^1", "--flag"], ["-y", "@scope/mcp@1.4.2", "--flag"]],
    [["--package=@scope/mcp@latest", "server"], ["--package=@scope/mcp@2.0.0", "server"]],
  ])("pins %j", (args, expected) => {
    const entry: McpConfig = { name: "x", command: "npx", args: [...args] };
    const pinned = pinEntryIfUnpinned(entry, fakeRegistry());
    expect(pinned?.version).toBeDefined();
    expect(entry.args).toEqual(expected);
    expect(entry.integrity).toBeDefined();
  });

  it("leaves already pinned entries and non-runner commands alone (no registry call)", () => {
    const reg = fakeRegistry();
    const a: McpConfig = { name: "a", command: "npx", args: ["-y", "@scope/mcp@1.0.0"] };
    const b: McpConfig = { name: "b", command: "/bin/server", args: ["--x"] };
    expect(pinEntryIfUnpinned(a, reg)).toBeUndefined();
    expect(pinEntryIfUnpinned(b, reg)).toBeUndefined();
    expect(reg.calls).toEqual([]);
    expect(a.args).toEqual(["-y", "@scope/mcp@1.0.0"]);
  });

  it("fails closed when the registry cannot resolve (nothing pinned, throws)", () => {
    const entry: McpConfig = { name: "x", command: "npx", args: ["-y", "unknown-pkg@latest"] };
    expect(() => pinEntryIfUnpinned(entry, fakeRegistry())).toThrow();
    expect(entry.args).toEqual(["-y", "unknown-pkg@latest"]);
  });
});

describe("replaceRunnerPackageSpec", () => {
  it("handles -p form", () => {
    const e = { command: "npx", args: ["-p", "@scope/mcp@1.0.0", "bin"] };
    expect(replaceRunnerPackageSpec(e, "@scope/mcp@2.0.0")).toBe(true);
    expect(e.args).toEqual(["-p", "@scope/mcp@2.0.0", "bin"]);
  });
  it("returns false when there is no runner package", () => {
    expect(replaceRunnerPackageSpec({ command: "node", args: ["x.js"] }, "a@1.0.0")).toBe(false);
  });
});
