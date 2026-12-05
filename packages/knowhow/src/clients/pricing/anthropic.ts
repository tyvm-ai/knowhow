/**
 * Anthropic model IDs, pricing, and catalog.
 * Single source of truth for all Anthropic/Claude models.
 * Deprecation dates from: https://docs.anthropic.com/en/docs/about-claude/model-deprecations
 */
import { completions, ModelCatalogEntry, ModelInfo, ModelPricing, withModelInfo } from "./types";

// ─── Model IDs ────────────────────────────────────────────────────────────────

export const AnthropicModels = {
  // Active models
  Fable5_2:  "claude-fable-5-2",
  Mythos5_2: "claude-mythos-5-2",
  Fable5_1:  "claude-fable-5-1",
  Fable5:    "claude-fable-5",
  Mythos5_1: "claude-mythos-5-1",
  // Short aliases (without date suffix) — Anthropic resolves these to the latest
  // dated version. Pricing entries for the short aliases are added to the pricing
  // table below so cost tracking works regardless of whether the user specifies
  // the full dated name or the short alias.
  Sonnet4_5Short: "claude-sonnet-4-5",
  Haiku4_5Short:  "claude-haiku-4-5",
  Opus4_5Short:   "claude-opus-4-5",
  Sonnet5:   "claude-sonnet-5",
  Mythos5:   "claude-mythos-5",
  MythosPreview: "claude-mythos-preview",
  Opus5:     "claude-opus-5",
  Opus5Fast: "claude-opus-5-fast",
  Opus5_5:   "claude-opus-5-5",
  Sonnet5_5: "claude-sonnet-5-5",
  Haiku5_5:  "claude-haiku-5-5",
  Opus4_8:   "claude-opus-4-8",
  Opus4_8Fast: "claude-opus-4-8-fast",
  Opus4_7:   "claude-opus-4-7",
  Opus4_6:   "claude-opus-4-6",
  Opus4_6Fast: "claude-opus-4-6-fast",
  Sonnet4_6: "claude-sonnet-4-6",
  Opus4_5:   "claude-opus-4-5-20251101",
  Opus4_1:   "claude-opus-4-1-20250805",
  Sonnet4_5: "claude-sonnet-4-5-20250929",
  Haiku4_5:  "claude-haiku-4-5-20251001",
  // Deprecated models (per Anthropic deprecation page)
  Opus4:     "claude-opus-4-20250514",   // deprecated 2026-04-14, retirement 2026-06-15
  Sonnet4:   "claude-sonnet-4-20250514", // deprecated 2026-04-14, retirement 2026-06-15
  Sonnet3_7: "claude-3-7-sonnet-20250219", // retired 2026-02-19
  Sonnet3_5: "claude-3-5-sonnet-20241022", // retired 2025-10-28
  Sonnet3_5_20240620: "claude-3-5-sonnet-20240620", // earlier version, retired
  Haiku3_5_Latest: "claude-3-5-haiku-latest", // alias → claude-3-5-haiku-20241022, retired
  Sonnet3:   "claude-3-sonnet-20240229", // retired
  // models.dev alias IDs (versioned as -0 suffix instead of date)
  Opus4_0:   "claude-opus-4-0",    // alias for claude-opus-4-20250514, deprecated
  Sonnet4_0: "claude-sonnet-4-0",  // alias for claude-sonnet-4-20250514, deprecated
  Haiku3_5:  "claude-3-5-haiku-20241022",  // retired 2026-02-19
  Opus3:     "claude-3-opus-20240229",   // retired 2026-01-05
  Haiku3:    "claude-3-haiku-20240307",  // retired 2026-04-20
} as const;

// ─── Active (non-deprecated) text models ──────────────────────────────────────

