import { AssistantTool } from "openai/resources/beta";
import { WebSocket } from "ws";

/**
 * Flexible hash store. Each key is either:
 *   - a file path (legacy): { fileHash, promptHash, [promptHash]: fileHash }
 *   - a named build slot (new): { [inputKey: string]: hashValue }
 *
 * Both formats use the same shape: an object of string→string pairs.
 * `fileHash` and `promptHash` are just conventional keys in the legacy format.
 */
export type Hashes = {
  [key: string]: {
    [inputKey: string]: string;
  };
};

/**
 * A reference to an external JSON file containing an array of GenerationSource
 * or EmbedSource entries. Used in knowhow.json `sources` / `embedSources` arrays
 * to split a large config across multiple files:
 *   { "from": "./generate/autodoc.json" }
 */
export type SourceRef = { from: string };

export type GenerationSource = {
  model?: string;
  agent?: string;
  name?: string;
  input: string;
  output: string;
  prompt: string;
  kind?: string;
  outputExt?: string;
  outputName?: string;
  /** Pass to runAgentTask: enable .knowhow/processes/agents/<taskId> directory */
  syncFs?: boolean;
  /**
   * Pass to runAgentTask: push the agent's work to a remote Knowhow task
   * (identified by this source's taskId).
   */
  syncRemote?: boolean;
  /**
   * Deterministic task ID for this source (used with syncFs).
   * Defaults to "generate:<sanitized-output>" when syncFs is enabled.
   */
  taskId?: string;
  /** Time limit in minutes for the agent (optional) */
  maxTimeLimit?: number;
  /** Cost limit in dollars for the agent (optional) */
  maxSpendLimit?: number;
  /**
   * Names of other GenerationSource entries (by `name` field) that must
   * complete before this source runs. Used for explicit dependency ordering
   * when automatic I/O overlap detection is insufficient.
   */
  dependsOn?: string[];
};

export type EmbedSource = {
  input: string;
  output: string;
  prompt?: string;
  kind?: string;
  uploadMode?: boolean;
  remote?: string;
  remoteType?: string;
  remoteId?: string;
  chunkSize?: number;
  minLength?: number;
};

export type KnowhowRemote = {
  name: string;
  apiUrl: string;
  /**
   * Optional custom secret reference of this remote's login JWT. Normally unset: the entry is derived from the
   * server and org (`vault://knowhow/JWT_<HOST>_<ORG>`, see getJwtRef). Older CLIs wrote the per-name default
   * (`vault://knowhow/JWT_<REMOTE>`), which is ignored. Login JWTs are never stored in `.knowhow/.jwt*` files.
   */
  jwtRef?: string;
  /** Legacy token file path. Only read by `knowhow secrets migrate-jwt`; never written. */
  jwtPath?: string;
  orgId?: string;
};

export type AllowedTunnelPort = number | {
  port: number;
  /** HTTP also supports WebSocket upgrades. Use TCP for raw byte streams. */
  transport?: "http" | "tcp";
  application?: string;
};

