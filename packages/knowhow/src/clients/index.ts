import {
  CompletionOptions,
  CompletionResponse,
  StreamChunk,
  EmbeddingOptions,
  EmbeddingResponse,
  GenericClient,
  AudioTranscriptionOptions,
  AudioTranscriptionResponse,
  AudioGenerationOptions,
  AudioGenerationResponse,
  ImageGenerationOptions,
  ImageGenerationResponse,
  ImageEditOptions,
  VideoGenerationOptions,
  VideoGenerationResponse,
  VideoStatusOptions,
  VideoStatusResponse,
  FileUploadOptions,
  FileUploadResponse,
  FileDownloadOptions,
  FileDownloadResponse,
  ModelModality,
  DecisionOptions,
  DecisionResponse,
} from "./types";
import { GenericOpenAiClient } from "./openai";
import { GenericAnthropicClient } from "./anthropic";
import { GenericGeminiClient } from "./gemini";
import { GenericXAIClient } from "./xai";
import { KnowhowGenericClient } from "./knowhow";
import { HttpClient } from "./http";
import { HttpMediaClient, normalizeCustomProviderUrl } from "./httpMedia";
import { ModelProvider } from "../types";
import type { SecretsService } from "../services/secrets/SecretsService";
import { getConfig, getConfigSync, getGlobalConfig } from "../config";
import { loadKnowhowJwt, KNOWHOW_API_URL } from "../services/KnowhowClient";
import { keyPairExists } from "../auth/keyManager";
import { getOrgIdForApi } from "../auth/environmentAuth";
import { ContextLimits } from "./contextLimits";
import { OpenAiTextPricing } from "./pricing/openai";
import { AnthropicTextPricing } from "./pricing/anthropic";
import { GeminiPricing } from "./pricing/google";
import { withRetry } from "./withRetry";
import {
  warnIfModelDeprecated,
  resolveModelRoute,
  noteModelRerouted,
} from "./deprecation";
import { FireworksTextPricing } from "./pricing/fireworks";
import {
  XaiTextPricing,
  XaiImagePricing,
  XaiVideoPricing,
} from "./pricing/xai";
import { MetaTextPricing } from "./pricing/meta";
import { getModelInfo, ResolvedModelInfo } from "./pricing/modelInfo";
import type {
  ModelPricing,
  ModelType,
  ModelCatalogEntry,
} from "./pricing/types";
import { GenericCerebrasClient } from "./cerebras";
import { GenericGroqClient } from "./groq";
import { GenericGitHubModelsClient } from "./github";
import { GenericNvidiaClient } from "./nvidia";
import { GenericOpenRouterClient } from "./openrouter";
import { GenericDeepSeekClient } from "./deepseek";
import { GenericMistralClient } from "./mistral";
import { GitHubCopilotClient } from "./copilot";
import { ChatGptPlanClient } from "./chatgptPlan";
import { hasChatGptPlanProfile } from "../auth/chatgptPlan";
import { GenericLlamaClient } from "./llama";
import { GenericFireworksClient } from "./fireworks";
import { GenericMetaClient } from "./meta";
import { GenericQwenClient } from "./qwen";
import { GenericJevClient } from "./jev";
import { flattenToolChanges } from "./toolChanges";
import { TraceAll } from "../util/Trace";
export {
  OpenAiTextPricing,
  AnthropicTextPricing,
  GeminiPricing,
  XaiTextPricing,
  XaiImagePricing,
  XaiVideoPricing,
};
import { getVoices, VoiceOption } from "./voices";
export * from "./responseMetadata";
export type {
  ModelPricing,
  ModelType,
  ModelCatalogEntry,
} from "./pricing/types";

// ---------------------------------------------------------------------------
// Built-in provider registry
// Maps provider name → { clientClass } so AIClient knows how to instantiate
// known providers without needing a url.
// ---------------------------------------------------------------------------

type ProviderRegistryEntry = {
  /** Constructor that accepts the optional API key passed by the registry. */
  clientClass?: new (arg1?: string) => GenericClient;
  /** Custom factory — takes precedence over clientClass */
  createClient?: (entry: ModelProvider) => GenericClient | null;
};

const BUILT_IN_PROVIDER_REGISTRY: Record<string, ProviderRegistryEntry> = {
  openai: { clientClass: GenericOpenAiClient },
  anthropic: { clientClass: GenericAnthropicClient },
  google: { clientClass: GenericGeminiClient },
  xai: { clientClass: GenericXAIClient },
  cerebras: {
    clientClass: GenericCerebrasClient,
  },
  groq: { clientClass: GenericGroqClient },
  github: { clientClass: GenericGitHubModelsClient },
  nvidia: { clientClass: GenericNvidiaClient },
  openrouter: { clientClass: GenericOpenRouterClient },
  deepseek: { clientClass: GenericDeepSeekClient },
  mistral: { clientClass: GenericMistralClient },
  "github-copilot": { clientClass: GitHubCopilotClient },
  // ChatGPT plan usage via Sign in with ChatGPT (`knowhow login chatgpt`).
  // Local only; registered only when a profile with plan usage exists.
  chatgpt: {
    createClient: () =>
      hasChatGptPlanProfile() ? new ChatGptPlanClient() : null,
  },
  llama: { clientClass: GenericLlamaClient },
  fireworks: { clientClass: GenericFireworksClient },
  meta: { clientClass: GenericMetaClient },
  qwen: { clientClass: GenericQwenClient },
  jev: { clientClass: GenericJevClient },
  knowhow: {
    createClient: (entry: ModelProvider) => {
      if (!loadKnowhowJwt()) {
        const config = getConfigSync();
        const orgId = getOrgIdForApi(config, KNOWHOW_API_URL);
        if (
          !orgId ||
          (!keyPairExists(config.cliIdentityPath) && !keyPairExists())
        )
          return null;
      }
      return new KnowhowGenericClient(KNOWHOW_API_URL);
    },
  },
};

