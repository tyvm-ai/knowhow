import { ModelPricing } from "./types";

/**
 * Meta Model API model IDs, pricing (USD per 1M tokens) and context windows.
 * Sources (checked 2026-12-12):
 *  - https://dev.meta.ai/docs/pricing-rate-limits
 *  - https://dev.meta.ai/docs/models
 *  - GET https://api.meta.ai/v1/models
 * New accounts start with $20 in free credits.
 */
export const MetaModels = {
  MuseWonder1_0: "muse-wonder-1.0",
  MuseSpark1_3: "muse-spark-1.3",
  MuseSpark1_3_Contributor: "muse-spark-1.3-contributor",
  MuseSpark1_2: "muse-spark-1.2",
  MuseSpark1_2_Contributor: "muse-spark-1.2-contributor",
  MuseSpark1_1: "muse-spark-1.1",
  MuseEmber1_1: "muse-ember-1.1",
  MuseEmber1_0: "muse-ember-1.0",
} as const;

/** All Meta reasoning/text models share a 1,048,576-token context window. */
export const MetaContextLimit = 1_048_576;

/**
 * No Muse model accepts "none" (verified against the live API 2026-12-12).
 * Wonder, Spark 1.3 and Ember accept up to "max"; older Spark versions and the
 * contributor variants stop at "xhigh".
 */
const ALL_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const UP_TO_XHIGH = ["minimal", "low", "medium", "high", "xhigh"];

export const MetaTextPricing: Record<string, ModelPricing> = {
  // Most capable (preview). Standard mode only.
  [MetaModels.MuseWonder1_0]: {
    input: 4.0, cached_input: 0.2, output: 20.0,
    reasoningLevels: ALL_LEVELS,
  },

  // Muse Spark — same price for every Standard-mode version.
  [MetaModels.MuseSpark1_3]: {
    input: 1.25, cached_input: 0.15, output: 4.25,
    reasoningLevels: ALL_LEVELS,
  },
  [MetaModels.MuseSpark1_2]: {
    input: 1.25, cached_input: 0.15, output: 4.25,
    reasoningLevels: UP_TO_XHIGH,
    replacedBy: MetaModels.MuseSpark1_3,
  },
  [MetaModels.MuseSpark1_1]: {
    input: 1.25, cached_input: 0.15, output: 4.25,
    reasoningLevels: UP_TO_XHIGH,
    replacedBy: MetaModels.MuseSpark1_3,
  },
  // Contributor mode: heavily discounted, but Meta may train on your content.
  // "max" reasoning is not available on the contributor variant.
  [MetaModels.MuseSpark1_3_Contributor]: {
    input: 0.1, cached_input: 0.002, output: 0.2,
    reasoningLevels: UP_TO_XHIGH,
  },
  [MetaModels.MuseSpark1_2_Contributor]: {
    input: 0.1, cached_input: 0.002, output: 0.2,
    reasoningLevels: UP_TO_XHIGH,
    replacedBy: MetaModels.MuseSpark1_3_Contributor,
  },

  // Muse Ember — efficient execution model, 524,288 max output tokens.
  // 1.1 is free until 2026-12-15 23:59 PT; these are the rates after that.
  [MetaModels.MuseEmber1_1]: {
    input: 0.07, cached_input: 0.002, output: 0.35,
    reasoningLevels: ALL_LEVELS,
  },
  // 1.0 bills the WHOLE request at long-context rates above 200K input tokens.
  [MetaModels.MuseEmber1_0]: {
    input: 0.1, cached_input: 0.004, output: 0.5,
    input_gt_200k: 0.3, cached_input_gt_200k: 0.012, output_gt_200k: 1.5,
    long_context_threshold: 200_000,
    reasoningLevels: ALL_LEVELS,
    replacedBy: MetaModels.MuseEmber1_1,
  },
};

// Web search grounding is billed per 1,000 search queries ($2.50/1,000),
// not per-token, so it isn't represented in the per-token pricing map above.
export const MetaWebSearchPricingPer1000Queries = 2.5;

// Non-token models on Meta Model API (not wired into the text client):
//  - muse-image-1.0: $0.01 per generated image
//  - muse-voice-transcribe-1.0: $0.18 per hour of audio
//  - sam-3.1: $2.50 / 1,000 images, $0.20 / 1,000 video frames (min 50 frames per video request)
