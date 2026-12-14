/**
 * Qwen Cloud (Alibaba Cloud Model Studio / DashScope) model IDs, pricing, and catalog.
 * International (Singapore) endpoint: https://dashscope-intl.aliyuncs.com
 *  - Text: OpenAI-compatible  /compatible-mode/v1
 *  - Video: native async      /api/v1/services/aigc/video-generation/video-synthesis
 * Source: https://www.alibabacloud.com/help/en/model-studio/model-pricing (International deployment)
 * Last updated: 2026-12-14
 *
 * Notes:
 * - Text prices are USD per 1M tokens (standard tier). Tiered models use the lowest tier.
 * - `cached_input` is the implicit context-cache hit price (~10% of input when not published).
 * - Video prices are USD per second of output video. `video_generation` is the price at the
 *   API default resolution (1080P); per-resolution prices are in QwenVideoResolutionPricing.
 * - Image prices are USD per output image (1K).
 */
import { completions, images, videos, ModelCatalogEntry, ModelInfo, ModelPricing, withModelInfo } from "./types";

// ─── Model IDs ────────────────────────────────────────────────────────────────

export const QwenModels = {
  // Text (latest flagships)
  Qwen4Max: "qwen4-max",
  Qwen4_35B_A3B: "qwen4-35b-a3b",
  Qwen3_8Max: "qwen3.8-max",
  Qwen3_8Max0902: "qwen3.8-max-0902",
  Qwen3_8Flash: "qwen3.8-flash",
  Qwen3_8_27B: "qwen3.8-27b",
  Glm5_4: "glm-5.4",
  Glm5_3Prime: "glm-5.3-prime",
  DeepSeekV4_1Flash: "deepseek-v4.1-flash",
  KimiK3: "kimi-k3",
  // Image
  QwenImage3Pro: "qwen-image-3.0-pro",
  QwenImage3: "qwen-image-3.0",
  Wan2_7ImagePro: "wan2.7-image-pro",
  Wan2_7Image: "wan2.7-image",
  // Video (HappyWan = Wan 3 generation)
  HappyWan: "happywan",
  HappyWanPrime: "happywan-prime",
  HappyHorse1_1_T2V: "happyhorse-1.1-t2v",
  HappyHorse1_1_I2V: "happyhorse-1.1-i2v",
  HappyHorse1_1_R2V: "happyhorse-1.1-r2v",
  Wan3Video: "wan3.0-video",
  Wan3VideoPrime: "wan3.0-video-prime",
} as const;

// ─── Text pricing (USD / 1M tokens) ──────────────────────────────────────────

/** GLM on Model Studio only accepts these reasoning_effort values (verified live). */
const GLM_REASONING_LEVELS = ["low", "high", "max"];

