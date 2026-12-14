import {
  parseEmbeddingModel,
  embeddingModelsMatch,
} from "../../src/embeddings";

describe("parseEmbeddingModel", () => {
  test("parses unprefixed model name", () => {
    expect(parseEmbeddingModel("text-embedding-3-small")).toEqual({
      modelName: "text-embedding-3-small",
    });
  });

  test("parses provider-prefixed model name", () => {
    expect(parseEmbeddingModel("openai/text-embedding-3-small")).toEqual({
      provider: "openai",
      modelName: "text-embedding-3-small",
    });
  });

  test("normalizes provider casing and trims whitespace", () => {
    expect(parseEmbeddingModel("  OpenAI/text-embedding-3-small  ")).toEqual({
      provider: "openai",
      modelName: "text-embedding-3-small",
    });
  });
});

describe("embeddingModelsMatch", () => {
  test("matches identical unprefixed and prefixed models", () => {
    expect(embeddingModelsMatch("text-embedding-3-small", "text-embedding-3-small")).toBe(true);
    expect(embeddingModelsMatch("openai/text-embedding-3-small", "openai/text-embedding-3-small")).toBe(true);
  });

  test("matches unprefixed local model with provider-prefixed remote model", () => {
    expect(embeddingModelsMatch("text-embedding-3-small", "openai/text-embedding-3-small")).toBe(true);
    expect(embeddingModelsMatch("openai/text-embedding-3-small", "text-embedding-3-small")).toBe(true);
  });

  test("matches case-insensitive provider prefixes", () => {
    expect(embeddingModelsMatch("OpenAI/text-embedding-3-small", "openai/text-embedding-3-small")).toBe(true);
  });

  test("rejects different model names", () => {
    expect(embeddingModelsMatch("text-embedding-3-small", "text-embedding-ada-002")).toBe(false);
    expect(embeddingModelsMatch("text-embedding-3-small", "openai/text-embedding-3-large")).toBe(false);
  });

  test("rejects different explicit providers", () => {
    expect(embeddingModelsMatch("google/text-embedding-3-small", "openai/text-embedding-3-small")).toBe(false);
  });
});
