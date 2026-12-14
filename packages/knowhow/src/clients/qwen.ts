import { HttpClient } from "./http";
import {
  QwenTextPricing,
  QwenImagePricing,
  QwenVideoPricing,
  QwenActiveTextModels,
  QwenImageModels,
  QwenVideoModels,
  QwenVideoResolutionPricing,
  QwenVideoInputResolutionPricing,
  QwenVideoDurationLimits,
  QwenVideoResolution,
} from "./pricing/qwen";
import {
  CompletionOptions,
  FileDownloadOptions,
  FileDownloadResponse,
  VideoGenerationOptions,
  VideoGenerationResponse,
  VideoStatusOptions,
  VideoStatusResponse,
} from "./types";

export const QWEN_DASHSCOPE_HOST = "https://dashscope-intl.aliyuncs.com";

type QwenModelInfo = { id: string; object: string; owned_by: string };

/** Map "480p" / "720P" / "1280x720" / "1080" to a DashScope resolution tier. */
export function qwenVideoResolution(resolution?: string): QwenVideoResolution | undefined {
  if (!resolution) return undefined;
  const r = resolution.trim().toUpperCase();
  const dims = r.match(/^(\d+)\s*[X*]\s*(\d+)$/);
  const px = dims ? Math.min(Number(dims[1]), Number(dims[2])) : Number(r.replace(/P$/, ""));
  if (!Number.isFinite(px)) return undefined;
  if (px <= 540) return "480P";
  if (px <= 900) return "720P";
  return "1080P";
}

/** Clamp a requested duration to the model's allowed range; undefined = model default. */
export function qwenVideoDuration(model: string, duration?: number): number | undefined {
  if (duration === undefined || duration === null || !Number.isFinite(duration)) return undefined;
  if (duration === -1) return -1;
  const limits = QwenVideoDurationLimits[model] ?? { min: 2, max: 15 };
  return Math.min(limits.max, Math.max(limits.min, Math.round(duration)));
}

/**
 * Estimated USD cost of a Qwen video: output seconds × per-second price at the output resolution
 * (default 1080P), plus billed input-video seconds for models that charge for input video.
 * Returns undefined for unknown models.
 */
export function estimateQwenVideoCost(
  model: string,
  opts: { resolution?: string; duration?: number; inputVideoDuration?: number } = {}
): number | undefined {
  const tiers = QwenVideoResolutionPricing[model];
  if (!tiers) return undefined;
  const res = qwenVideoResolution(opts.resolution) ?? "1080P";
  const price = tiers[res] ?? tiers["1080P"];
  if (price === undefined) return undefined;
  // -1 (smart duration) / unset: estimate with 5s (the docs' typical clip length).
  const seconds = opts.duration && opts.duration > 0 ? opts.duration : 5;
  const inputPrice = QwenVideoInputResolutionPricing[model]?.[res] ?? 0;
  const inputSeconds = opts.inputVideoDuration && opts.inputVideoDuration > 0 ? opts.inputVideoDuration : 0;
  return Math.round((seconds * price + inputSeconds * inputPrice) * 1e6) / 1e6;
}

/**
 * QWEN Cloud client (Alibaba Cloud Model Studio, international DashScope endpoint).
 *  - Text: OpenAI-compatible API at https://dashscope-intl.aliyuncs.com/compatible-mode/v1
 *  - Video (HappyWan / HappyHorse / Wan 3): native async video-synthesis API
 * Set env var QWEN_CLOUD_API_KEY to enable.
 */
export class GenericQwenClient extends HttpClient {
  private apiKey?: string;

  constructor(apiKey = process.env.QWEN_CLOUD_API_KEY) {
    // HttpClient appends "/v1/chat/completions" etc.
    super(`${QWEN_DASHSCOPE_HOST}/compatible-mode`);
    if (apiKey) this.setJwt(apiKey);
    this.apiKey = apiKey;
    this.setPrices({ ...QwenTextPricing, ...QwenImagePricing, ...QwenVideoPricing });
  }

  setKey(key: string) {
    super.setKey(key);
    this.apiKey = key;
  }

  /**
   * Some hosted models (GLM) reject reasoning efforts outside their catalog
   * `reasoningLevels` with a 400. Clamp to the nearest supported level.
   */
  resolveReasoningEffort(
    model: string,
    effort: CompletionOptions["reasoning_effort"]
  ): CompletionOptions["reasoning_effort"] {
    if (!effort) return effort;
    const levels = QwenTextPricing[model]?.reasoningLevels;
    if (!levels || levels.length === 0 || levels.includes(effort)) return effort;
    const order = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    const rank = order.indexOf(effort);
    const supported = levels.filter((l) => order.indexOf(l) >= rank);
    return (supported[0] ?? levels[levels.length - 1]) as typeof effort;
  }

  private withQwenReasoning(options: CompletionOptions): CompletionOptions {
    if (!options.reasoning_effort) return options;
    return {
      ...options,
      reasoning_effort: this.resolveReasoningEffort(options.model, options.reasoning_effort),
    };
  }

  createChatCompletion(options: CompletionOptions) {
    return super.createChatCompletion(this.withQwenReasoning(options));
  }

  createChatCompletionStream(options: CompletionOptions) {
    return super.createChatCompletionStream(this.withQwenReasoning(options));
  }

  /** The catalog is the source of truth (the live list mixes in audio/realtime models). */
  async getModels(type = "all"): Promise<QwenModelInfo[]> {
    const toInfo = (ids: string[]) => ids.map((id) => ({ id, object: "model", owned_by: "qwen" }));
    switch (type) {
      case "video":
        return toInfo(QwenVideoModels);
      case "completion":
        return toInfo(QwenActiveTextModels);
      case "all":
        return toInfo([...QwenActiveTextModels, ...QwenVideoModels]);
      default:
        // Image generation uses a different native API that is not implemented yet.
        return [];
    }
  }