export const QwenTextPricing: Record<string, ModelPricing> = {
  // Qwen4 (newest generation)
  "qwen4-max": { input: 1.5, output: 4.5, cached_input: 0.15 },
  "qwen4-35b-a3b": { input: 0.06, output: 0.36, cached_input: 0.006 },

  // Qwen3.8
  "qwen3.8-max": { input: 2.0, output: 6.0, cached_input: 0.25, replacedBy: "qwen4-max" },
  "qwen3.8-max-0902": { input: 2.0, output: 6.0, cached_input: 0.25, replacedBy: "qwen4-max" },
  "qwen3.8-flash": { input: 0.15, output: 0.47, cached_input: 0.015 },
  "qwen3.8-27b": { input: 0.5, output: 3.0, cached_input: 0.05 },

  // Qwen3.7 (superseded)
  "qwen3.7-plus": { input: 0.4, output: 1.6, cached_input: 0.08, replacedBy: "qwen3.8-flash" },
  "qwen3.7-plus-2026-05-26": { input: 0.4, output: 1.6, cached_input: 0.08, replacedBy: "qwen3.8-flash" },
  "qwen3.7-flash": { input: 0.03, output: 0.13, cached_input: 0.006, replacedBy: "qwen3.8-flash" },
  "qwen3.7-flash-2026-07-15": { input: 0.03, output: 0.13, cached_input: 0.006, replacedBy: "qwen3.8-flash" },
  "qwen3.7-max": { input: 2.5, output: 7.5, cached_input: 0.5, replacedBy: "qwen4-max" },
  "qwen3.7-max-2026-06-08": { input: 2.5, output: 7.5, cached_input: 0.5, replacedBy: "qwen4-max" },
  "qwen3.7-max-2026-05-20": { input: 2.5, output: 7.5, replacedBy: "qwen4-max" },

  // Qwen3.6 (superseded)
  "qwen3.6-flash": { input: 0.25, output: 1.5, cached_input: 0.025, replacedBy: "qwen3.8-flash" },
  "qwen3.6-flash-2026-04-16": { input: 0.25, output: 1.5, replacedBy: "qwen3.8-flash" },
  "qwen3.6-plus": { input: 0.5, output: 3.0, cached_input: 0.05, replacedBy: "qwen3.8-flash" },
  "qwen3.6-plus-2026-04-02": { input: 0.5, output: 3.0, replacedBy: "qwen3.8-flash" },

  // Rolling aliases (deprecated = no longer listed by the international endpoint)
  "qwen-turbo": { input: 0.05, output: 0.2, cached_input: 0.005, deprecated: true, replacedBy: "qwen3.8-flash" },
  "qwen-turbo-latest": { input: 0.05, output: 0.2, cached_input: 0.005, deprecated: true, replacedBy: "qwen3.8-flash" },
  "qwen-plus": { input: 0.4, output: 1.2, cached_input: 0.04 },
  "qwen-plus-latest": { input: 0.4, output: 1.2, cached_input: 0.04, replacedBy: "qwen3.8-flash" },
  "qwen-max": { input: 0.861, output: 3.44, cached_input: 0.086 },
  "qwen-max-latest": { input: 0.861, output: 3.44, cached_input: 0.086, deprecated: true, replacedBy: "qwen4-max" },
  "qwen-long": { input: 0.05, output: 0.2, cached_input: 0.005, deprecated: true, replacedBy: "qwen3.8-flash" },

  // DeepSeek (hosted by Model Studio). v4.1-flash peak price (off-peak: $0.15 / $0.60).
  "deepseek-v4.1-flash": { input: 0.3, output: 1.2, cached_input: 0.03 },
  // 404s on the international endpoint as of the manual suite run
  "deepseek-v4-flash": { input: 0.2, output: 0.4, cached_input: 0.04, deprecated: true, replacedBy: "deepseek-v4.1-flash" },
  "deepseek-v4-flash-0731": { input: 0.2, output: 0.4, cached_input: 0.04, replacedBy: "deepseek-v4.1-flash" },
  "deepseek-v4-pro": { input: 2.4, output: 4.8, cached_input: 0.2 },
  "deepseek-v3.2": { input: 0.57, output: 1.71, cached_input: 0.114, deprecated: true, replacedBy: "deepseek-v4.1-flash" },

  // GLM (Zhipu AI, hosted by Model Studio)
  "glm-5.4": { input: 1.4, output: 4.4, cached_input: 0.14, reasoningLevels: GLM_REASONING_LEVELS },
  "glm-5.3-prime": { input: 2.8, output: 8.8, cached_input: 0.28, reasoningLevels: GLM_REASONING_LEVELS },
  "glm-5.3": { input: 1.4, output: 4.4, cached_input: 0.14, replacedBy: "glm-5.4", reasoningLevels: GLM_REASONING_LEVELS },
  "glm-5.2": { input: 1.4, output: 4.4, cached_input: 0.14, replacedBy: "glm-5.4", reasoningLevels: GLM_REASONING_LEVELS },
  "glm-5.2-fast-preview": { input: 2.8, output: 8.8, cached_input: 0.56, replacedBy: "glm-5.3-prime", reasoningLevels: GLM_REASONING_LEVELS },

  // Kimi (Moonshot, hosted by Model Studio)
  "kimi-k3": { input: 3.0, output: 15.0, cached_input: 0.3 },
};

// ─── Image pricing (USD / output image) ──────────────────────────────────────

export const QwenImagePricing: Record<string, ModelPricing> = {
  "qwen-image-3.0-pro": { image_generation: 0.04 },
  "qwen-image-3.0": { image_generation: 0.03 },
  "wan2.7-image-pro": { image_generation: 0.075 },
  "wan2.7-image": { image_generation: 0.03 },
};

// ─── Video pricing (USD / second of video) ───────────────────────────────────

export type QwenVideoResolution = "480P" | "720P" | "1080P";