export type Config = {
  /**
   * Tool rules settings (see docs/tool-policies.md). Only honored from the
   * user's ~/.knowhow/knowhow.json — a repo config can never opt itself in.
   */
  toolRules?: {
    /** Let the repo's .knowhow/tool-policies.json select registered extension evaluators. Default false. */
    allowRepoExtensionEvaluators?: boolean;
  };
  openaiBaseUrl?: string;
  promptsDir: string;
  lintCommands?: { [fileExtension: string]: string };
  /** Legacy organization field; migrated into the selected remote on login. */
  orgId?: string;
  /** Legacy environment map retained for reading pre-remote configurations. */
  orgIds?: Record<string, string>;
  remotes?: Record<string, KnowhowRemote>;
  activeRemote?: string;
  /** Private Ed25519 identity selected with `knowhow login --identity`. */
  cliIdentityPath?: string;
  syncRemote?: boolean;
  /**
   * Replace known secret values (env secrets, resolved `env://`/`vault://`
   * refs, unlocked vault groups, token shapes) with `[REDACTED:<ref>]` in tool
   * output, model messages, saved sessions and remote sync. Default: true.
   * `KNOWHOW_REDACT_SECRETS=0` also disables it.
   */
  redactSecrets?: boolean;
  /**
   * Public / non-sensitive entries that are never redacted, as refs
   * (`vault://work/TVM_EMAIL`, `env://JIRA_USER`), bare names (`JIRA_USER`)
   * or globs (`vault://ygg/*_EMAIL`). Per-entry vault flags:
   * `knowhow secrets mark <group/NAME> --public`.
   */
  redactIgnore?: string[];
  /** Grafana credentials. `secret` is a secret reference (`vault://knowhow/GRAFANA_SECRET`), never a literal or a file. */
  grafana?: { secret?: string };
  /** Google Programmable Search credentials: literals or secret refs (`env://`, `vault://`). Defaults to GOOGLE_SEARCH_API_KEY / GOOGLE_SEARCH_CX. */
  googleSearch?: { apiKey?: string; cx?: string };
  /**
   * Working-set auto-sync: while a task is synced to Knowhow (syncRemote) and the
   * cwd is a git repo, the uncommitted + unpushed state of the checkout (a
   * "working set") is uploaded in the background whenever it changed.
   * Env override: KNOWHOW_WORKING_SET_SYNC=0|1. Runtime toggle: /sync:workingset on|off.
   */
  workingSetSync?: {
    /** Default true (it only ever runs for remote-synced tasks inside a git repo). */
    enabled?: boolean;
    /** Minimum seconds between checks/uploads (default 60). */
    intervalSeconds?: number;
    /** Never upload a bundle larger than this many bytes (default 200 MB). */
    maxBytes?: number;
  };
  micCommand?: string;
  defaultMic?: string;
  sources: GenerationSource[];
  embedSources: EmbedSource[];
  embeddingModel: string;
  skills?: string[];
  plugins: { enabled: string[]; disabled: string[] };
  chat?: {
    rootModule?: string;
    renderer?: string;
    defaultAgent?: string;
    defaultModel?: string;
    defaultProvider?: string;
    modules?: string[];
    /**
     * How past interactions are included when the chat starts an agent:
     * the last `recent` interactions plus the `relevant` most similar older
     * ones from an embedding index of .knowhow/chats (see ChatHistoryIndex).
     * `enabled: false` restores the old behaviour (every interaction of the
     * current process, as JSON).
     */
    history?: Partial<import("./services/ChatHistoryIndex").ChatHistoryOptions>;
  };
  modules: string[];
  agents: Assistant[];
  /**
   * Frontend origins (https://host[:port], no path/userinfo) that may host the browser login page for a
   * self-hosted API. Explicit only; read from ~/.knowhow/knowhow.json, never derived from a URL.
   */
  trustedFrontendOrigins?: string[];
  mcps: McpConfig[];
  modelProviders: ModelProvider[];
  ycmd?: {
    enabled?: boolean;
    installPath?: string;
    port?: number;
    logLevel?: "debug" | "info" | "warning" | "error";
    completionTimeout?: number;
  };
  gitPlugin?: {
    /** Files larger than this many MB are never tracked/transported (default 25). */
    maxFileMb?: number;
    /** Ignored. The timeline plugin is the only git plugin; kept so old configs with `timeline: true` still load. */
    timeline?: boolean;
    /** Paths (dir, file or glob, relative to the project) that stay tracked in .knowhow/.git although the project ignores them, e.g. ["scripts/tmp/**", "data/generator/"]. Size cap and secret filter still apply. */
    include?: string[];
    /** Automatic maintenance of .knowhow/.git, at most once a day: `gc --auto`, and a timeline reset when the repo is over `maxRepoMb`. Default true; false turns it off. */
    autoMaintain?: boolean;
    /** Size (MB) of .knowhow/.git above which automatic maintenance re-roots the timeline (default 300). */
    maxRepoMb?: number;
  };
  retention?: {
    /** How long finished agent task dirs are kept, e.g. "3d", "12h" (default "3d"). */
    tasks?: string;
    taskBranches?: { keep?: number };
  };
  files?: {
    remotePath: string;
    localPath: string;
    direction?: "download" | "upload" | "sync";
  }[];
  worker?: {
    allowedTools?: string[];
    /**
     * Optional argument-aware allowlist (default deny) enforced on every tool
     * call the worker serves: { rules: [{ tool, workerId?, allow?: [{ arg: value | [values] | "*" }] }] }
     * or a bare rules array. execCommand rules must pin `command` and `cwd`.
     */
    toolPolicy?: import("./services/toolPolicy").ToolPolicy | import("./services/toolPolicy").ToolPolicyRule[];
    /** Path (relative to the worker dir) of a JSON file holding a toolPolicy. */
    toolPolicyFile?: string;
    /** Generated media (audio/image/video) up to this many bytes goes back to the backend inline; larger results are uploaded to org Files. Default 2 MiB. */
    mediaInlineMaxBytes?: number;
    workerId?: string;
    sandbox?: boolean;
    volumes?: string[];
    /**
     * Secrets for `--sandbox`, resolved on the HOST vault and injected as env vars (names only are logged).
     * "vault://group/NAME" -> env NAME, or { ref: "vault://group/NAME", env: "MY_VAR" }.
     */
    secrets?: (string | { ref: string; env?: string })[];
    envFile?: string;
    auth?: {
      required?: boolean;
      passkey?: {
        publicKey?: string;
        credentialId?: string;
        algorithm?: string;
      };
      sessionDurationHours?: number;
    };
    commandAuth?: { [toolName: string]: "always" | "session" | "never" };
    tunnel?: {
      enabled?: boolean;
      allowedPorts?: AllowedTunnelPort[];
      maxConcurrentStreams?: number;
      portMapping?: { [containerPort: number]: number };
      localHost?: string;
      enableUrlRewriting?: boolean;
    };
  };
};

