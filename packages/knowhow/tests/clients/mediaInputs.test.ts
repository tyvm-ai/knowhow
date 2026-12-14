import { ALL_MODEL_CATALOG } from "../../src/clients/pricing/models";
import { getModelInfo } from "../../src/clients/pricing/modelInfo";

const inputs = (provider: string, model: string) =>
  getModelInfo(model, provider).info.mediaInputs;

describe("catalog mediaInputs", () => {
  it("is set on every non-deprecated image and video model", () => {
    const missing = ALL_MODEL_CATALOG.filter(
      (e) => (e.type === "image" || e.type === "video") && !e.deprecated && !e.info?.mediaInputs
    ).map((e) => `${e.provider}/${e.id}`);
    expect(missing).toEqual([]);
  });

  it("only sets imageEdit on image models and image/video roles on video models", () => {
    for (const e of ALL_MODEL_CATALOG) {
      const m = e.info?.mediaInputs;
      if (!m) continue;
      if (e.type === "image") expect([e.id, m.image, m.video, m.lastFrame]).toEqual([e.id, undefined, undefined, undefined]);
      if (e.type === "video") expect([e.id, m.imageEdit]).toEqual([e.id, undefined]);
      // a model that cannot start from text must accept some input
      if (!m.textOnly) expect(!!(m.image || m.video || m.imageEdit)).toBe(true);
    }
  });

  it("describes the Qwen Cloud video models", () => {
    for (const id of ["happywan", "happywan-prime", "wan3.0-video", "wan3.0-video-prime"]) {
      expect(inputs("qwen", id)).toEqual({ textOnly: true, image: "first_frame", video: "reference" });
    }
    expect(inputs("qwen", "happyhorse-1.1-t2v")).toEqual({ textOnly: true });
    expect(inputs("qwen", "happyhorse-1.1-i2v")).toEqual({ textOnly: false, image: "first_frame" });
    expect(inputs("qwen", "happyhorse-1.1-r2v")).toEqual({ textOnly: false, image: "reference_image" });
    expect(inputs("qwen", "qwen-image-3.0")?.imageEdit).toBe(false);
  });

  it("describes image edit support", () => {
    expect(inputs("openai", "gpt-image-2")?.imageEdit).toBe(true);
    expect(inputs("openai", "dall-e-3")?.imageEdit).toBe(false);
    expect(inputs("google", "gemini-3.1-flash-image")?.imageEdit).toBe(true);
    expect(inputs("google", "imagen-4.0-fast-generate-001")?.imageEdit).toBe(false);
    expect(inputs("xai", "grok-imagine-image")?.imageEdit).toBe(true);
  });

  it("describes xAI and Google video inputs", () => {
    expect(inputs("xai", "grok-imagine-video")).toEqual({ textOnly: true, image: "first_frame", video: "edit" });
    expect(inputs("xai", "grok-imagine-video-1.5")).toEqual({ textOnly: true, image: "first_frame", lastFrame: true });
    expect(inputs("google", "gemini-omni-1.2-flash")).toEqual({ textOnly: true, image: "reference_image" });
  });

  it("is not set on text models", () => {
    expect(inputs("qwen", "qwen4-max")).toBeUndefined();
  });
});
