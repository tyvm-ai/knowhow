import { HttpClient } from "./http";
import { MetaTextPricing } from "./pricing/meta";
import { CompletionOptions, ModelModality } from "./types";

/**
 * Meta Model API client — OpenAI-compatible API
 * https://api.meta.ai
 * Drop-in compatible with the OpenAI SDK (Responses + Chat Completions) and
 * the Anthropic SDK (Messages API). Serves Meta's Muse Wonder / Spark / Ember
 * models, all with a 1,048,576 token context window.
 * Set env var META_API_KEY to enable.
 */
export class GenericMetaClient extends HttpClient {
  constructor(apiKey = process.env.META_API_KEY) {
    super("https://api.meta.ai");
    if (apiKey) this.setJwt(apiKey);
    this.setPrices(MetaTextPricing);
  }

  /**
   * Muse models reject unsupported reasoning efforts with a 400 (e.g. "none"
   * on every model, "max" on muse-spark-1.3-contributor). Clamp the requested
   * effort to the model's catalog `reasoningLevels`:
   *  - supported → sent as-is
   *  - "none" / below range → lowest supported level ("minimal")
   *  - above range → highest supported level
   */
  resolveReasoningEffort(
    model: string,
    effort: CompletionOptions["reasoning_effort"]
  ): CompletionOptions["reasoning_effort"] {
    if (!effort) return effort;
    const levels = MetaTextPricing[model]?.reasoningLevels;
    if (!levels || levels.length === 0 || levels.includes(effort)) {
      return effort;
    }
    const order = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    const rank = order.indexOf(effort);
    const highest = levels[levels.length - 1];
    if (rank > order.indexOf(highest)) return highest as typeof effort;
    return levels[0] as typeof effort;
  }

  /**
   * muse-ember-1.0 bills the WHOLE request at long-context rates once input
   * (cached tokens included) exceeds 200K; the base calculateCost ignores tiers.
   */
  calculateCost(
    model: string,
    usage: Parameters<HttpClient["calculateCost"]>[1]
  ): number | undefined {
    const p = MetaTextPricing[model];
    const threshold = p?.long_context_threshold ?? 200_000;
    if (
      !usage ||
      !p ||
      p.input_gt_200k === undefined ||
      (usage.prompt_tokens ?? 0) <= threshold
    ) {
      return super.calculateCost(model, usage);
    }
    const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
    const input = usage.prompt_tokens ?? 0;
    const output = Math.max(
      usage.completion_tokens ?? 0,
      (usage.total_tokens ?? 0) - input
    );
    return (
      (cached * (p.cached_input_gt_200k ?? p.cached_input ?? 0) +
        (input - cached) * p.input_gt_200k +
        output * (p.output_gt_200k ?? p.output ?? 0)) /
      1e6
    );
  }

  private withMetaReasoning(options: CompletionOptions): CompletionOptions {
    const out: CompletionOptions & { prompt_cache_key?: string } = {
      ...options,
    };
    if (options.reasoning_effort) {
      out.reasoning_effort = this.resolveReasoningEffort(
        options.model,
        options.reasoning_effort
      );
    }
    // HttpClient strips knowhow's internal cache_key; Meta's equivalent is
    // the OpenAI-style prompt_cache_key (max 64 chars).
    if (options.cache_key) {
      out.prompt_cache_key = options.cache_key.slice(0, 64);
    }
    return out;
  }

  createChatCompletion(options: CompletionOptions) {
    return super.createChatCompletion(this.withMetaReasoning(options));
  }

  createChatCompletionStream(options: CompletionOptions) {
    return super.createChatCompletionStream(this.withMetaReasoning(options));
  }

  /**
   * Meta Model API only provides chat completion models — no embeddings, images, audio, or video.
   */
  async getModels(type: ModelModality | "all" = "all") {
    if (type === "embedding") return [];
    if (["image", "audio", "video", "transcription"].includes(type)) return [];
    const models = await super.getModels(type as string);
    // /v1/models also lists non-chat models (muse-image, muse-voice-transcribe, sam)
    return models.filter(
      (m: { id: string }) => !/^(muse-image|muse-voice|sam-)/.test(m.id)
    );
  }
}
