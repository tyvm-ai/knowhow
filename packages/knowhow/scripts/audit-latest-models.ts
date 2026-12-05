/**
 * Prints, per provider and model type, the models that count as "latest" (the tip of each
 * replacedBy chain: not deprecated, and no replacedBy to a catalog model), plus broken chains.
 *
 *   npx ts-node scripts/audit-latest-models.ts [--all]    (--all also lists non-latest, non-deprecated models)
 */
import { ALL_MODEL_CATALOG } from "../src/clients/pricing/models";
import { getLatestModels, findReplacedByProblems } from "../src/clients/pricing/latest";

const latest = getLatestModels(ALL_MODEL_CATALOG);
const groups = new Map<string, string[]>();
for (const e of latest) {
  const key = `${e.provider} / ${e.type}`;
  (groups.get(key) ?? groups.set(key, []).get(key)!).push(e.id + (e.limitedAvailability ? " (limited)" : ""));
}
for (const [key, ids] of [...groups.entries()].sort()) {
  console.log(`\n## ${key} (${ids.length})`);
  for (const id of ids) console.log(`  ${id}`);
}

const problems = findReplacedByProblems(ALL_MODEL_CATALOG);
console.log(`\n## broken chains (${problems.length})`);
for (const p of problems) console.log(`  [${p.kind}] ${p.provider}/${p.type} ${p.id}: ${p.detail}`);
