/**
 * Text Completions Manual Test
 *
 * Tests text generation ("say hello in 5 words") across multiple models and providers.
 * Results are persisted to `completions.json` so that re-running the suite skips
 * models that have already been tested (avoiding unnecessary API spend).
 *
 * Run with:
 *   npx jest tests/manual/clients/completions.test.ts --testTimeout=60000 --runInBand
 */

import * as fs from "fs";
import * as path from "path";
import { AIClient } from "../../../src/clients";
import { Models } from "../../../src/types";
import { OpenAiChatModels, OpenAiReasoningModels, OpenAiResponsesOnlyModels } from "../../../src/clients/pricing/openai";
import { AnthropicTextModels, AnthropicLimitedAvailabilityModels } from "../../../src/clients/pricing/anthropic";
import { GoogleTextModels } from "../../../src/clients/pricing/google";
import { XaiTextModels, XaiDeprecatedTextModels } from "../../../src/clients/pricing/xai";
import { FireworksTextPricing } from "../../../src/clients/pricing/fireworks";
import { QwenActiveTextModels } from "../../../src/clients/pricing/qwen";
import { MetaTextPricing } from "../../../src/clients/pricing/meta";

const OUTPUT_FILE = path.join(__dirname, "completions.json");
const PROMPT = "Say hello in 5 words.";

// ─── Models to test ──────────────────────────────────────────────────────────
// Derived from the canonical model constant lists per provider.
// Only active (non-deprecated) models are included.

interface ModelEntry {
  provider: string;
  model: string;
  envKey: string;
  reasoningEffort?: "low";
}

function openaiEntries(models: string[]): ModelEntry[] {
  return models.map((model) => ({ provider: "openai", model, envKey: "OPENAI_KEY" }));
}

function anthropicEntries(models: string[]): ModelEntry[] {
  return models.map((model) => ({ provider: "anthropic", model, envKey: "ANTHROPIC_API_KEY" }));
}

function googleEntries(models: string[]): ModelEntry[] {
  return models.map((model) => ({ provider: "google", model, envKey: "GEMINI_API_KEY" }));
}

function xaiEntries(models: string[]): ModelEntry[] {
  return models.map((model) => ({ provider: "xai", model, envKey: "XAI_API_KEY" }));
}

function fireworksEntries(): ModelEntry[] {
  return Object.entries(FireworksTextPricing)
    .filter(([, pricing]) => !pricing.deprecated)
    .map(([model]) => ({
      provider: "fireworks",
      model,
      envKey: "FIREWORKS_API_KEY",
      // Fireworks model support for reasoning_effort is model-specific. This
      // suite exercises the request shape used by Patcher without that flag.
    }));
}

const TEST_MODELS: ModelEntry[] = [
  // OpenAI — all active chat + reasoning models + responses-API models
  // Deduplicate since some models appear in multiple lists
  ...openaiEntries([...new Set([...OpenAiChatModels, ...OpenAiReasoningModels, ...OpenAiResponsesOnlyModels])])
    .map((entry) => ({ ...entry, reasoningEffort: "low" as const })),

  // Anthropic — active text models (limited availability excluded)
  ...anthropicEntries(AnthropicTextModels).map((entry) => ({ ...entry, reasoningEffort: "low" as const })),

  // Google — all active text models
  ...googleEntries(GoogleTextModels).map((entry) => ({ ...entry, reasoningEffort: "low" as const })),

  // XAI — active text models (deprecated grok-2 models excluded)
  ...xaiEntries(XaiTextModels).map((entry) => ({ ...entry, reasoningEffort: "low" as const })),

  // Fireworks — all active catalog models
  ...fireworksEntries(),

  // Qwen Cloud (Alibaba Model Studio) — active text models
  ...QwenActiveTextModels.map((model) => ({ provider: "qwen", model, envKey: "QWEN_CLOUD_API_KEY" })),

  // Meta Model API — all Muse text models
  ...Object.keys(MetaTextPricing).map((model) => ({
    provider: "meta",
    model,
    envKey: "META_API_KEY",
    reasoningEffort: "low" as const,
  })),
];

