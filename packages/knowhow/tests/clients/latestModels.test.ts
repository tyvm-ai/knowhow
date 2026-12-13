import {
  isLatestModel,
  getLatestModels,
  findReplacedByProblems,
} from "../../src/clients/pricing";
import * as clients from "../../src/clients";
import { ALL_MODEL_CATALOG } from "../../src/clients/pricing/models";
import type { ModelCatalogEntry } from "../../src/clients/pricing/types";

const entry = (
  id: string,
  extra: Partial<ModelCatalogEntry> = {},
  type: ModelCatalogEntry["type"] = "completion",
  provider = "p"
): ModelCatalogEntry => ({ id, provider, type, pricing: {}, ...extra });

describe("isLatestModel / getLatestModels (synthetic catalog)", () => {
  const catalog = [
    entry("old", { replacedBy: "new" }),
    entry("new"),
    entry("dep", { deprecated: true }),
    entry("ghost", { replacedBy: "not-in-catalog" }),
    entry("dep-ghost", { deprecated: true, replacedBy: "not-in-catalog" }),
  ];

  it("treats superseded and deprecated models as not latest", () => {
    expect(isLatestModel(catalog[0], catalog)).toBe(false);
    expect(isLatestModel(catalog[2], catalog)).toBe(false);
    expect(isLatestModel(catalog[4], catalog)).toBe(false);
  });

  it("treats a replacedBy target missing from the catalog as latest", () => {
    expect(isLatestModel(catalog[3], catalog)).toBe(true);
  });

  it("returns the tips of the chains in catalog order", () => {
    expect(getLatestModels(catalog).map((e) => e.id)).toEqual(["new", "ghost"]);
  });

  it("is re-exported from clients/index", () => {
    expect(clients.isLatestModel(catalog[3], catalog)).toBe(true);
    expect(clients.isLatestModel(catalog[0], catalog)).toBe(false);
    expect(clients.findReplacedByProblems).toBe(findReplacedByProblems);
    expect(clients.getLatestModels(catalog).map((e) => e.id)).toEqual(["new", "ghost"]);
  });
});

describe("findReplacedByProblems (synthetic catalog)", () => {
  it("reports missing targets, cycles and dead-end deprecated targets", () => {
    const catalog = [
      entry("ghost", { replacedBy: "nope" }),
      entry("x", { replacedBy: "y" }),
      entry("y", { replacedBy: "x" }),
      entry("a", { replacedBy: "dead" }),
      entry("dead", { deprecated: true }),
      entry("ok-old", { replacedBy: "ok-new" }),
      entry("ok-new"),
    ];
    const problems = findReplacedByProblems(catalog);
    const kinds = (id: string) => problems.filter((p) => p.id === id).map((p) => p.kind);
    expect(kinds("ghost")).toEqual(["missing-target"]);
    expect(kinds("x")).toEqual(["cycle"]);
    expect(kinds("y")).toEqual(["cycle"]);
    expect(kinds("a")).toEqual(["deprecated-target-unfollowed"]);
    expect(kinds("ok-old")).toEqual([]);
  });
});

describe("real catalog", () => {
  it("every replacedBy target exists in the catalog", () => {
    const ids = new Set(ALL_MODEL_CATALOG.map((e) => e.id));
    const missing = ALL_MODEL_CATALOG.filter(
      (e) => e.replacedBy && !ids.has(e.replacedBy)
    ).map((e) => `${e.id} -> ${e.replacedBy}`);
    expect(missing).toEqual([]);
  });

  it("has no replacedBy cycles", () => {
    expect(findReplacedByProblems(ALL_MODEL_CATALOG).filter((p) => p.kind === "cycle")).toEqual([]);
  });

  it("has no replacedBy pointing at a deprecated dead end", () => {
    expect(findReplacedByProblems(ALL_MODEL_CATALOG)).toEqual([]);
  });

  it("never lists a model with a (present) replacedBy as latest", () => {
    const ids = new Set(ALL_MODEL_CATALOG.map((e) => e.id));
    for (const e of getLatestModels(ALL_MODEL_CATALOG)) {
      expect(e.deprecated).toBeFalsy();
      expect(e.replacedBy && ids.has(e.replacedBy)).toBeFalsy();
    }
  });

  it("has a unique id per provider+type among latest models", () => {
    const keys = getLatestModels(ALL_MODEL_CATALOG).map((e) => `${e.provider}/${e.type}/${e.id}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("puts the chain tips in the latest list and their predecessors out", () => {
    const latest = new Set(getLatestModels(ALL_MODEL_CATALOG).map((e) => e.id));
    for (const id of [
      "gpt-6.2-sol",
      "gpt-6.3-astra",
      "gpt-6.1-terra",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "gemini-4-hydrogen",
      "gemini-embedding-2",
      "grok-4.7",
    ]) {
      expect(latest.has(id)).toBe(true);
    }
    for (const id of [
      "gpt-5.4",
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-6.2-astra",
      "gpt-4o",
      "claude-opus-4-6",
      "claude-sonnet-4-5-20250929",
      "gemini-3.8-flash",
      "grok-4.3",
    ]) {
      expect(latest.has(id)).toBe(false);
    }
  });
});