export const AnthropicTextModels: string[] = [
  AnthropicModels.Fable5_2,
  AnthropicModels.Fable5_1,
  AnthropicModels.Opus5_5,
  AnthropicModels.Sonnet5_5,
  AnthropicModels.Haiku5_5,
  AnthropicModels.Opus4_8,
  AnthropicModels.Fable5,
  AnthropicModels.Sonnet5,
  AnthropicModels.Opus5,
  AnthropicModels.Opus4_7,
  AnthropicModels.Opus4_6,
  AnthropicModels.Sonnet4_6,
  AnthropicModels.Opus4_5,
  AnthropicModels.Opus4_1,
  AnthropicModels.Sonnet4_5,
  AnthropicModels.Haiku4_5,
];

// Models in our catalog but not yet publicly available
export const AnthropicLimitedAvailabilityModels: string[] = [
  AnthropicModels.Opus4_8Fast, // fast mode pricing
  AnthropicModels.Opus5Fast,   // fast mode pricing (research preview)
  AnthropicModels.Mythos5_2,   // invitation-only (Life Sciences / Cyber Verification Programs)
  AnthropicModels.Mythos5_1,   // invitation-only (Project Glasswing)
  AnthropicModels.Mythos5,     // invitation-only (Project Glasswing)
  AnthropicModels.MythosPreview, // invitation-only (defensive cybersecurity)
  AnthropicModels.Opus4_6Fast, // 404 – not publicly available yet
];

// ─── All models for catalog (active + limited + deprecated/retired) ───────────
// Deprecation/replacement metadata is embedded in AnthropicTextPricing entries.
const AnthropicAllModels: string[] = [
  ...AnthropicTextModels,
  ...AnthropicLimitedAvailabilityModels,
  // Short aliases (resolve to their latest dated version) — kept in the catalog
  // so cost tracking works whether the user passes the alias or the dated id.
  AnthropicModels.Sonnet4_5Short,
  AnthropicModels.Haiku4_5Short,
  AnthropicModels.Opus4_5Short,
  // Deprecated (retirement 2026-06-15)
  AnthropicModels.Opus4,
  AnthropicModels.Sonnet4,
  // Retired — kept for historical cost tracking
  AnthropicModels.Sonnet3_7,
  AnthropicModels.Sonnet3_5,
  AnthropicModels.Sonnet3_5_20240620,
  AnthropicModels.Haiku3_5_Latest,
  AnthropicModels.Sonnet3,
  AnthropicModels.Opus4_0,
  AnthropicModels.Sonnet4_0,
  AnthropicModels.Haiku3_5,
  AnthropicModels.Opus3,
  AnthropicModels.Haiku3,
];

// ─── Pricing (USD per 1M tokens) ──────────────────────────────────────────────