// ---------------------------------------------------------------------------
// Default providers — pure data, no createClient logic here.
// envKey: if set, the env var must be non-empty before this provider is init'd.
// No envKey means the provider uses its own check (e.g. knowhow uses JWT file).
// ---------------------------------------------------------------------------
const DEFAULT_PROVIDERS: ModelProvider[] = [
  { provider: "jev", envKey: "TYPESAFE_API_KEY" },
  { provider: "openai", envKey: "OPENAI_API_KEY" },
  { provider: "anthropic", envKey: "ANTHROPIC_API_KEY" },
  { provider: "google", envKey: "GEMINI_API_KEY" },
  { provider: "xai", envKey: "XAI_API_KEY" },
  { provider: "cerebras", envKey: "CEREBRAS_API_KEY" },
  { provider: "knowhow" },
  { provider: "chatgpt" },
  { provider: "groq", envKey: "GROQ_API_KEY" },
  { provider: "github", envKey: "GITHUB_TOKEN" },
  { provider: "nvidia", envKey: "NVIDIA_API_KEY" },
  { provider: "openrouter", envKey: "OPENROUTER_API_KEY" },
  { provider: "deepseek", envKey: "DEEPSEEK_API_KEY" },
  { provider: "mistral", envKey: "MISTRAL_API_KEY" },
  { provider: "github-copilot", envKey: "GITHUB_COPILOT_TOKEN" },
  { provider: "llama", envKey: "LLAMA_API_KEY" },
  { provider: "fireworks", envKey: "FIREWORKS_API_KEY" },
  { provider: "meta", envKey: "META_API_KEY" },
  { provider: "qwen", envKey: "QWEN_CLOUD_API_KEY" },
];

@TraceAll()
export class AIClient {
  clients: Record<string, GenericClient> = {};

  completionModels: Record<string, string[]> = {};
  embeddingModels: Record<string, string[]> = {};
  clientModels: Record<string, string[]> = {};
  imageModels: Record<string, string[]> = {};
  audioModels: Record<string, string[]> = {};
  videoModels: Record<string, string[]> = {};
  decisionModels: Record<string, string[]> = {};

  /** Internal registry: provider name → how to create + what models it has */
  private providerRegistry: Record<string, ProviderRegistryEntry> = {
    ...BUILT_IN_PROVIDER_REGISTRY,
  };

  /** Secret resolver for `apiKey` / `headers` references (defaults to the core singleton). */
  private secrets?: SecretsService;

  setSecrets(secrets: SecretsService) {
    this.secrets = secrets;
  }

  private getSecrets(): SecretsService {
    // Lazy: services() constructs AIClient, so avoid a require cycle at load time.
    return (this.secrets ??= require("../services").services().Secrets);
  }

  /**
   * Resolve secret references in `apiKey` and `headers` (in memory only).
   * Returns a copy of the entry; entries without references are returned as-is.
   */
  async resolveProviderSecrets(entry: ModelProvider): Promise<ModelProvider> {
    const headerValues = Object.values(entry.headers || {});
    if (entry.apiKey === undefined && !headerValues.length) return entry;
    const secrets = this.getSecrets();
    const hasRef = (entry.apiKey !== undefined && secrets.isRef(entry.apiKey)) || headerValues.some((v) => secrets.isRef(v));
    if (!hasRef) return entry;
    const reason = `model provider '${entry.provider}'`;
    const resolved: ModelProvider = { ...entry };
    if (entry.apiKey !== undefined) resolved.apiKey = await secrets.resolve(entry.apiKey, { reason });
    if (entry.headers) resolved.headers = await secrets.resolveRecord(entry.headers, { reason });
    return resolved;
  }