// ─── Persistence helpers ──────────────────────────────────────────────────────

interface CompletionRecord {
  provider: string;
  model: string;
  prompt: string;
  response: string;
  usage: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    [key: string]: any;
  };
  usd_cost?: number;
  durationMs?: number;
  testedAt: string;
}

type CompletionsJSON = Record<string, CompletionRecord>;

function loadResults(): CompletionsJSON {
  if (fs.existsSync(OUTPUT_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(OUTPUT_FILE, "utf-8")) as CompletionsJSON;
    } catch {
      return {};
    }
  }
  return {};
}

function saveResults(results: CompletionsJSON): void {
  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(results, null, 2), "utf-8");
}

function recordKey(provider: string, model: string): string {
  return `${provider}::${model}`;
}

// ─── Test suite ───────────────────────────────────────────────────────────────

describe("Text Completions – multi-provider model verification", () => {
  let client: AIClient;
  let results: CompletionsJSON;

  beforeAll(async () => {
    client = new AIClient();
    // Default provider registration is fire-and-forget in the constructor;
    // await the providers registered asynchronously so tests don't race it.
    await client.registerModelProviders([
      { provider: "fireworks", envKey: "FIREWORKS_API_KEY" },
      { provider: "meta", envKey: "META_API_KEY" },
      { provider: "qwen", envKey: "QWEN_CLOUD_API_KEY" },
    ]);
    results = loadResults();
  });

  afterAll(() => {
    saveResults(results);
    console.log(`\n📄 Results saved to: ${OUTPUT_FILE}`);
    console.log(`   Total records: ${Object.keys(results).length}`);
  });

  for (const { provider, model, envKey, reasoningEffort } of TEST_MODELS) {
    const key = recordKey(provider, model);

    test(`${provider} / ${model}`, async () => {
      // ── Skip if already recorded ──────────────────────────────────────────
      if (results[key]) {
        const rec = results[key];
        console.log(`⏭  Skipping (already tested on ${rec.testedAt})`);
        console.log(`   Response : "${rec.response}"`);
        console.log(`   Cost     : $${rec.usd_cost?.toFixed(8) ?? "unknown"}`);
        console.log(`   Duration : ${rec.durationMs != null ? rec.durationMs + "ms" : "unknown"}`);
        expect(rec.response).toBeTruthy();
        return;
      }

      // ── Skip if API key missing ───────────────────────────────────────────
      if (!process.env[envKey]) {
        console.log(`⏭  Skipping: ${envKey} not set`);
        return;
      }

      // ── Run completion ────────────────────────────────────────────────────
      const startMs = Date.now();
      const response = await client.createCompletion(provider, {
        model,
        messages: [{ role: "user", content: PROMPT }],
        max_tokens: 2000,
        // Exercise the summary option enabled by Patcher. Provider clients must
        // translate or remove this internal option rather than forwarding it.
        reasoning_summary: true,
        reasoning_effort: reasoningEffort,
      });
      const durationMs = Date.now() - startMs;

      const text = response.choices[0]?.message?.content ?? "";
      expect(text).toBeTruthy();

      const record: CompletionRecord = {
        provider,
        model,
        prompt: PROMPT,
        response: text,
        usage: response.usage ?? {},
        durationMs,
        usd_cost: response.usd_cost,
        testedAt: new Date().toISOString(),
      };

      results[key] = record;
      // Persist immediately so a mid-run failure doesn't lose earlier results
      saveResults(results);

      console.log(`✅ ${provider} / ${model}`);
      console.log(`   Response : "${text}"`);
      console.log(`   Tokens   : ${JSON.stringify(response.usage)}`);
      console.log(`   Cost     : $${response.usd_cost?.toFixed(8) ?? "unknown"}`);
      console.log(`   Duration : ${durationMs}ms`);
    }, 60_000);
  }
});