export const AnthropicTextPricing: Record<string, ModelPricing> = {
  // Claude Fable 5.2 / Mythos 5.2 (launched 2026-11-09) — 20% cheaper than 5.1.
  // Optional fast mode is $16 / $80 (not modelled as a separate id).
  [AnthropicModels.Fable5_2]:  { input: 8.0, cache_write: 10.0, cache_hit: 0.2, output: 40.0 },
  [AnthropicModels.Mythos5_2]: { input: 8.0, cache_write: 10.0, cache_hit: 0.2, output: 40.0, limitedAvailability: true },
  [AnthropicModels.Fable5_1]:  { input: 10.0, cache_write: 12.5, cache_hit: 0.25, output: 50.0, replacedBy: AnthropicModels.Fable5_2 },
  [AnthropicModels.Mythos5_1]: { input: 10.0, cache_write: 12.5, cache_hit: 0.25, output: 50.0, limitedAvailability: true, replacedBy: AnthropicModels.Mythos5_2 },
  [AnthropicModels.Opus5_5]:   { input: 4.0, cache_write: 5.0, cache_hit: 0.2, output: 20.0 },
  // Cache hits on Opus 5.5 / Sonnet 5.5 are 0.05x base input
  [AnthropicModels.Sonnet5_5]: { input: 2.0, cache_write: 2.5, cache_hit: 0.1, output: 10.0 },
  // Claude Haiku 5.5 (launched 2026-10-07) — higher rates for prompts over 100K tokens
  [AnthropicModels.Haiku5_5]: {
    input: 0.1, cache_write: 0.125, cache_hit: 0.01, output: 0.5,
    input_gt_200k: 0.5, cache_write_gt_200k: 0.625, cache_hit_gt_200k: 0.05, output_gt_200k: 2.5,
    long_context_threshold: 100_000,
  },
  [AnthropicModels.Opus4_8]:   { input: 5.0,  cache_write: 6.25,   cache_hit: 0.5,  output: 25.0, replacedBy: AnthropicModels.Opus5 },
  [AnthropicModels.Opus4_8Fast]: { input: 10.0, cache_write: 12.5,  cache_hit: 1.0,  output: 50.0, limitedAvailability: true, replacedBy: AnthropicModels.Opus5Fast },
  // Claude Opus 5 (launched 2026-06-09) — recommended for complex agentic coding
  [AnthropicModels.Opus5]:     { input: 5.0,  cache_write: 6.25,   cache_hit: 0.5,  output: 25.0, replacedBy: AnthropicModels.Opus5_5 },
  [AnthropicModels.Opus5Fast]: { input: 10.0, cache_write: 12.5,   cache_hit: 1.0,  output: 50.0, limitedAvailability: true },
  // Claude 5 generation (launched 2026-06-09)
  [AnthropicModels.Fable5]:    { input: 10.0, cache_write: 12.5,   cache_hit: 1.0,  output: 50.0, replacedBy: AnthropicModels.Fable5_1 },
  [AnthropicModels.Sonnet5]: {
    input: 2.0, cache_write: 2.5, cache_hit: 0.2, output: 10.0,
    changelog: [
      {
        date: "2026-06-30",
        note: "Launch introductory pricing, originally scheduled through August 31, 2026",
        pricing: { input: 2.0, cache_write: 2.5, cache_hit: 0.2, output: 10.0 },
      },
      {
        date: "2026-08-10",
        note: "Anthropic made the introductory pricing permanent; the planned September 1 increase to $3 input / $15 output no longer applies",
        pricing: { input: 2.0, cache_write: 2.5, cache_hit: 0.2, output: 10.0 },
      },
    ],
    replacedBy: AnthropicModels.Sonnet5_5,
  },
  [AnthropicModels.Mythos5]:   { input: 10.0, cache_write: 12.5,   cache_hit: 1.0,  output: 50.0, limitedAvailability: true, replacedBy: AnthropicModels.Mythos5_1 },
  [AnthropicModels.MythosPreview]: { input: 10.0, cache_write: 12.5, cache_hit: 1.0, output: 50.0, limitedAvailability: true, replacedBy: AnthropicModels.Mythos5 },
  [AnthropicModels.Opus4_7]:   { input: 5.0,  cache_write: 6.25,   cache_hit: 0.5,  output: 25.0, replacedBy: AnthropicModels.Opus4_8 },
  [AnthropicModels.Opus4_6]:   { input: 5.0,  cache_write: 6.25,   cache_hit: 0.5,  output: 25.0, replacedBy: AnthropicModels.Opus4_7 },
  [AnthropicModels.Opus4_6Fast]: { input: 30.0, cache_write: 37.5, cache_hit: 3.0,  output: 150.0, limitedAvailability: true, replacedBy: AnthropicModels.Opus4_8Fast },
  [AnthropicModels.Sonnet4_6]: { input: 3.0,  cache_write: 3.75,   cache_hit: 0.3,  output: 15.0, replacedBy: AnthropicModels.Sonnet5 },
  [AnthropicModels.Opus4_5]:   { input: 5.0,  cache_write: 6.25,   cache_hit: 0.5,  output: 25.0, replacedBy: AnthropicModels.Opus4_6 },
  [AnthropicModels.Opus4_1]:   { input: 15.0, cache_write: 18.75,  cache_hit: 1.5,  output: 75.0, replacedBy: AnthropicModels.Opus4_5 },
  [AnthropicModels.Sonnet4_5]: { input: 3.0,  input_gt_200k: 6.0,  cache_write: 3.75, cache_hit: 0.3, output: 15.0, output_gt_200k: 22.5, replacedBy: AnthropicModels.Sonnet4_6 },
  [AnthropicModels.Haiku4_5]:  { input: 1.0,  cache_write: 1.25,   cache_hit: 0.1,  output: 5.0, replacedBy: AnthropicModels.Haiku5_5 },
  // Short aliases — same pricing as their dated counterparts
  [AnthropicModels.Sonnet4_5Short]: { input: 3.0, input_gt_200k: 6.0, cache_write: 3.75, cache_hit: 0.3, output: 15.0, output_gt_200k: 22.5, replacedBy: AnthropicModels.Sonnet4_6 },
  [AnthropicModels.Haiku4_5Short]:  { input: 1.0, cache_write: 1.25, cache_hit: 0.1, output: 5.0, replacedBy: AnthropicModels.Haiku5_5 },
  [AnthropicModels.Opus4_5Short]:   { input: 5.0, cache_write: 6.25, cache_hit: 0.5, output: 25.0, replacedBy: AnthropicModels.Opus4_6 },
  // Deprecated — pricing retained for cost tracking
  [AnthropicModels.Opus4]:     { input: 15.0, cache_write: 18.75,  cache_hit: 1.5,  output: 75.0,  deprecated: true, deprecationDate: "2026-06-15", replacedBy: AnthropicModels.Opus4_1 },
  [AnthropicModels.Sonnet4]:   { input: 3.0,  input_gt_200k: 6.0,  cache_write: 3.75, cache_hit: 0.3, output: 15.0, output_gt_200k: 22.5, deprecated: true, deprecationDate: "2026-06-15", replacedBy: AnthropicModels.Sonnet5_5 },
  // Retired — pricing retained for cost tracking of historical usage
  [AnthropicModels.Sonnet3_7]: { input: 3.0,  cache_write: 3.75,   cache_hit: 0.3,  output: 15.0,  deprecated: true, deprecationDate: "2026-02-19", replacedBy: AnthropicModels.Sonnet4 },
  [AnthropicModels.Sonnet3_5]: { input: 3.0,  cache_write: 3.75,   cache_hit: 0.3,  output: 15.0,  deprecated: true, deprecationDate: "2025-10-28", replacedBy: AnthropicModels.Sonnet3_7 },
  [AnthropicModels.Sonnet3_5_20240620]: { input: 3.0, cache_write: 3.75, cache_hit: 0.3, output: 15.0, deprecated: true, deprecationDate: "2025-10-28", replacedBy: AnthropicModels.Sonnet3_5 },
  [AnthropicModels.Haiku3_5_Latest]:   { input: 0.8, cache_write: 1.0,   cache_hit: 0.08, output: 4.0,  deprecated: true, deprecationDate: "2026-02-19", replacedBy: AnthropicModels.Haiku3_5 },
  [AnthropicModels.Sonnet3]:           { input: 3.0, cache_write: 3.75,  cache_hit: 0.3,  output: 15.0, deprecated: true, replacedBy: AnthropicModels.Sonnet3_5_20240620 },
  [AnthropicModels.Opus4_0]:           { input: 15.0, cache_write: 18.75, cache_hit: 1.5, output: 75.0, deprecated: true, deprecationDate: "2026-06-15", replacedBy: AnthropicModels.Opus4_1 },
  [AnthropicModels.Sonnet4_0]:         { input: 3.0,  cache_write: 3.75,  cache_hit: 0.3,  output: 15.0, deprecated: true, deprecationDate: "2026-06-15", replacedBy: AnthropicModels.Sonnet5_5 },
  [AnthropicModels.Haiku3_5]:  { input: 0.8,  cache_write: 1.0,    cache_hit: 0.08, output: 4.0,   deprecated: true, deprecationDate: "2026-02-19", replacedBy: AnthropicModels.Haiku4_5 },
  [AnthropicModels.Opus3]:     { input: 15.0, cache_write: 18.75,  cache_hit: 1.5,  output: 75.0,  deprecated: true, deprecationDate: "2026-01-05", replacedBy: AnthropicModels.Opus4 },
  [AnthropicModels.Haiku3]:    { input: 0.25, cache_write: 0.3125, cache_hit: 0.025, output: 1.25, deprecated: true, deprecationDate: "2026-04-20", replacedBy: AnthropicModels.Haiku3_5 },
};