/** Output-video price per second by output resolution. */
export const QwenVideoResolutionPricing: Record<string, Partial<Record<QwenVideoResolution, number>>> = {
  "happywan-prime": { "480P": 0.068, "720P": 0.14, "1080P": 0.28 },
  happywan: { "480P": 0.05, "720P": 0.1, "1080P": 0.2 },
  "wan3.0-video-prime": { "480P": 0.068, "720P": 0.14, "1080P": 0.28 },
  "wan3.0-video": { "480P": 0.05, "720P": 0.1, "1080P": 0.2 },
  "happyhorse-1.1-t2v": { "480P": 0.07, "720P": 0.14, "1080P": 0.18 },
  "happyhorse-1.1-i2v": { "480P": 0.07, "720P": 0.14, "1080P": 0.18 },
  "happyhorse-1.1-r2v": { "480P": 0.07, "720P": 0.14, "1080P": 0.18 },
};

/**
 * Input-video price per second (by OUTPUT resolution) for models that bill input video
 * (reference / edit / extend). Models not listed don't bill input video.
 */
export const QwenVideoInputResolutionPricing: Record<string, Partial<Record<QwenVideoResolution, number>>> = {
  "happywan-prime": { "480P": 0.0408, "720P": 0.084, "1080P": 0.168 },
  happywan: { "480P": 0.05, "720P": 0.1, "1080P": 0.2 },
  "wan3.0-video-prime": { "480P": 0.068, "720P": 0.14, "1080P": 0.28 },
  "wan3.0-video": { "480P": 0.05, "720P": 0.1, "1080P": 0.2 },
};

/** Default (1080P) per-second price, in the shared `video_generation` field. */
export const QwenVideoPricing: Record<string, ModelPricing> = Object.fromEntries(
  Object.entries(QwenVideoResolutionPricing).map(([id, tiers]) => [
    id,
    { video_generation: tiers["1080P"] },
  ])
);

/** Allowed output duration (seconds) per video model. */
export const QwenVideoDurationLimits: Record<string, { min: number; max: number }> = {
  happywan: { min: 2, max: 45 },
  "happywan-prime": { min: 2, max: 45 },
  "wan3.0-video": { min: 2, max: 30 },
  "wan3.0-video-prime": { min: 2, max: 30 },
  "happyhorse-1.1-t2v": { min: 3, max: 15 },
  "happyhorse-1.1-i2v": { min: 3, max: 15 },
  "happyhorse-1.1-r2v": { min: 3, max: 15 },
};

// ─── Modality arrays ──────────────────────────────────────────────────────────

export const QwenTextModels: string[] = Object.keys(QwenTextPricing);
/** Text models currently served (excludes deprecated ids that are only kept for cost tracking). */
export const QwenActiveTextModels: string[] = QwenTextModels.filter(
  (id) => !QwenTextPricing[id].deprecated
);
export const QwenImageModels: string[] = Object.keys(QwenImagePricing);
export const QwenVideoModels: string[] = [
  QwenModels.HappyWan,
  QwenModels.HappyWanPrime,
  QwenModels.HappyHorse1_1_T2V,
  QwenModels.HappyHorse1_1_I2V,
  QwenModels.HappyHorse1_1_R2V,
  QwenModels.Wan3Video,
  QwenModels.Wan3VideoPrime,
];

// ─── Catalog ──────────────────────────────────────────────────────────────────

/**
 * Inputs of the media models (see QwenClient.createVideoGeneration): `image_url` is the first frame,
 * except for HappyHorse r2v which takes it as a reference image. HappyWan / Wan 3 also take a reference
 * video (billed per input second, see QwenVideoInputResolutionPricing). Image editing is not wired up.
 */
export const QwenMediaModelInfo: Record<string, ModelInfo> = {
  ...Object.fromEntries(
    QwenImageModels.map((id) => [id, { mediaInputs: { textOnly: true, imageEdit: false } }])
  ),
  ...Object.fromEntries(
    [QwenModels.HappyWan, QwenModels.HappyWanPrime, QwenModels.Wan3Video, QwenModels.Wan3VideoPrime].map(
      (id) => [id, { mediaInputs: { textOnly: true, image: "first_frame", video: "reference" } }]
    )
  ),
  [QwenModels.HappyHorse1_1_T2V]: { mediaInputs: { textOnly: true } },
  [QwenModels.HappyHorse1_1_I2V]: { mediaInputs: { textOnly: false, image: "first_frame" } },
  [QwenModels.HappyHorse1_1_R2V]: { mediaInputs: { textOnly: false, image: "reference_image" } },
};

export const QWEN_MODEL_CATALOG: ModelCatalogEntry[] = [
  ...completions(QwenTextModels, "qwen", QwenTextPricing),
  ...withModelInfo(images(QwenImageModels, "qwen", QwenImagePricing), {}, QwenMediaModelInfo),
  ...withModelInfo(videos(QwenVideoModels, "qwen", QwenVideoPricing), {}, QwenMediaModelInfo),
];
