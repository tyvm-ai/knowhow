/**
 * "Latest model" helpers for the pricing catalog.
 *
 * A model is LATEST when it is not `deprecated` and has no `replacedBy`
 * (or its `replacedBy` target is not in the catalog, so there is nothing newer to point at).
 * That is, the tip of every replacedBy chain.
 */
import { ALL_MODEL_CATALOG } from "./models";
import type { ModelCatalogEntry } from "./types";

/** True when `entry` is the tip of its replacedBy chain (see file header). */
export function isLatestModel(
  entry: ModelCatalogEntry,
  catalog: ModelCatalogEntry[] = ALL_MODEL_CATALOG
): boolean {
  if (entry.deprecated) return false;
  if (!entry.replacedBy) return true;
  return !catalog.some((e) => e.id === entry.replacedBy);
}

/** All entries of `catalog` (default: ALL_MODEL_CATALOG) that are LATEST, in catalog order. */
export function getLatestModels(
  catalog: ModelCatalogEntry[] = ALL_MODEL_CATALOG
): ModelCatalogEntry[] {
  return catalog.filter((e) => isLatestModel(e, catalog));
}

export interface ReplacedByProblem {
  id: string;
  provider: string;
  type: string;
  kind: "missing-target" | "cycle" | "deprecated-target-unfollowed";
  detail: string;
}

/**
 * Audits replacedBy links: targets missing from the catalog, cycles, and a replacedBy
 * that points at a deprecated model which has no successor of its own (dead end).
 */
export function findReplacedByProblems(
  catalog: ModelCatalogEntry[] = ALL_MODEL_CATALOG
): ReplacedByProblem[] {
  const byId = new Map<string, ModelCatalogEntry>();
  for (const e of catalog) if (!byId.has(e.id)) byId.set(e.id, e);
  const problems: ReplacedByProblem[] = [];
  const add = (e: ModelCatalogEntry, kind: ReplacedByProblem["kind"], detail: string) =>
    problems.push({ id: e.id, provider: e.provider, type: e.type, kind, detail });

  for (const e of catalog) {
    if (!e.replacedBy) continue;
    const target = byId.get(e.replacedBy);
    if (!target) {
      add(e, "missing-target", `replacedBy '${e.replacedBy}' is not in the catalog`);
      continue;
    }
    // cycle detection
    const seen = new Set<string>([e.id]);
    let cur: ModelCatalogEntry | undefined = target;
    while (cur) {
      if (seen.has(cur.id)) {
        add(e, "cycle", `chain loops back to '${cur.id}'`);
        break;
      }
      seen.add(cur.id);
      cur = cur.replacedBy ? byId.get(cur.replacedBy) : undefined;
    }
    if (target.deprecated && !target.replacedBy) {
      add(e, "deprecated-target-unfollowed", `'${target.id}' is deprecated and has no replacedBy`);
    }
  }
  return problems;
}