// ─── Model info ───────────────────────────────────────────────────────────────

// Thinking can't be turned off: only `adaptive` is accepted, the lowest
// level is effort "low".
const AlwaysOnThinkingModels: string[] = [
  AnthropicModels.Fable5_2,
  AnthropicModels.Mythos5_2,
  AnthropicModels.Fable5_1,
  AnthropicModels.Fable5,
  AnthropicModels.Mythos5_1,
  AnthropicModels.Mythos5,
  AnthropicModels.MythosPreview,
];
// Preserved thinking: each signed thinking block is bound to everything sent
// before it (system, tools, earlier messages). Changing any of that fails the
// request unless block_binding.prefix_mismatch_behavior is "drop_block".
const PreservedThinkingModels: string[] = [
  AnthropicModels.Fable5_2,
  AnthropicModels.Mythos5_2,
  AnthropicModels.Fable5_1,
  AnthropicModels.Mythos5_1,
  AnthropicModels.Opus5_5,
  AnthropicModels.Sonnet5_5,
  AnthropicModels.Haiku5_5,
];
// Deferred tools + mid-conversation tool_addition / tool_removal blocks
// (platform.claude.com mid-conversation-system-messages).
const ToolAdditionModels: string[] = [
  AnthropicModels.Fable5_2,
  AnthropicModels.Mythos5_2,
  AnthropicModels.Fable5_1,
  AnthropicModels.Mythos5_1,
  AnthropicModels.Fable5,
  AnthropicModels.Mythos5,
  AnthropicModels.Opus5_5,
  AnthropicModels.Opus5,
  AnthropicModels.Sonnet5_5,
  AnthropicModels.Haiku5_5,
  AnthropicModels.Opus4_8,
];

