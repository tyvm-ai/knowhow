import {
  GenericQwenClient,
  estimateQwenVideoCost,
  qwenVideoResolution,
  qwenVideoDuration,
} from "../../src/clients/qwen";
import { ALL_MODEL_CATALOG } from "../../src/clients/pricing/models";
import { QWEN_MODEL_CATALOG, QwenVideoPricing } from "../../src/clients/pricing/qwen";
import { getLatestModels } from "../../src/clients/pricing/latest";

describe("Qwen catalog", () => {
  it("is part of ALL_MODEL_CATALOG", () => {
    const qwen = ALL_MODEL_CATALOG.filter((e) => e.provider === "qwen");
    expect(qwen.length).toBe(QWEN_MODEL_CATALOG.length);
  });

  it("lists HappyWan / HappyHorse as qwen video models with per-second 1080P pricing", () => {
    const hw = QWEN_MODEL_CATALOG.find((e) => e.id === "happywan-prime");
    expect(hw).toMatchObject({ type: "video", provider: "qwen" });
    expect(hw?.pricing.video_generation).toBe(0.28);
    expect(QwenVideoPricing.happywan.video_generation).toBe(0.2);
    expect(QWEN_MODEL_CATALOG.find((e) => e.id === "happyhorse-1.1-t2v")?.type).toBe("video");
  });

  it("marks the newest text models as latest and older ones as superseded", () => {
    const latest = new Set(getLatestModels(QWEN_MODEL_CATALOG).map((e) => e.id));
    for (const id of ["qwen4-max", "qwen3.8-flash", "glm-5.4", "kimi-k3", "deepseek-v4.1-flash", "happywan"]) {
      expect(latest.has(id)).toBe(true);
    }
    for (const id of ["qwen3.8-max", "qwen3.7-max", "glm-5.3"]) {
      expect(latest.has(id)).toBe(false);
    }
  });
});

describe("Qwen video helpers", () => {
  it("normalizes resolutions", () => {
    expect(qwenVideoResolution("480p")).toBe("480P");
    expect(qwenVideoResolution("720P")).toBe("720P");
    expect(qwenVideoResolution("1280x720")).toBe("720P");
    expect(qwenVideoResolution("1080")).toBe("1080P");
    expect(qwenVideoResolution(undefined)).toBeUndefined();
  });

  it("clamps durations per model", () => {
    expect(qwenVideoDuration("happywan", 60)).toBe(45);
    expect(qwenVideoDuration("happyhorse-1.1-t2v", 1)).toBe(3);
    expect(qwenVideoDuration("happywan", -1)).toBe(-1);
    expect(qwenVideoDuration("happywan", undefined)).toBeUndefined();
  });

  it("estimates cost from resolution × seconds (+ billed input video)", () => {
    expect(estimateQwenVideoCost("happywan-prime", { resolution: "480P", duration: 2 })).toBeCloseTo(0.136);
    expect(estimateQwenVideoCost("happywan", { duration: 10 })).toBeCloseTo(2.0); // 1080P default
    expect(
      estimateQwenVideoCost("happywan-prime", { resolution: "720P", duration: 5, inputVideoDuration: 10 })
    ).toBeCloseTo(5 * 0.14 + 10 * 0.084);
    expect(estimateQwenVideoCost("unknown-model", { duration: 5 })).toBeUndefined();
  });
});