export type Assistant = {
  name?: string;
  description?: string;
  instructions: string;
  model?: string;
  provider?: keyof typeof Providers;
  /**
   * Agent runtime. Default "knowhow" (Knowhow's own loop). "claude-code" runs
   * the Claude Code CLI (`claude -p`) with the user's own login instead.
   * Modules can register more runtimes (registerExternalRuntime). The ACP
   * runtimes come from @tyvm/knowhow-module-acp: "codex" (codex-acp),
   * "claude-code-acp" (claude-agent-acp), "gemini" (gemini --acp), or "acp"
   * with your own `command`/`args`.
   */
  runtime?: "knowhow" | "claude-code" | "acp" | "codex" | "claude-code-acp" | "gemini" | (string & {});
  /** acp runtimes: executable of the ACP agent (overrides the preset) */
  command?: string;
  /** acp runtimes: args for `command` */
  args?: string[];
  /** acp runtimes: extra env for the agent process */
  env?: Record<string, string>;
  /** acp runtimes: session mode to select (session/set_mode), e.g. "full-access" */
  mode?: string;
  /** acp runtimes: ACP authenticate methodId to call (default: rely on the CLI's own login) */
  authMethod?: string;
  /** claude-code: "subscription" (default, uses `claude auth login`) | "api-key" | "inherit" */
  auth?: "subscription" | "api-key" | "inherit";
  /** claude-code: --permission-mode (default bypassPermissions); acp: "allow" (default) | "allow_always" | "reject" for permission requests */
  permissionMode?: string;
  /** claude-code: expose Knowhow MCP servers via `knowhow mcp serve` (default true) */
  knowhowMcp?:
    | boolean
    | { tools?: string[]; servers?: string[]; includeKnowhowTools?: boolean };
  /** claude-code: extra raw Claude Code `mcpServers` entries */
  mcpServers?: Record<string, any>;
  /** claude-code: ignore the user's own ~/.claude MCP servers */
  strictMcpConfig?: boolean;
  /** claude-code: extra CLI args */
  extraArgs?: string[];
};

export type McpConfig = {
  name: string;
  autoConnect?: boolean;
  command?: string;
  url?: string;
  args?: string[];
  /**
   * Extra env vars for the server process. Values may be literals or secret
   * references (`vault://group/NAME`, `secret://…`, `env://NAME`, `file:///path`).
   */
  env?: { [key: string]: string };
  /**
   * By default stdio/auto-started MCP servers only receive a minimal safe env
   * (HOME, PATH, SHELL, TERM, USER, …) plus `env`. Set `true` to pass the full
   * parent environment (legacy behaviour) or a list of variable names to pass.
   */
  inheritEnv?: boolean | string[];
  params?: Partial<{ socket: WebSocket }>;
  authorization_token?: string;
  authorization_token_file?: string;
  authorization_scheme?: "bearer" | "basic";
  /**
   * npm registry integrity (SRI) of the exact package version this entry runs through npx,
   * recorded by `knowhow mcp install` / `mcp update`. Informational pin: `mcp update` reports
   * when the registry serves different bytes for the same version.
   */
  integrity?: string;
};

export type ModelProvider = {
  url?: string;
  provider: string;
  envKey?: string;
  /**
   * API key for this provider, normally a secret reference such as
   * `vault://ai/OPENAI_API_KEY`, `env://MY_KEY`, `keychain://knowhow/openai`
   * or `op://Private/OpenAI/credential`. Resolved in memory at registration
   * time (never written to process.env); takes precedence over `envKey`.
   * For custom `url` providers it is sent as `Authorization: Bearer <key>`.
   */
  apiKey?: string;
  /** Header values may also be secret references. */
  headers?: { [key: string]: string };
  jwtFile?: string;
  timeout?: number;
  extra_body?: Record<string, any>;
  /** Optional pricing map (model id → per-million-token prices) passed to HttpClient.setPrices() */
  pricing?: Record<string, { input?: number; output?: number; cached_input?: number; cache_hit?: number }>;
  /**
   * Custom HTTP providers only: the model ids this server serves, per modality. When present it is
   * authoritative — the live `GET /v1/models` probe is skipped and exactly these ids are registered
   * into exactly these modalities (servers like vLLM ignore `?type=` and would otherwise put a TTS
   * model into the text list).
   */
  modelsByModality?: {
    completion?: string[];
    embedding?: string[];
    image?: string[];
    /**
     * Models served by `POST /v1/images/edits`. They are listed under the `image` modality (so they are announced to the
     * backend and routable) and edits are sent to the same provider. A model that can also generate lists its id in `image` too.
     */
    imageEdit?: string[];
    audio?: string[];
    video?: string[];
  };
  /**
   * Custom HTTP providers only: voice ids accepted by this provider's audio (TTS) models.
   * Plain strings or objects. If omitted, `GET {url}/v1/audio/voices` is tried best-effort.
   */
  voices?: (
    | string
    | {
        id: string;
        name?: string;
        description?: string;
        gender?: "female" | "male" | "neutral";
        languages?: string[];
        default?: boolean;
      }
  )[];
};