/**
 * Every Claude model: cache_control.ttl "5m" (1.25× input to write) or "1h"
 * (2× input). Reads (0.1× on most models) renew the lifetime. A 1h breakpoint
 * can't read a 5m entry, so switching TTL mid-thread re-writes the whole
 * prefix — agents only move to 1h at a compaction.
 * https://platform.claude.com/docs/en/build-with-claude/prompt-caching
 */
export const AnthropicDefaultModelInfo: ModelInfo = {
  reasoning: "optional",
  promptCache: {
    mode: "explicit",
    ttls: [
      { id: "5m", ms: 5 * 60_000, writeMultiplier: 1.25 },
      { id: "1h", ms: 60 * 60_000, writeMultiplier: 2 },
    ],
    longTtl: "1h",
    readsRefreshTtl: true,
    ttlChangeRewrites: true,
  },
};

export const AnthropicModelInfo: Record<string, ModelInfo> = {};
const addInfo = (ids: string[], info: ModelInfo) => {
  for (const id of ids) AnthropicModelInfo[id] = { ...AnthropicModelInfo[id], ...info };
};
addInfo(AlwaysOnThinkingModels, { reasoning: "always" });
addInfo(PreservedThinkingModels, { preservedThinking: true });
addInfo(ToolAdditionModels, { toolAdditions: true });

// ─── Catalog ──────────────────────────────────────────────────────────────────
// Metadata (deprecated, deprecationDate, limitedAvailability) is read directly
// from the AnthropicTextPricing entries — no need for separate groups.

export const ANTHROPIC_MODEL_CATALOG: ModelCatalogEntry[] = withModelInfo(
  completions(AnthropicAllModels, "anthropic", AnthropicTextPricing),
  AnthropicDefaultModelInfo,
  AnthropicModelInfo
);