describe("GenericQwenClient video", () => {
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  function respond(status: number, body: unknown) {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    fetchMock.mockResolvedValueOnce({
      ok: status >= 200 && status < 300,
      status,
      statusText: "",
      headers: { get: () => "video/mp4" },
      text: async () => text,
      json: async () => JSON.parse(text),
      arrayBuffer: async () => new TextEncoder().encode("VIDEO").buffer,
    });
  }

  const client = new GenericQwenClient("sk-test");

  it("reports video models from the catalog", async () => {
    const ids = (await client.getModels("video")).map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining(["happywan", "happywan-prime", "happyhorse-1.1-t2v"]));
    expect(await client.getModels("audio")).toEqual([]);
  });

  it("creates an async HappyWan task", async () => {
    respond(200, { output: { task_id: "task-1", task_status: "PENDING" }, request_id: "r" });
    const res = await client.createVideoGeneration({
      model: "happywan-prime",
      prompt: "a boat",
      resolution: "480p",
      duration: 2,
      aspect_ratio: "16:9",
      image_url: "https://x/frame.png",
    });
    expect(res.jobId).toBe("task-1");
    expect(res.usd_cost).toBeCloseTo(0.136);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "https://dashscope-intl.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis"
    );
    expect(init.headers["X-DashScope-Async"]).toBe("enable");
    expect(init.headers.Authorization).toBe("Bearer sk-test");
    expect(JSON.parse(init.body)).toEqual({
      model: "happywan-prime",
      input: { prompt: "a boat", media: [{ type: "first_frame", url: "https://x/frame.png" }] },
      parameters: { watermark: false, resolution: "480P", duration: 2, ratio: "16:9" },
    });
  });

  it("throws on a create error", async () => {
    respond(400, { code: "InvalidApiKey", message: "bad key" });
    await expect(client.createVideoGeneration({ model: "happywan", prompt: "x" })).rejects.toThrow(
      /Qwen video generation failed: 400/
    );
  });

  it("maps task statuses", async () => {
    respond(200, { output: { task_id: "t", task_status: "PENDING" } });
    expect((await client.getVideoStatus({ jobId: "t" })).status).toBe("queued");
    respond(200, { output: { task_id: "t", task_status: "RUNNING" } });
    expect((await client.getVideoStatus({ jobId: "t" })).status).toBe("in_progress");

    respond(200, {
      model: "happywan-prime",
      output: { task_id: "t", task_status: "SUCCEEDED", video_url: "https://oss/v.mp4" },
      usage: { duration: 2, SR: 480, output_video_duration: 2, input_video_duration: 0 },
    });
    const done = await client.getVideoStatus({ jobId: "t" });
    expect(done.status).toBe("completed");
    expect(done.data?.[0].url).toBe("https://oss/v.mp4");
    expect(done.usd_cost).toBeCloseTo(0.136);

    respond(200, {
      output: { task_id: "t", task_status: "FAILED", code: "DataInspectionFailed", message: "blocked" },
    });
    expect(await client.getVideoStatus({ jobId: "t" })).toMatchObject({
      status: "failed",
      code: "DataInspectionFailed",
      error: "blocked",
    });

    respond(200, { output: { task_id: "t", task_status: "UNKNOWN" } });
    expect((await client.getVideoStatus({ jobId: "t" })).status).toBe("expired");
  });

  it("downloads the video by re-polling the task", async () => {
    respond(200, { output: { task_id: "t", task_status: "SUCCEEDED", video_url: "https://oss/v.mp4" } });
    respond(200, "VIDEO");
    const file = await client.downloadVideo({ fileId: "t" });
    expect(fetchMock.mock.calls[1][0]).toBe("https://oss/v.mp4");
    expect(file.data.toString()).toBe("VIDEO");
    expect(file.mimeType).toBe("video/mp4");
  });
});

describe("GenericQwenClient reasoning effort", () => {
  const client = new GenericQwenClient("sk-test");

  it("clamps GLM efforts to low/high/max", () => {
    expect(client.resolveReasoningEffort("glm-5.4", "none")).toBe("low");
    expect(client.resolveReasoningEffort("glm-5.4", "minimal")).toBe("low");
    expect(client.resolveReasoningEffort("glm-5.4", "medium")).toBe("high");
    expect(client.resolveReasoningEffort("glm-5.4", "xhigh")).toBe("max");
    expect(client.resolveReasoningEffort("glm-5.4", "high")).toBe("high");
  });

  it("passes efforts through for models without restrictions", () => {
    expect(client.resolveReasoningEffort("qwen4-max", "medium")).toBe("medium");
    expect(client.resolveReasoningEffort("qwen4-max", undefined)).toBeUndefined();
  });
});