  private nativeHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const key = this.apiKey || process.env.QWEN_CLOUD_API_KEY;
    if (!key) throw new Error("QWEN_CLOUD_API_KEY is required for Qwen video generation");
    return { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...extra };
  }

  async createVideoGeneration(options: VideoGenerationOptions): Promise<VideoGenerationResponse> {
    const model = options.model || "happywan-prime";
    const isHappyHorse = model.startsWith("happyhorse");

    const media: { type: string; url: string }[] = [];
    if (options.image_url) {
      // HappyHorse r2v takes reference images; everything else treats the image as the first frame.
      media.push({
        type: model.endsWith("-r2v") ? "reference_image" : "first_frame",
        url: options.image_url,
      });
    }
    if (options.last_frame_url) media.push({ type: "last_frame", url: options.last_frame_url });
    if (options.video_url) media.push({ type: "reference_video", url: options.video_url });

    const parameters: Record<string, unknown> = { watermark: false };
    const resolution = qwenVideoResolution(options.resolution);
    if (resolution) parameters.resolution = resolution;
    const duration = qwenVideoDuration(model, options.duration);
    if (duration !== undefined && !(isHappyHorse && duration === -1)) parameters.duration = duration;
    if (options.aspect_ratio) parameters.ratio = options.aspect_ratio;
    if (options.generate_audio === false && !isHappyHorse) parameters.audio = false;

    const body = {
      model,
      input: { prompt: options.prompt, ...(media.length ? { media } : {}) },
      parameters,
    };

    const res = await fetch(
      `${QWEN_DASHSCOPE_HOST}/api/v1/services/aigc/video-generation/video-synthesis`,
      {
        method: "POST",
        headers: this.nativeHeaders({ "X-DashScope-Async": "enable" }),
        body: JSON.stringify(body),
        signal: options.signal,
      }
    );
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Qwen video generation failed: ${res.status} ${text}`);
    }
    const data = JSON.parse(text);
    const taskId = data?.output?.task_id;
    if (!taskId) {
      throw new Error(`No task_id returned from Qwen video generation: ${text}`);
    }

    return {
      created: Math.floor(Date.now() / 1000),
      data: [],
      jobId: taskId,
      // HappyHorse's default duration is 5s; HappyWan's smart duration is estimated at 5s too.
      usd_cost: estimateQwenVideoCost(model, {
        resolution: resolution ?? "1080P",
        duration: duration && duration > 0 ? duration : 5,
      }),
    };
  }

  private async fetchTask(taskId: string): Promise<any> {
    const res = await fetch(`${QWEN_DASHSCOPE_HOST}/api/v1/tasks/${encodeURIComponent(taskId)}`, {
      headers: this.nativeHeaders(),
    });
    const text = await res.text();
    if (!res.ok) {
      const err: Error & { status?: number } = new Error(
        `Qwen video status failed: ${res.status} ${text}`
      );
      err.status = res.status;
      throw err;
    }
    return JSON.parse(text);
  }

  async getVideoStatus(options: VideoStatusOptions): Promise<VideoStatusResponse> {
    const data = await this.fetchTask(options.jobId);
    const out = data?.output ?? {};
    const taskStatus: string = out.task_status ?? "UNKNOWN";

    switch (taskStatus) {
      case "PENDING":
        return { jobId: options.jobId, status: "queued" };
      case "RUNNING":
        return { jobId: options.jobId, status: "in_progress" };
      case "SUCCEEDED": {
        const usage = data?.usage ?? {};
        const model: string | undefined = data?.model ?? options.model;
        const outputSeconds = Number(usage.output_video_duration ?? usage.duration);
        const usd_cost =
          model && Number.isFinite(outputSeconds) && outputSeconds > 0
            ? estimateQwenVideoCost(model, {
                resolution: usage.SR !== undefined ? String(usage.SR) : undefined,
                duration: outputSeconds,
                inputVideoDuration: Number(usage.input_video_duration) || 0,
              })
            : undefined;
        return {
          jobId: options.jobId,
          status: "completed",
          progress: 100,
          data: out.video_url ? [{ url: out.video_url, fileUri: options.jobId }] : [],
          ...(usd_cost !== undefined ? { usd_cost } : {}),
        };
      }
      case "FAILED":
      case "CANCELED":
        return {
          jobId: options.jobId,
          status: "failed",
          error: out.message || `Qwen video task ${taskStatus.toLowerCase()}`,
          ...(out.code ? { code: out.code } : {}),
        };
      default:
        // UNKNOWN: the task does not exist or expired (tasks are kept for 24h).
        return {
          jobId: options.jobId,
          status: "expired",
          error: out.message || "Qwen video task not found or expired",
          code: out.code || "not_found",
        };
    }
  }

  async downloadVideo(options: FileDownloadOptions): Promise<FileDownloadResponse> {
    let url = options.uri;
    if (!url) {
      if (!options.fileId) throw new Error("downloadVideo requires fileId (the jobId)");
      const data = await this.fetchTask(options.fileId);
      url = data?.output?.video_url;
      if (!url) {
        throw new Error(
          `Qwen video not ready yet or no URL available (status: ${data?.output?.task_status})`
        );
      }
    }
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Failed to download Qwen video: ${res.status} ${res.statusText}`);
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    if (options.filePath) {
      const fs = await import("fs");
      await fs.promises.writeFile(options.filePath, buffer);
    }
    const contentType = res.headers?.get?.("content-type") || "";
    return {
      data: buffer,
      mimeType: contentType.startsWith("video/") ? contentType : url.includes(".mov") ? "video/quicktime" : "video/mp4",
    };
  }
}