  constructor() {
    // _initDefaultProviders is async but we fire-and-forget here.
    // Call registerModelProviders() or registerConfiguredModels() after construction
    // if you need to await full registration.
    this._initDefaultProviders();
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private async _initDefaultProviders() {
    await this.registerModelProviders(DEFAULT_PROVIDERS);
  }

  /**
   * Resolve a GenericClient from a ModelProvider entry.
   * Priority:
   *  1. registry.createClient(entry)
   *  2. registry.clientClass(envValue)
   *  3. HttpClient(url, headers) + optional JWT
   */
  public resolveClient(entry: ModelProvider): GenericClient | null {
    const reg = this.providerRegistry[entry.provider];

    // 1. Custom factory in registry
    if (reg?.createClient) {
      return reg.createClient(entry);
    }

    // 2. Known clientClass
    if (reg?.clientClass) {
      // An explicit apiKey (already resolved from a secret reference) wins over envKey.
      if (entry.apiKey) {
        const client = new reg.clientClass(entry.apiKey);
        if (client instanceof HttpClient) {
          client.setOptions({
            timeout: entry.timeout,
            headers: entry.headers,
            extra_body: entry.extra_body,
          });
          if (entry.pricing) client.setPrices(entry.pricing);
        }
        return client;
      }

      // Use the entry's envKey, or fall back to the DEFAULT_PROVIDERS envKey for this provider
      const effectiveEnvKey =
        entry.envKey ??
        DEFAULT_PROVIDERS.find((p) => p.provider === entry.provider)?.envKey;

      if (effectiveEnvKey) {
        // envKey-based auth: env var must be present
        const envValue = process.env[effectiveEnvKey];
        if (!envValue) return null;
        const client = new reg.clientClass(envValue);
        // Apply any extra options (timeout, headers, extra_body) from config
        if (client instanceof HttpClient) {
          client.setOptions({
            timeout: entry.timeout,
            headers: entry.headers,
            extra_body: entry.extra_body,
          });
          if (entry.pricing) client.setPrices(entry.pricing);
        }
        return client;
      }

      // No envKey, no url — instantiate with no arg (client uses its own defaults)
      const client = new reg.clientClass();
      // Apply any extra options (timeout, headers, extra_body) from config
      if (client instanceof HttpClient) {
        client.setOptions({
          timeout: entry.timeout,
          headers: entry.headers,
          extra_body: entry.extra_body,
        });
        if (entry.pricing) client.setPrices(entry.pricing);
      }
      return client;
    }

    // 3. HTTP provider — requires url, no clientClass in registry
    if (entry.url) {
      // Custom OpenAI-compatible server: chat + embeddings + (feature-detected) image / audio / video.
      const client = new HttpMediaClient(
        normalizeCustomProviderUrl(entry.url),
        {
          headers: entry.headers,
          timeout: entry.timeout,
          extra_body: entry.extra_body,
        },
        {
          modelsByModality: entry.modelsByModality,
          voices: entry.voices,
          providerName: entry.provider,
        }
      );
      if (entry.jwtFile) {
        client.loadJwtFile(entry.jwtFile);
      }
      if (entry.apiKey) {
        client.setKey(entry.apiKey);
      }
      // For custom HTTP providers, use entry.pricing if available
      if (entry.pricing) client.setPrices(entry.pricing);
      return client;
    }

    return null;
  }

  /**
   * Register a client's models into all relevant modality buckets by calling
   * client.getModels(modality) for each modality.
   */
  private async _registerClientModalities(
    provider: string,
    client: GenericClient
  ) {
    this.clients[provider] = client;

    const modalities: ModelModality[] = [
      "completion",
      "embedding",
      "image",
      "audio",
      "video",
      "decision",
    ];
    let loggedProviderError = false;
    for (const modality of modalities) {
      try {
        const result = await client.getModels(modality);
        const models = result.map((m) => m.id);

        if (!models.length) continue;

        switch (modality) {
          case "completion":
            this._mergeModels(this.completionModels, provider, models);
            break;
          case "embedding":
            this._mergeModels(this.embeddingModels, provider, models);
            break;
          case "image":
            this._mergeModels(this.imageModels, provider, models);
            break;
          case "audio":
            this._mergeModels(this.audioModels, provider, models);
            break;
          case "video":
            this._mergeModels(this.videoModels, provider, models);
            break;
          case "decision":
            this._mergeModels(this.decisionModels, provider, models);
            break;
        }
        this._mergeModels(this.clientModels, provider, models);
      } catch (err: any) {
        if (!loggedProviderError) {
          loggedProviderError = true;
          const msg = err?.message || String(err);
          console.warn(
            `⚠️  Failed to fetch models from provider "${provider}": ${msg}`
          );
        }
      }
    }
  }

  private _mergeModels(
    map: Record<string, string[]>,
    provider: string,
    models: string[]
  ) {
    const current = map[provider] || [];
    map[provider] = Array.from(new Set([...current, ...models]));
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Register model providers from a list of ModelProvider entries.
   * This is the central registration method — registerConfiguredModels() calls this.
   * For registry-known providers, uses getModels() for modality registration.
   * For HTTP-only providers, falls back to loadProviderModels() (live /models call).
   */
  async registerModelProviders(providers: ModelProvider[]) {
    for (const configured of providers) {
      let entry: ModelProvider;
      try {
        entry = await this.resolveProviderSecrets(configured);
      } catch (error: any) {
        // Missing / locked secret: skip this provider, never crash startup.
        console.warn(`⚠️  Skipping model provider '${configured.provider}': ${error?.message || error}`);
        continue;
      }
      const client = this.resolveClient(entry);

      if (!client) {
        if (entry.provider === "knowhow") {
          if (process.env.KNOWHOW_CLI) {
            const warnNeeds = (process.env.KNOWHOW_WARN_NEEDS ?? "").split(",");
            if (warnNeeds.includes("models"))
              console.warn(
                `⚠️  Knowhow provider is not logged in. Run 'knowhow login' to enable Knowhow models.`
              );
          }
        }
        continue;
      }

      const reg = this.providerRegistry[entry.provider];

      if (reg) {
        // Registry-known provider: use client.getModels(modality) for registration
        await this._registerClientModalities(entry.provider, client);
      } else {
        // HTTP provider (no registry entry): fresh registration from config
        this.unregisterProvider(entry.provider);
        this.clients[entry.provider] = client;
        if (entry.modelsByModality && client instanceof HttpMediaClient) {
          // Declared models are authoritative: no live /models probe.
          this.registerModelsByModality(entry.provider, entry.modelsByModality);
          const voices = await client.loadVoices();
          console.log(
            `[providers] ${entry.provider} ok ${Object.entries(
              entry.modelsByModality
            )
              .filter(([, ids]) => Array.isArray(ids) && ids.length)
              .map(([modality, ids]) => `${modality}=[${(ids as string[]).join(",")}]`)
              .join(" ")} voices=${voices.length}`
          );
        } else {
          // No declaration: fetch /models live (everything is registered as completion, "embed" ids as embeddings)
          try {
            await this.loadProviderModels(entry.provider);
          } catch (error) {
            console.error(
              `Failed to register models for provider ${entry.provider}:`,
              error.message
            );
          }
        }
      }
    }
  }

  async registerConfiguredModels() {
    const config = await getConfig();
    // Custom providers may also live in the global ~/.knowhow/knowhow.json (a worker's cwd config is
    // /workspace/.knowhow/knowhow.json). The local entry wins per provider name.
    let globalProviders: ModelProvider[] | undefined;
    try {
      globalProviders = (await getGlobalConfig())?.modelProviders;
    } catch {
      globalProviders = undefined;
    }
    const localProviders = config.modelProviders;
    const declared =
      localProviders !== undefined || globalProviders !== undefined;
    const modelProviders: ModelProvider[] = [
      ...(localProviders || []),
      ...(globalProviders || []).filter(
        (g) => !(localProviders || []).some((l) => l.provider === g.provider)
      ),
    ];

    // If the config explicitly defines modelProviders, unregister only the
    // default providers that are NOT present in the config — so omitting a
    // provider from the config effectively disables it, but providers that
    // appear in both defaults and config are not double-processed.
    if (declared) {
      const configProviderNames = new Set(
        modelProviders.map((p) => p.provider)
      );
      for (const defaultEntry of DEFAULT_PROVIDERS) {
        if (!configProviderNames.has(defaultEntry.provider)) {
          this.unregisterProvider(defaultEntry.provider);
        }
      }
    }

    if (modelProviders.length > 0) {
      await this.registerModelProviders(modelProviders);
    }
  }

  /**
   * Remove a provider and all its registered models from the client.
   */
  unregisterProvider(provider: string) {
    delete this.clients[provider];
    delete this.clientModels[provider];
    delete this.completionModels[provider];
    delete this.embeddingModels[provider];
    delete this.imageModels[provider];
    delete this.audioModels[provider];
    delete this.videoModels[provider];
    delete this.decisionModels[provider];
  }

  /**
   * Register a custom client class or factory for a provider name.
   * This allows external code (plugins, modules) to add first-party clients.
   */
  registerClientClass(provider: string, entry: ProviderRegistryEntry) {
    this.providerRegistry[provider] = entry;
  }

  getClient(provider: string, model?: string) {
    if (provider && !model) {
      return { client: this.clients[provider], provider, model: undefined };
    }

    const detected = this.detectProviderModel(provider, model);

    provider = detected.provider;
    model = detected.model;

    if (!this.clients[provider]) {
      throw new Error(
        `Provider ${provider} for model ${model} not registered. Available providers: ${Object.keys(
          this.clients
        )}`
      );
    }

    // Provider-side reroutes (e.g. Google sends gemini-3.7-flash requests to
    // gemini-3.8-flash): call the target directly so request shaping and cost
    // tracking match the model that actually serves the request. Only applies
    // to the announcing provider or proxies addressing it by "provider/" id —
    // other hosts (e.g. Copilot) may still serve the original model.
    const route = resolveModelRoute(model);
    if (
      route &&
      (route.provider === provider || route.proxied) &&
      this.providerHasModel(provider, route.to)
    ) {
      noteModelRerouted(route);
      model = route.to;
    }

    const hasModel = this.providerHasModel(provider, model);

    if (!hasModel) {
      // Model not in local registry — pass it through anyway so the provider
      // API can accept or reject it directly (e.g. newly-released models that
      // haven't been fetched into our local model list yet).
      console.warn(
        `⚠️  Model '${model}' not in local registry for provider '${provider}', attempting anyway.`
      );
    }

    return { client: this.clients[provider], provider, model };
  }

  registerClient(provider: string, client: GenericClient) {
    this.clients[provider] = client;
  }

  /**
   * Everything known about a model beyond its price — reasoning, prompt
   * caching (TTLs, write multipliers), tool additions — plus the catalog's
   * deprecation / reroute fields, as served by `provider`. Capabilities live
   * on the catalog (ModelInfo); add fields there rather than new methods.
   */
  getModelInfo(provider: string, model: string): ResolvedModelInfo {
    return getModelInfo(model, provider);
  }

  setKey(provider: string, apiKey: string) {
    const { client } = this.getClient(provider);
    client.setKey(apiKey);
    this.clients[provider].setKey(apiKey);
  }

  async loadProviderModels(provider: string) {
    if (!this.clients[provider]) {
      throw new Error(`Provider ${provider} not registered.`);
    }

    try {
      const models = await this.clients[provider].getModels();
      const ids = models.map((model) => model.id);
      this.registerModels(provider, ids);
    } catch (error) {
      console.error(
        `Failed to load models for provider ${provider}:`,
        error.message
      );
    }
  }

  registerModels(provider: string, models: string[]) {
    const currentModels = this.clientModels[provider] || [];
    const currentCompletionModels = this.completionModels[provider] || [];
    this.clientModels[provider] = Array.from<string>(
      new Set(currentModels.concat(models))
    );

    const embeddingModels = this.embeddingModels[provider] || [];
    this.embeddingModels[provider] = Array.from<string>(
      new Set(embeddingModels.concat(models.filter((m) => m.includes("embed"))))
    );

    // We will assume if you register models, it's for completions
    this.completionModels[provider] = Array.from<string>(
      new Set(
        currentCompletionModels.concat(
          models.filter((m) => !m.includes("embed"))
        )
      )
    );
  }

  async decide(
    provider: string,
    options: DecisionOptions
  ): Promise<DecisionResponse> {
    const requestedModel =
      options.model ??
      this.decisionModels[provider]?.[0] ??
      (provider === "google" ? "gemini-decision-1" : "jev-latest");
    const { client, model } = this.getClient(provider, requestedModel);
    if (!client?.decide) {
      throw new Error(`Provider ${provider} does not support decisions.`);
    }
    if (!model) {
      throw new Error(
        `Model ${requestedModel} not registered for provider ${provider}.`
      );
    }
    return withRetry(
      (signal) => client.decide!({ ...options, model, signal }),
      options
    );
  }

  /*
   * Some clients support multiple providers, most clients are single provider
   * For the multi-provider clients, we register them with this method
   */
  registerClientProviderModels(
    client: GenericClient,
    providerModels: Record<string, string[]>
  ) {
    for (const [provider, models] of Object.entries(providerModels)) {
      this.registerClient(provider, client);
      this.registerModels(provider, models);
    }
  }

  /**
   * Register a custom provider's declared models into exactly the declared modality buckets
   * (config `modelsByModality`). Unlike registerModels() nothing is guessed from the id.
   */
  registerModelsByModality(
    provider: string,
    declared: NonNullable<ModelProvider["modelsByModality"]>
  ) {
    const buckets: [keyof typeof declared, Record<string, string[]>][] = [
      ["completion", this.completionModels],
      ["embedding", this.embeddingModels],
      ["image", this.imageModels],
      ["audio", this.audioModels],
      ["video", this.videoModels],
    ];
    for (const [modality, bucket] of buckets) {
      let ids = declared[modality];
      if (modality === "image") {
        // Edit-only models are announced under `image` too (the backend routes edits by that listing).
        ids = Array.from(new Set([...(ids || []), ...(declared.imageEdit || [])]));
      }
      if (!Array.isArray(ids) || !ids.length) continue;
      this._mergeModels(bucket, provider, ids);
      this._mergeModels(this.clientModels, provider, ids);
    }
  }

  registerEmbeddingModels(provider: string, models: string[]) {
    const currentModels = this.clientModels[provider] || [];
    this.clientModels[provider] = Array.from<string>(
      new Set(currentModels.concat(models))
    );

    this.embeddingModels[provider] = Array.from<string>(
      new Set(currentModels.concat(models))
    );
  }

  registerImageModels(provider: string, models: string[]) {
    const currentModels = this.clientModels[provider] || [];
    const currentImageModels = this.imageModels[provider] || [];
    this.clientModels[provider] = Array.from<string>(
      new Set(currentModels.concat(models))
    );
    this.imageModels[provider] = Array.from<string>(
      new Set(currentImageModels.concat(models))
    );
  }

  registerAudioModels(provider: string, models: string[]) {
    const currentModels = this.clientModels[provider] || [];
    const currentAudioModels = this.audioModels[provider] || [];
    this.clientModels[provider] = Array.from<string>(
      new Set(currentModels.concat(models))
    );
    this.audioModels[provider] = Array.from<string>(
      new Set(currentAudioModels.concat(models))
    );
  }

  registerVideoModels(provider: string, models: string[]) {
    const currentModels = this.clientModels[provider] || [];
    const currentVideoModels = this.videoModels[provider] || [];
    this.clientModels[provider] = Array.from<string>(
      new Set(currentModels.concat(models))
    );
    this.videoModels[provider] = Array.from<string>(
      new Set(currentVideoModels.concat(models))
    );
  }

  providerHasModel(provider: string, model: string): boolean {
    if (!provider) return false;
    const models = this.clientModels[provider];
    if (!models) return false;
    return models.includes(model);
  }

  findModel(modelPrefix: string) {
    if (!modelPrefix) return undefined;
    for (const provider of Object.keys(this.clientModels)) {
      const models = this.clientModels[provider] as string[];
      const foundModel = models.find((m) => m.startsWith(modelPrefix));
      if (foundModel) {
        return { provider, model: foundModel };
      }

      // Handle the case when model prefix is gpt-5 and the provider is knowhow, and the actual model is openai/gpt-5
      // Also handles deep prefixes like "accounts/fireworks/models/kimi-k3" matched by "kimi-k3"
      const inferredFound = models.find((m) => {
        const split = m.split("/");
        if (split.length < 2) return false;
        const inferredModel = split.slice(1).join("/");
        const lastSegment = split[split.length - 1];
        return (
          m === modelPrefix ||
          inferredModel === modelPrefix ||
          inferredModel.startsWith(modelPrefix) ||
          lastSegment === modelPrefix
        );
      });
      if (inferredFound) {
        return { provider, model: inferredFound };
      }
    }

    // We didn't find the model, but it contains a slash, maybe it's prefixed with a provider
    if (modelPrefix.includes("/")) {
      const split = modelPrefix.split("/");
      return this.findModel(split.slice(1).join("/"));
    }

    return undefined;
  }

  /**
   * Normalize a model ID for fuzzy matching:
   *   - lowercase
   *   - replace dots with dashes (e.g. "claude-opus-4.7" → "claude-opus-4-7")
   *   - strip variant suffixes like ":thinking", ":free"
   *   - strip trailing date suffixes like "-20250514"
   *   - strip trailing "-beta", "-preview", "-latest"
   */
  private static normalizeModelId(id: string): string {
    return id
      .toLowerCase()
      .replace(/\./g, "-")
      .replace(/:[^:]+$/, "")
      .replace(/-\d{8}$/, "")
      .replace(/-(beta|preview|latest|exp|rc\d*)$/i, "");
  }

  /**
   * Fuzzy model lookup: given a model name (possibly without date suffix,
   * with dots instead of dashes, etc.), find the best matching registered model.
   *
   * Example: "claude-3.7-sonnet" matches "claude-3-7-sonnet-20250219"
   *          "gpt-4.1" matches "gpt-4.1" exactly
   *
   * @param modelQuery - the model name to search for (can be partial/normalized)
   * @param provider   - optional provider to restrict search to
   */
  findModelFuzzy(
    modelQuery: string,
    provider?: string
  ): { provider: string; model: string } | undefined {
    const queryNorm = AIClient.normalizeModelId(modelQuery);
    const providers = provider ? [provider] : Object.keys(this.clientModels);

    for (const p of providers) {
      const models = (this.clientModels[p] as string[]) ?? [];
      for (const m of models) {
        const mNorm = AIClient.normalizeModelId(m);
        // Exact normalized match, OR our model is a dated variant of the query
        if (mNorm === queryNorm || mNorm.startsWith(queryNorm + "-")) {
          return { provider: p, model: m };
        }
      }
    }
    return undefined;
  }

  // detects these formats:
  // "openai", "gpt-5"
  // "knowhow", "openai/gpt-5"
  // "", "openai/gpt-5"
  // "", openai/gpt-5
  // "", "knowhow/openai/gpt-5"
  detectProviderModel(provider: string, model?: string) {
    if (this.providerHasModel(provider, model)) {
      return { provider, model };
    }

    // When an explicit provider is given and the model contains slashes (e.g.
    // provider="knowhow", model="anthropic/claude-sonnet-4-6"), check if the
    // explicit provider has a model that matches by ignoring the leading
    // provider prefix segments. Also handle deep prefixes like
    // "accounts/fireworks/models/kimi-k3" → search for "kimi-k3".
    if (provider && model) {
      const providerModels = this.clientModels[provider] ?? [];
      if (model.includes("/")) {
        // Model has slashes: try progressively stripping leading prefix segments
        const modelParts = model.split("/");
        for (let i = 1; i < modelParts.length; i++) {
          const suffix = modelParts.slice(i).join("/");
          // Exact match within the explicit provider
          if (this.providerHasModel(provider, suffix)) {
            return { provider, model: suffix };
          }
        }
      }
      // For any model (with or without slashes): check if a registered model's
      // last path segment matches the requested model name.
      // e.g. provider="fireworks", model="kimi-k3" matches
      //      "accounts/fireworks/models/kimi-k3"
      const lastSegmentMatch = providerModels.find(
        (m) => m.split("/").pop() === model
      );
      if (lastSegmentMatch) {
        return { provider, model: lastSegmentMatch };
      }
    }

    // If an explicit provider was given, don't fall through to fuzzy cross-provider
    // search — that would silently pick a completely different provider (e.g. nvidia
    // instead of fireworks). Just pass through and let the API accept/reject the model.
    const hasExplicitProvider = !!provider;

    if (model?.includes("/")) {
      const split = model.split("/");

      const inferredProvider = split[0];
      const inferredModel = split.slice(1).join("/");

      // Exact match
      if (this.providerHasModel(inferredProvider, inferredModel)) {
        return { provider: inferredProvider, model: inferredModel };
      }

      // Starts with match — only if no explicit provider was given
      if (!hasExplicitProvider) {
        const foundBySplit = this.findModel(inferredModel);
        if (foundBySplit) {
          return foundBySplit;
        }
      }
    }

    // Fuzzy cross-provider search — only if no explicit provider was given
    if (!hasExplicitProvider) {
      const foundByModel = this.findModel(model);
      if (foundByModel) {
        return foundByModel;
      }
    }

    const allModels = this.listAllModels();
    const hasKnowhowModels = allModels.knowhow && allModels.knowhow.length > 0;
    const knowhowIsConfigured = Object.keys(allModels).includes("knowhow");

    console.warn(
      `⚠️  Unable to find model '${model}' for provider '${provider}'.`
    );
    console.warn(
      `   Available providers: ${Object.keys(allModels).join(", ") || "(none)"}`
    );

    if (!hasKnowhowModels && !knowhowIsConfigured) {
      console.warn(`   Tip: Run 'knowhow login' to enable Knowhow models.`);
    } else if (!hasKnowhowModels) {
      console.warn(
        `   Tip: The Knowhow provider returned no models. Try running 'knowhow login' to re-authenticate.`
      );
    }

    return { provider, model };
  }

  async createCompletion(
    provider: string,
    options: CompletionOptions
  ): Promise<CompletionResponse> {
    const {
      client,
      model,
      provider: resolved,
    } = this.getClient(provider, options.model);
    if (!model || !client) {
      throw new Error(
        `provider: ${provider} does not have ${
          options.model
        } model registered. Try using ${JSON.stringify(this.listAllModels())}`
      );
    }
    warnIfModelDeprecated(model);
    const request = this.prepareToolChanges(resolved, model, options);
    return withRetry(
      (signal) => client.createChatCompletion({ ...request, model, signal }),
      options
    );
  }

  /**
   * Deferred tools + `_tool_changes` markers only reach clients serving a
   * model whose info has `toolAdditions` (native Anthropic/OpenAI, or the
   * knowhow proxy forwarding to one). Everyone else gets the classic lazy-tools
   * shape: just the tools enabled so far, no markers. This also protects
   * callers that don't check model info themselves (e.g. the knowhow-web
   * proxy, which forwards whatever the CLI sent).
   */
  private prepareToolChanges(
    provider: string,
    model: string,
    options: CompletionOptions
  ): CompletionOptions {
    if (this.getModelInfo(provider, model).info.toolAdditions) return options;
    return flattenToolChanges(options);
  }

  async *createCompletionStream(
    provider: string,
    options: CompletionOptions
  ): AsyncGenerator<StreamChunk> {
    const {
      client,
      model,
      provider: resolved,
    } = this.getClient(provider, options.model);
    if (!model || !client) {
      throw new Error(
        `provider: ${provider} does not have ${
          options.model
        } model registered. Try using ${JSON.stringify(this.listAllModels())}`
      );
    }
    warnIfModelDeprecated(model);
    const request = this.prepareToolChanges(resolved, model, options);
    if (client.createChatCompletionStream) {
      yield* client.createChatCompletionStream({ ...request, model });
    } else {
      // Fallback: non-streaming clients — call normal completion and yield as single chunk
      const result = await withRetry(
        (signal) => client.createChatCompletion({ ...request, model, signal }),
        options
      );
      yield { delta: result.choices[0]?.message?.content ?? "", done: false };
      yield { done: true, usage: result.usage, usd_cost: result.usd_cost };
    }
  }

  async createEmbedding(
    provider: string,
    options: EmbeddingOptions
  ): Promise<EmbeddingResponse> {
    const { client, model } = this.getClient(provider, options.model);
    if (!model || !client) {
      throw new Error(
        `provider: ${provider} does not have ${
          options.model
        } model registered. Try using ${JSON.stringify(this.listAllModels())}`
      );
    }
    return withRetry(
      (signal) => client.createEmbedding({ ...options, model, signal }),
      options
    );
  }

  async createAudioTranscription(
    provider: string,
    options: AudioTranscriptionOptions
  ): Promise<AudioTranscriptionResponse> {
    const { client } = this.getClient(provider, options.model);
    if (!client || !client.createAudioTranscription) {
      throw new Error(
        `Provider ${provider} does not support audio transcription.`
      );
    }
    return withRetry(
      (signal) => client.createAudioTranscription({ ...options, signal }),
      options
    );
  }

  async createAudioGeneration(
    provider: string,
    options: AudioGenerationOptions
  ): Promise<AudioGenerationResponse> {
    const { client, model, provider: resolvedProvider } = this.getClient(
      provider,
      options.model
    );
    if (!client || !client.createAudioGeneration) {
      throw new Error(
        `Provider ${provider} does not support audio generation.`
      );
    }
    if (!model) {
      throw new Error(
        `Model ${options.model} not registered for provider ${provider}.`
      );
    }
    return withRetry(
      (signal) =>
        client.createAudioGeneration({
          ...options,
          model,
          signal,
          ...(client.receivesProvider && { provider: resolvedProvider }),
        }),
      options
    );
  }

  /**
   * Voices selectable for a text-to-speech model (see ./voices.ts). Empty for models without voices
   * (music models, non-TTS) and providers that cannot generate speech.
   */
  listVoices(provider: string, model?: string): VoiceOption[] {
    // Custom providers (config `voices` / GET {url}/v1/audio/voices) carry their own list.
    const custom = this.clients[provider]?.listVoices;
    if (custom) return this.clients[provider].listVoices!(model);
    return getVoices(provider, model);
  }

  async createImageGeneration(
    provider: string,
    options: ImageGenerationOptions
  ): Promise<ImageGenerationResponse> {
    const { client, model, provider: resolvedProvider } = this.getClient(
      provider,
      options.model
    );
    if (!client || !client.createImageGeneration) {
      throw new Error(
        `Provider ${provider} does not support image generation.`
      );
    }
    if (!model) {
      throw new Error(
        `Model ${options.model} not registered for provider ${provider}.`
      );
    }
    return withRetry(
      (signal) =>
        client.createImageGeneration({
          ...options,
          model,
          signal,
          ...(client.receivesProvider && { provider: resolvedProvider }),
        }),
      options
    );
  }

  async createImageEdit(
    provider: string,
    options: ImageEditOptions
  ): Promise<ImageGenerationResponse> {
    const { client, model, provider: resolvedProvider } = this.getClient(
      provider,
      options.model
    );
    if (!client || !client.createImageEdit) {
      throw new Error(`Provider ${provider} does not support image editing.`);
    }
    if (!model) {
      throw new Error(
        `Model ${options.model} not registered for provider ${provider}.`
      );
    }
    return withRetry(
      (signal) =>
        client.createImageEdit({
          ...options,
          model,
          signal,
          ...(client.receivesProvider && { provider: resolvedProvider }),
        }),
      options
    );
  }

  async createVideoGeneration(
    provider: string,
    options: VideoGenerationOptions
  ): Promise<VideoGenerationResponse> {
    const { client, model, provider: resolvedProvider } = this.getClient(
      provider,
      options.model
    );
    if (!client || !client.createVideoGeneration) {
      throw new Error(
        `Provider ${provider} does not support video generation.`
      );
    }
    if (!model) {
      throw new Error(
        `Model ${options.model} not registered for provider ${provider}.`
      );
    }
    return withRetry(
      (signal) =>
        client.createVideoGeneration({
          ...options,
          model,
          signal,
          ...(client.receivesProvider && { provider: resolvedProvider }),
        }),
      options
    );
  }

  async getVideoStatus(
    provider: string,
    options: VideoStatusOptions
  ): Promise<VideoStatusResponse> {
    const { client, provider: resolvedProvider } = this.getClient(
      provider,
      options.model
    );
    if (!client || !client.getVideoStatus) {
      throw new Error(`Provider ${provider} does not support getVideoStatus.`);
    }
    return client.getVideoStatus({
      ...options,
      ...(client.receivesProvider && { provider: resolvedProvider }),
    });
  }

  async downloadVideo(
    provider: string,
    options: FileDownloadOptions
  ): Promise<FileDownloadResponse> {
    const { client } = this.getClient(provider);
    if (!client || !client.downloadVideo) {
      throw new Error(`Provider ${provider} does not support downloadVideo.`);
    }
    return client.downloadVideo({
      ...options,
      ...(client.receivesProvider && { provider }),
    });
  }

  async uploadFile(
    provider: string,
    options: FileUploadOptions
  ): Promise<FileUploadResponse> {
    const { client } = this.getClient(provider);
    if (!client || !client.uploadFile) {
      throw new Error(`Provider ${provider} does not support uploadFile.`);
    }
    return client.uploadFile(options);
  }

  async downloadFile(
    provider: string,
    options: FileDownloadOptions
  ): Promise<FileDownloadResponse> {
    const { client } = this.getClient(provider);
    if (!client || !client.downloadFile) {
      throw new Error(`Provider ${provider} does not support downloadFile.`);
    }
    return client.downloadFile(options);
  }

  getRegisteredModels(provider: string): string[] {
    return this.clientModels[provider] || [];
  }

  listAllModels() {
    return this.clientModels;
  }

  /**
   * Filters a provider→models map to only include models that have known pricing.
   * For HttpClient-based providers with getPricing(), only priced models are kept.
   * For other providers (no getPricing()), all models pass through unchanged.
   */
  private _filterByPricing(
    models: Record<string, string[]>
  ): Record<string, string[]> {
    const result: Record<string, string[]> = {};
    for (const [provider, ids] of Object.entries(models)) {
      const client = this.clients[provider];
      if (client?.getPricing) {
        const pricingMap = client.getPricing() as Record<string, ModelPricing>;
        const priced = ids.filter((id) => !!pricingMap[id]);
        if (priced.length > 0) result[provider] = priced;
      } else {
        result[provider] = ids;
      }
    }
    return result;
  }

  /*
   * Some clients return models in the format "provider/model_name".
   * This function parses those models into our {provider, model} format
   * then creates a provider -> [models] map.
   * The models will not have the provider prefix.
   *
   * If the client doesn't return models in that format, use knownProvider
   * to set the provider.
   */
  async parseProviderPrefixedModels(
    client: GenericClient,
    knownProvider = ""
  ): Promise<Record<string, string[]>> {
    const models = await client.getModels();
    const providerModels = models
      .map((m) => {
        if (knownProvider) {
          return {
            provider: knownProvider,
            model: m.id,
          };
        }

        const splitModel = m.id.split("/");

        if (splitModel.length < 2) {
          console.warn(`Cannot parse model format: ${m.id}`);
        }

        const provider = splitModel.length > 1 ? splitModel[0] : "";
        const modelName = splitModel.slice(1).join("/");
        return {
          provider,
          model: modelName,
        };
      })
      .reduce((acc, { provider, model }) => {
        acc[provider] = acc[provider] || [];
        acc[provider].push(model);
        return acc;
      }, {});

    for (const provider in providerModels) {
      if (!providerModels[provider].length) {
        delete providerModels[provider];
      }
    }
    return providerModels;
  }

  listAllCompletionModels(options?: { pricing?: boolean }) {
    if (options?.pricing) return this._filterByPricing(this.completionModels);
    return this.completionModels;
  }

  listAllProviders() {
    return Object.keys(this.clientModels);
  }

  listAllEmbeddingModels(options?: { pricing?: boolean }) {
    if (options?.pricing) return this._filterByPricing(this.embeddingModels);
    return this.embeddingModels;
  }

  listAllImageModels(options?: { pricing?: boolean }) {
    if (options?.pricing) return this._filterByPricing(this.imageModels);
    return this.imageModels;
  }

  listAllAudioModels(options?: { pricing?: boolean }) {
    if (options?.pricing) return this._filterByPricing(this.audioModels);
    return this.audioModels;
  }

  listAllVideoModels(options?: { pricing?: boolean }) {
    if (options?.pricing) return this._filterByPricing(this.videoModels);
    return this.videoModels;
  }

  listAllDecisionModels() {
    return this.decisionModels;
  }

  listAllModelsWithProvider(options?: { pricing?: boolean }) {
    const models = options?.pricing
      ? this._filterByPricing(this.clientModels)
      : this.clientModels;
    return Object.entries(models)
      .map(([provider, ids]) => ids.map((m) => ({ id: `${provider}/${m}` })))
      .flat();
  }

  /**
   * Returns the context window limit (in tokens) for a given model.
   * Delegates to the registered client's getContextLimit() if available.
   * Falls back to the global ContextLimits table, stripping any leading
   * provider prefix (e.g. "openai/gpt-5.6-sol" → "gpt-5.6-sol") so that
   * proxied providers like "knowhow" resolve correctly.
   */
  getContextLimit(
    provider: string,
    model: string
  ): { contextLimit: number; threshold: number } | undefined {
    const client = this.clients[provider];
    if (client?.getContextLimit) {
      return client.getContextLimit(model);
    }
    // Try the model as-is first, then strip leading "provider/" prefixes
    // (e.g. "openai/gpt-5.6-sol" used with the "knowhow" proxy provider).
    const candidates = [model];
    if (model.includes("/")) {
      const parts = model.split("/");
      for (let i = 1; i < parts.length; i++) {
        candidates.push(parts.slice(i).join("/"));
      }
    }
    for (const candidate of candidates) {
      const contextLimit = ContextLimits[candidate];
      if (contextLimit !== undefined) {
        const pricing = OpenAiTextPricing[candidate];
        const threshold =
          pricing?.input_gt_200k !== undefined
            ? (pricing.long_context_threshold ?? 200_000)
            : contextLimit;
        return { contextLimit, threshold };
      }
    }
    return undefined;
  }

  /**
   * Returns pricing information for all known models, derived from the
   * provider pricing maps.
   *
   * @param modelId  Optional model id filter (without provider prefix).
   *                 If omitted, all models across all providers are returned.
   */
  getPrices(modelId?: string): ModelCatalogEntry[] {
    const results: ModelCatalogEntry[] = [];

    const addModels = (
      models: Record<string, string[]>,
      type: ModelType,
      pricingMap: Record<string, ModelPricing>
    ) => {
      for (const [provider, ids] of Object.entries(models)) {
        for (const id of ids) {
          if (modelId && id !== modelId) continue;
          if (!pricingMap[id]) continue;

          const p = pricingMap[id];
          results.push({
            id,
            provider,
            type,
            pricing: p,
          });
        }
      }
    };

    // Build a combined pricing map across all providers
    const allTextPricing: Record<string, ModelPricing> = {
      ...OpenAiTextPricing,
      ...AnthropicTextPricing,
      ...GeminiPricing,
      ...XaiTextPricing,
      ...FireworksTextPricing,
      ...MetaTextPricing,
    };
    const allImagePricing: Record<string, ModelPricing> = {
      ...XaiImagePricing,
    };
    const allVideoPricing: Record<string, ModelPricing> = {
      ...XaiVideoPricing,
    };

    addModels(this.completionModels, "completion", allTextPricing);
    addModels(this.embeddingModels, "embedding", allTextPricing);
    addModels(this.imageModels, "image", {
      ...allTextPricing,
      ...allImagePricing,
    });
    addModels(this.audioModels, "audio", allTextPricing);
    addModels(this.videoModels, "video", {
      ...allTextPricing,
      ...allVideoPricing,
    });

    return results;
  }
}

/**
 * The process-wide AIClient. Constructed lazily on first use so that merely
 * importing this module (e.g. via `@tyvm/knowhow/sdk`) has no side effects
 * (the constructor kicks off provider registration, which may log warnings).
 */
let _clientsInstance: AIClient | undefined;
function getClientsInstance(): AIClient {
  if (!_clientsInstance) {
    _clientsInstance = new AIClient();
  }
  return _clientsInstance;
}

export const Clients: AIClient = new Proxy({} as AIClient, {
  get(_t, prop) {
    const inst = getClientsInstance() as any;
    const value = inst[prop];
    return typeof value === "function" ? value.bind(inst) : value;
  },
  set(_t, prop, value) {
    (getClientsInstance() as any)[prop] = value;
    return true;
  },
  has(_t, prop) {
    return prop in getClientsInstance();
  },
  ownKeys() {
    return Reflect.ownKeys(getClientsInstance());
  },
  getOwnPropertyDescriptor(_t, prop) {
    const d = Reflect.getOwnPropertyDescriptor(getClientsInstance(), prop);
    if (d) d.configurable = true;
    return d;
  },
  getPrototypeOf() {
    return AIClient.prototype;
  },
});

export * from "./types";

export * from "./http";
export * from "./openai";
export * from "./anthropic";
export * from "./knowhow";
export * from "./gemini";
export * from "./contextLimits";
export * from "./xai";
export { resolveMediaInput } from "./imageEdit";
export * from "./knowhowMcp";
export * from "./groq";
export * from "./github";
export * from "./nvidia";
export * from "./openrouter";
export * from "./deepseek";
export * from "./mistral";
export * from "./llama";
export * from "./copilot";
export * from "./chatgptPlan";
export * from "./fireworks";
export * from "./meta";
export * from "./qwen";
export * from "./jev";
export * from "./voices";
export * from "./customVoices";
export * from "./deprecation";
export { findReplacedByProblems } from "./pricing/latest";
export type { ReplacedByProblem } from "./pricing/latest";