export type AssistantConfig = {
  files: { [filepath: string]: string };
};

export interface Embeddable<T = any> {
  id: string;
  text: string;
  vector: number[];
  metadata: T;
}

export type MinimalEmbedding<T = any> = Pick<Embeddable<T>, "id" | "text" | "metadata">;

export interface EmbeddingBase<T = any> extends Embeddable<T> {
  similarity?: number;
}

export type GptQuestionEmbedding = any & EmbeddingBase;
export type DatasourceType = "file" | "url" | "text";

export interface IDatasource {
  kind: string;
  data: string[];
}

export type Language = {
  [term: string]: {
    events: string[];
    sources: IDatasource[];
    context?: string;
    handled?: boolean;
  };
};

export type ChatInteraction = {
  input: string;
  output: string;
  taskId: string;
};

// ─── Model IDs ────────────────────────────────────────────────────────────────
// Each provider's pricing file is the single source of truth.

import { AnthropicModels, AnthropicTextModels } from "./clients/pricing/anthropic";
import {
  OpenAiModels, OpenAiEmbeddingModels,
  OpenAiReasoningModels, OpenAiChatModels, OpenAiEmbeddingModelsList,
  OpenAiResponsesOnlyModels, OpenAiImageModels, OpenAiVideoModels,
  OpenAiTTSModels, OpenAiTranscriptionModels, OpenAiRealtimeModels,
} from "./clients/pricing/openai";
import {
  GoogleModels, GoogleEmbeddingModels,
  GoogleTextModels, GoogleImageModels, GoogleVideoModels,
  GoogleTTSModels, GoogleEmbeddingModelsList, GoogleThinkingLevelModels, GoogleThinkingBudgetModels,
  GoogleDecisionModels, GoogleMusicModels, GoogleInteractionsModels,
} from "./clients/pricing/google";
import {
  XaiModels, XaiTextModels, XaiImageModels, XaiVideoModels, XaiTTSModels, XaiResponsesOnlyModels, XaiReasoningModels,
} from "./clients/pricing/xai";
import { FireworksModels } from "./clients/pricing/fireworks";

export const Models = {
  anthropic: AnthropicModels,
  xai: XaiModels,
  openai: OpenAiModels,
  google: GoogleModels,
  fireworks: FireworksModels,
};

export const EmbeddingModels = {
  openai: OpenAiEmbeddingModels,
  google: GoogleEmbeddingModels,
};

// Re-export modality arrays for consumers
export {
  OpenAiReasoningModels, OpenAiChatModels, OpenAiEmbeddingModelsList,
  OpenAiResponsesOnlyModels, OpenAiImageModels, OpenAiVideoModels,
  OpenAiTTSModels, OpenAiTranscriptionModels, OpenAiRealtimeModels,
  GoogleTextModels as GoogleReasoningModels,
  GoogleImageModels, GoogleVideoModels, GoogleTTSModels, GoogleEmbeddingModelsList,
  GoogleThinkingLevelModels, GoogleThinkingBudgetModels, GoogleDecisionModels,
  GoogleMusicModels, GoogleInteractionsModels,
  AnthropicTextModels,
  XaiTextModels, XaiImageModels, XaiVideoModels, XaiTTSModels, XaiResponsesOnlyModels, XaiReasoningModels,
};

export function getEnabledPlugins(plugins: Config["plugins"] | undefined): string[] {
  if (!plugins) return [];
  return plugins.enabled ?? [];
}

export function getDisabledPlugins(plugins: Config["plugins"] | undefined): string[] {
  if (!plugins) return [];
  return plugins.disabled ?? [];
}

export const Providers = Object.keys(Models).reduce((obj, key) => {
  obj[key] = key;
  return obj;
}, {}) as { [key in keyof typeof Models]: keyof typeof Models };
