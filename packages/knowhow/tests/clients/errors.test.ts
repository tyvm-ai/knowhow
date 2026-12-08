import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { ApiError } from "@google/genai";
import {
  ProviderError,
  isProviderError,
  normalizeProviderError,
} from "../../src/clients/errors";
import { HttpError } from "../../src/utils/http";

// Error shapes captured live from each provider when sent a corrupt image.
const anthropicError = () =>
  new Anthropic.BadRequestError(
    400,
    {
      type: "error",
      error: {
        type: "invalid_request_error",
        message: "Could not process image",
        details: {
          error_code: "media_processing_failed",
          paths: ["messages.0.content.1"],
        },
      },
    },
    '400 {"type":"error","error":{"type":"invalid_request_error","message":"Could not process image"}}',
    new Headers()
  );

const openaiError = () =>
  new OpenAI.BadRequestError(
    400,
    {
      message:
        "You uploaded an unsupported image. Please make sure your image is valid.",
      type: "invalid_request_error",
      param: null,
      code: "invalid_image_format",
    },
    undefined,
    {}
  );

const geminiError = () =>
  new ApiError({
    status: 400,
    message: JSON.stringify({
      error: {
        code: 400,
        message:
          "Unable to process input image. Please retry or report in https://developers.generativeai.google/guide/troubleshooting",
        status: "INVALID_ARGUMENT",
      },
    }),
  });

const xaiError = () =>
  new OpenAI.BadRequestError(
    400,
    "Downloaded response does not contain a valid JPG, PNG, WebP, or ICO image.",
    undefined,
    {}
  );

describe("normalizeProviderError: invalid images", () => {
  it("anthropic media_processing_failed", () => {
    const n = normalizeProviderError("anthropic", anthropicError());
    expect(isProviderError(n, "invalid_image")).toBe(true);
    const e = n as ProviderError;
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.provider).toBe("anthropic");
    expect(e.status).toBe(400);
    expect(e.code).toBe("media_processing_failed");
    expect(e.providerMessage).toBe("Could not process image");
    expect(e.paths).toEqual(["messages.0.content.1"]);
    expect(e.cause).toBeInstanceOf(Anthropic.BadRequestError);
  });

  it("openai invalid_image_format", () => {
    const e = normalizeProviderError("openai", openaiError()) as ProviderError;
    expect(isProviderError(e, "invalid_image")).toBe(true);
    expect(e.code).toBe("invalid_image_format");
    expect(e.providerMessage).toMatch(/^You uploaded an unsupported image/);
  });

  it("gemini ApiError with JSON message", () => {
    const e = normalizeProviderError("google", geminiError()) as ProviderError;
    expect(isProviderError(e, "invalid_image")).toBe(true);
    expect(e.status).toBe(400);
    expect(e.providerMessage).toMatch(/^Unable to process input image/);
  });

  it("xai plain-string error body", () => {
    const e = normalizeProviderError("xai", xaiError()) as ProviderError;
    expect(isProviderError(e, "invalid_image")).toBe(true);
    expect(e.providerMessage).toMatch(/does not contain a valid JPG/);
  });

  it("HttpError with an OpenAI-compatible body", () => {
    const body = {
      error: { message: "Invalid image data", code: "invalid_image" },
    };
    const err = new HttpError(
      400,
      {} as any,
      `HTTP 400: ${JSON.stringify(body)}`,
      body
    );
    const e = normalizeProviderError("http", err) as ProviderError;
    expect(isProviderError(e, "invalid_image")).toBe(true);
  });

  it("knowhow proxy 500 wrapping an upstream image error", () => {
    const err = Object.assign(
      new Error(
        "Knowhow proxy error: Error in createChatCompletion: 400 Could not process image"
      ),
      { status: 500 }
    );
    expect(
      isProviderError(normalizeProviderError("knowhow", err), "invalid_image")
    ).toBe(true);
  });

  it("is idempotent and keeps the original message", () => {
    const once = normalizeProviderError("anthropic", anthropicError());
    expect(normalizeProviderError("anthropic", once)).toBe(once);
    expect((once as Error).message).toContain("400");
  });
});

describe("normalizeProviderError: passes other errors through", () => {
  it.each([
    [
      "429",
      new OpenAI.RateLimitError(
        429,
        { message: "Rate limit reached for images" },
        undefined,
        {}
      ),
    ],
    [
      "unrelated 400",
      new OpenAI.BadRequestError(
        400,
        { message: "max_tokens is too large", code: "invalid_value" },
        undefined,
        {}
      ),
    ],
    [
      "abort",
      Object.assign(new Error("Could not process image"), { name: "AbortError" }),
    ],
    [
      "non-proxy 500",
      Object.assign(new Error("500 Could not process image"), { status: 500 }),
    ],
    ["network", new Error("ECONNRESET")],
  ])("%s", (_label, err) => {
    expect(normalizeProviderError("openai", err)).toBe(err);
  });

  it("non-objects", () => {
    expect(normalizeProviderError("openai", undefined)).toBeUndefined();
    expect(normalizeProviderError("openai", "boom")).toBe("boom");
    expect(isProviderError(new Error("x"))).toBe(false);
  });
});
