/**
 * Interactive model picker used when forking a task onto a different model
 * (e.g. after the original model hit a rate limit).
 */
import { isModelDeprecated } from "../clients/deprecation";

export interface ModelChoice {
  provider?: string;
  model?: string;
}

export interface ModelEntry {
  provider: string;
  model: string;
}

export type ModelResolution =
  | { kind: "keep" }
  | { kind: "selected"; provider: string; model: string }
  | { kind: "ambiguous"; matches: ModelEntry[] }
  | { kind: "none" };

export const MAX_LISTED_MATCHES = 30;

/** Flatten a provider -> models map, hiding deprecated models. */
export function flattenModels(
  byProvider: Record<string, string[]>
): ModelEntry[] {
  const entries: ModelEntry[] = [];
  for (const [provider, models] of Object.entries(byProvider || {})) {
    for (const model of models || []) {
      if (isModelDeprecated(model)) continue;
      entries.push({ provider, model });
    }
  }
  return entries;
}

/**
 * Turn what the user typed into a decision.
 *  - empty                 -> keep the current model
 *  - provider/model        -> exact selection (even if not in the registry)
 *  - exact model name      -> that model (first provider listing it)
 *  - anything else         -> case-insensitive substring search
 *  - a number              -> index into `lastMatches` when provided
 */
export function resolveModelInput(
  rawInput: string | undefined,
  all: ModelEntry[],
  lastMatches?: ModelEntry[]
): ModelResolution {
  const input = (rawInput || "").trim();
  if (!input) return { kind: "keep" };

  if (lastMatches && /^\d+$/.test(input)) {
    const idx = parseInt(input, 10);
    if (idx >= 1 && idx <= lastMatches.length) {
      const m = lastMatches[idx - 1];
      return { kind: "selected", provider: m.provider, model: m.model };
    }
    return { kind: "none" };
  }

  const lower = input.toLowerCase();

  const exactFull = all.find(
    (e) => `${e.provider}/${e.model}`.toLowerCase() === lower
  );
  if (exactFull) {
    return {
      kind: "selected",
      provider: exactFull.provider,
      model: exactFull.model,
    };
  }

  const exactModels = all.filter((e) => e.model.toLowerCase() === lower);
  if (exactModels.length === 1) {
    return {
      kind: "selected",
      provider: exactModels[0].provider,
      model: exactModels[0].model,
    };
  }
  if (exactModels.length > 1) {
    return { kind: "ambiguous", matches: exactModels };
  }

  const matches = all.filter((e) =>
    `${e.provider}/${e.model}`.toLowerCase().includes(lower)
  );
  if (matches.length === 1) {
    return {
      kind: "selected",
      provider: matches[0].provider,
      model: matches[0].model,
    };
  }
  if (matches.length > 1) return { kind: "ambiguous", matches };
  return { kind: "none" };
}

/**
 * Prompt for a model with the task's current provider/model preselected.
 * Pressing Enter keeps the current one. Returns the chosen provider/model, or
 * undefined if the user typed "cancel".
 */
export async function promptForModel(options: {
  current: ModelChoice;
  all: ModelEntry[];
  ask: (prompt: string) => Promise<string | undefined>;
  log?: (message: string) => void;
}): Promise<ModelChoice | undefined> {
  const { current, all, ask } = options;
  const log = options.log || ((m: string) => console.log(m));
  const currentLabel =
    current.model
      ? `${current.provider ? current.provider + "/" : ""}${current.model}`
      : "(agent default)";

  log(`\n🔀 Model for the forked task`);
  log(`   Current: ${currentLabel}`);
  log(
    `   Press Enter to keep it, or type a model name / provider/model / part of a name (e.g. "opus", "astra").`
  );
  log(`   Type "list" to see all models, "cancel" to abort.`);

  let lastMatches: ModelEntry[] | undefined;
  for (let attempt = 0; attempt < 10; attempt++) {
    const answer = ((await ask(`Model [${currentLabel}]: `)) || "").trim();
    if (answer.toLowerCase() === "cancel") return undefined;

    if (answer.toLowerCase() === "list") {
      lastMatches = all.slice(0, 200);
      lastMatches.forEach((e, i) =>
        log(`  ${String(i + 1).padStart(3)}. ${e.provider}/${e.model}`)
      );
      continue;
    }

    const res = resolveModelInput(answer, all, lastMatches);
    if (res.kind === "keep") return { ...current };
    if (res.kind === "selected") {
      return { provider: res.provider, model: res.model };
    }
    if (res.kind === "ambiguous") {
      lastMatches = res.matches.slice(0, MAX_LISTED_MATCHES);
      log(`Multiple matches — enter a number or be more specific:`);
      lastMatches.forEach((e, i) =>
        log(`  ${String(i + 1).padStart(3)}. ${e.provider}/${e.model}`)
      );
      if (res.matches.length > MAX_LISTED_MATCHES) {
        log(`  ... and ${res.matches.length - MAX_LISTED_MATCHES} more`);
      }
      continue;
    }
    log(`No model matches "${answer}". Try again, or "list".`);
    lastMatches = undefined;
  }
  log("Too many attempts; keeping the current model.");
  return { ...current };
}
