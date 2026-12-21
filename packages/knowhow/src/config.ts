import * as fs from "fs";
import { enforceKnowhowSecretFiles } from "./services/secrets/tokenFiles";
import * as path from "path";
import * as os from "os";
import gitignoreToGlob from "gitignore-to-glob";
import { Prompts } from "./prompts";
import { promisify } from "util";
import {
  Config,
  SourceRef,
  GenerationSource,
  EmbedSource,
  Language,
  AssistantConfig,
  Models,
  EmbeddingModels,
} from "./types";
import { mkdir, writeFile, readFile, fileExists } from "./utils";
import { applyMigrations } from "./migrations";
import {
  findLiteralSecrets,
  describeFindings,
} from "./services/secrets/migrateConfigSecrets";
import {
  PLAYWRIGHT_MCP_PACKAGE,
  PLAYWRIGHT_MCP_VERSION,
  warnUnpinnedMcpPackages,
} from "./mcpSecurity";

export const defaultConfig = {
  promptsDir: ".knowhow/prompts",
  modules: [],
  plugins: {
    enabled: [
      "embeddings",
      "language",
      "git",
      "vim",
      "github",
      "asana",
      "jira",
      "linear",
      "download",
      "figma",
      "url",
      "tmux",
      "agents-md",
      "exec",
    ],
    disabled: [],
  },
  lintCommands: {
    js: "eslint",
    ts: "tslint",
  },
  sources: [
    {
      input: "src/**/*.mdx",
      output: ".knowhow/docs/",
      prompt: "BasicCodeDocumenter",
    },
    {
      input: ".knowhow/docs/**/*.mdx",
      output: ".knowhow/docs/README.mdx",
      prompt: "BasicProjectDocumenter",
    },
  ],
  embedSources: [
    {
      input: ".knowhow/docs/**/*.mdx",
      output: ".knowhow/embeddings/docs.json",
      prompt: "BasicEmbeddingExplainer",
      chunkSize: 2000,
    },
    {
      input: "src/**/*.ts",
      output: ".knowhow/embeddings/code.json",
      chunkSize: 2000,
    },
  ],
  embeddingModel: EmbeddingModels.openai.EmbeddingSmall3,

  agents: [
    {
      name: "Example agent",
      description:
        "You can define agents in the config. They will have access to all tools.",
      instructions: "Reply to the user saying 'Hello, world!'",
      model: "gpt-5.4-nano",
      provider: "openai",
    },
  ],
  mcps: [
    {
      name: "browser",
      command: "npx",
      // CLI-2: pinned to an exact version (never @latest) and opt-in. Connect on
      // demand with the connectMcpServer tool, or set "autoConnect": true.
      args: [
        "-y",
        `${PLAYWRIGHT_MCP_PACKAGE}@${PLAYWRIGHT_MCP_VERSION}`,
        "--browser",
        "chrome",
      ],
      autoConnect: false,
    },
  ],

  modelProviders: [
    { provider: "openai", envKey: "OPENAI_API_KEY" },
    { provider: "anthropic", envKey: "ANTHROPIC_API_KEY" },
    { provider: "google", envKey: "GEMINI_API_KEY" },
    { provider: "xai", envKey: "XAI_API_KEY" },
    { provider: "jev", envKey: "TYPESAFE_API_KEY" },
    { provider: "knowhow" },
    { provider: "lms", url: "http://localhost:1234" },
  ],

  ycmd: {
    enabled: false,
    installPath: undefined, // Will default to ~/.knowhow/ycmd
    port: 0, // 0 for auto-assign
    logLevel: "info",
    completionTimeout: 5000,
  },

  worker: {
    tunnel: {
      enabled: false,
      allowedPorts: [],
    },
  },

  activeRemote: "origin",
  remotes: {
    origin: {
      name: "origin",
      apiUrl: "https://api.knowhow.tyvm.ai",
      jwtRef: "vault://knowhow/JWT_ORIGIN",
    },
  },

  syncRemote: false,
} as Config;

const defaultLanguage = {
  "knowhow config": {
    events: [],
    sources: [
      {
        kind: "file",
        data: [".knowhow/knowhow.json"],
      },
    ],
  },
} as Language;

const globalTemplateFolders = ["prompts", "docs", "embeddings"];
const globalTemplateFiles = {
  "knowhow.json": JSON.stringify(defaultConfig, null, 2),
  "language.json": JSON.stringify(defaultLanguage, null, 2),
  ".ignore": "",
  ".hashes.json": "{}",
};

for (const prompt of Prompts) {
  const promptName = Object.keys(prompt)[0];
  const fileName = "prompts/" + promptName + ".mdx";
  globalTemplateFiles[fileName] = prompt[promptName];
}

function getGlobalConfigDir() {
  return path.join(os.homedir(), ".knowhow");
}

async function ensureGlobalConfigDir() {
  const globalConfigDir = getGlobalConfigDir();
  await mkdir(globalConfigDir, { recursive: true });

  for (const folder of globalTemplateFolders) {
    const folderPath = path.join(globalConfigDir, folder);
    await mkdir(folderPath, { recursive: true });
    fs.chmodSync(folderPath, 0o744);
  }

  for (const file of Object.keys(globalTemplateFiles)) {
    const filePath = path.join(globalConfigDir, file);
    if (!fs.existsSync(filePath)) {
      await writeFile(filePath, globalTemplateFiles[file]);
      fs.chmodSync(filePath, 0o600);
    }
  }
  return globalConfigDir;
}

export async function init() {
  console.log("Initializing global knowhow config at ~/.knowhow");
  const globalConfigDir = await ensureGlobalConfigDir();

  // Ensure the script module is registered in the global config so that
  // `knowhow script` and the `executeScript` tool are available everywhere.
  const SCRIPT_MODULE = "@tyvm/knowhow-module-script";
  const globalConfigPath = path.join(globalConfigDir, "knowhow.json");
  try {
    const rawGlobal = fs.existsSync(globalConfigPath)
      ? fs.readFileSync(globalConfigPath, "utf8")
      : JSON.stringify(defaultConfig, null, 2);
    const globalConf = JSON.parse(rawGlobal) as Config;
    if (!globalConf.modules) {
      globalConf.modules = [];
    }
    if (!globalConf.modules.includes(SCRIPT_MODULE)) {
      globalConf.modules.push(SCRIPT_MODULE);
      fs.writeFileSync(globalConfigPath, JSON.stringify(globalConf, null, 2));
      console.log(`✅ Added ${SCRIPT_MODULE} to ~/.knowhow/knowhow.json modules`);
    }
  } catch (e) {
    console.warn(`⚠ Could not update global config to add script module:`, e);
  }

  // create the folder structure
  console.log("Initializing local knowhow config at ./.knowhow");
  await mkdir(".knowhow", { recursive: true });
  for (const folder of globalTemplateFolders) {
    await mkdir(path.join(".knowhow", folder), { recursive: true });
  }

  // Copy the template prompts
  await copyTemplates(globalConfigDir);
}

export async function getLanguageConfig() {
  try {
    if (!fs.existsSync(".knowhow/language.json")) {
      return {} as Language;
    }

    const language = JSON.parse(
      await readFile(".knowhow/language.json", "utf8")
    );
    return language as Language;
  } catch (e) {
    console.warn("Error reading .knowhow/language.json:", e);
    return {} as Language;
  }
}

export async function updateLanguageConfig(language: Language) {
  await writeFile(".knowhow/language.json", JSON.stringify(language, null, 2));
}

/**
 * Write a config file readable only by the owner (CLI-5). Configs can hold
 * credentials (MCP env, tokens), so both the file and its `.bak` copy are 0600.
 * `mode` only applies when a file is created, so chmod explicitly as well.
 */
export async function writeConfigFileSecure(filePath: string, config: unknown) {
  // e.g. `knowhow login` in a directory that never ran `knowhow init`: create .knowhow/ instead of failing ENOENT.
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath)) {
    const bak = filePath + ".bak";
    await fs.promises.copyFile(filePath, bak);
    await chmodQuiet(bak);
  }
  await writeFile(filePath, JSON.stringify(config, null, 2), { mode: 0o600 });
  await chmodQuiet(filePath);
}

async function chmodQuiet(filePath: string) {
  if (process.platform === "win32") return;
  try {
    await fs.promises.chmod(filePath, 0o600);
  } catch {
    // best effort
  }
}

export async function updateConfig(config: Config) {
  if (!config || typeof config !== "object") {
    throw new Error("Invalid config object");
  }

  await writeConfigFileSecure(".knowhow/knowhow.json", {
    ...config,
    sources: restoreSourceRefs(config.sources),
    embedSources: restoreSourceRefs(config.embedSources),
  });
}

async function copyTemplates(globalConfigDir: string) {
  for (const folder of globalTemplateFolders) {
    const src = path.join(globalConfigDir, folder);
    const dest = path.join(".knowhow", folder);
    // Copy all the template folders, skipping files that already exist
    await fs.promises.cp(src, dest, {
      recursive: true,
      filter: (source, destination) => {
        return fs.existsSync(dest) ? false : true;
      },
    });
  }

  // Copy the template files, skipping files that already exist
  for (const file of Object.keys(globalTemplateFiles)) {
    const src = path.join(globalConfigDir, file);
    const dest = path.join(".knowhow", file);
    if (!fs.existsSync(dest)) {
      await fs.promises.copyFile(src, dest);
    }
  }
}

export function getConfigSync() {
  try {
    const config = JSON.parse(
      fs.readFileSync(".knowhow/knowhow.json", "utf8").toString()
    );
    return config as Config;
  } catch (e) {
    return {} as Config;
  }
}

let loggedWarning = false;
const warnedLiteralSecrets = new Set<string>();

/**
 * Warn (stderr, once per config file per process) when a config holds literal
 * credentials. Lists entry paths only - never values (CLI-5).
 */
export function warnLiteralSecrets(config: any, label: string): string[] {
  if (process.env.KNOWHOW_SUPPRESS_SECRET_WARNING === "1") return [];
  const sub = process.argv[2];
  if (sub === "secrets" || sub === "config") return [];
  if (warnedLiteralSecrets.has(label)) return [];
  let paths: string[] = [];
  try {
    paths = describeFindings(findLiteralSecrets(config, { includeModelProviders: true }));
  } catch {
    return [];
  }
  if (paths.length === 0) return [];
  warnedLiteralSecrets.add(label);
  console.warn(
    `⚠️  ${label} contains ${paths.length} literal credential(s): ${paths.join(", ")}. ` +
      `Move them to secret references with \`knowhow config migrate-secrets\` (dry run; add --apply to write). ` +
      `Silence with KNOWHOW_SUPPRESS_SECRET_WARNING=1.`
  );
  return paths;
}

/** Test helper. */
export function _resetLiteralSecretWarnings() {
  warnedLiteralSecrets.clear();
}
/**
 * Checks whether an item in a sources/embedSources array is a SourceRef
 * (i.e. `{ from: "..." }`) rather than a real source entry.
 */
function isSourceRef(item: unknown): item is SourceRef {
  return (
    typeof item === "object" &&
    item !== null &&
    "from" in item &&
    typeof (item as any).from === "string"
  );
}

// Track expansions on the array so a shallow config copy keeps its refs.
// Snapshot at load time: the external file may change before the next save.
type Expansion = {
  ref: SourceRef;
  start: number;
  count: number;
  snapshot: string;
};
const expansions = new WeakMap<unknown[], Expansion[]>();

function restoreSourceRefs(items: unknown[] | undefined) {
  const refs = items && expansions.get(items);
  if (!items || !refs) return items;

  const result = items.slice();
  // Work backwards to keep offsets stable, including consecutive empty refs.
  for (let i = refs.length - 1; i >= 0; i--) {
    const { ref, start, count, snapshot } = refs[i];
    // Never discard edits to expanded entries or write into external files.
    if (JSON.stringify(items.slice(start, start + count)) === snapshot) {
      result.splice(start, count, ref);
    }
  }
  return result;
}

/**
 * Resolves `{ from: "./path/to/file.json" }` entries in `sources` and
 * `embedSources` arrays. Each referenced file must contain a JSON array of
 * source entries. Paths are resolved relative to `.knowhow/`.
 */
function resolveSourceRefs<T>(
  items: (T | SourceRef)[] | undefined,
  label: string
): T[] {
  if (!items) return [];
  const resolved: T[] = [];
  for (const item of items) {
    if (isSourceRef(item)) {
      const start = resolved.length;
      const refPath = path.resolve(".knowhow", item.from);
      try {
        const raw = fs.readFileSync(refPath, "utf8");
        const arr = JSON.parse(raw);
        if (!Array.isArray(arr)) {
          console.warn(`⚠️  ${label} ref "${item.from}" did not contain a JSON array — skipping.`);
          continue;
        }
        resolved.push(...(arr as T[]));
      } catch (e) {
        console.warn(`⚠️  Could not load ${label} ref "${item.from}": ${(e as Error).message}`);
      } finally {
        // Missing, invalid and empty files still need their original ref.
        const refs = expansions.get(resolved) ?? [];
        refs.push({
          ref: item, start, count: resolved.length - start, snapshot: JSON.stringify(resolved.slice(start)),
        });
        expansions.set(resolved, refs);
      }
    } else {
      resolved.push(item as T);
    }
  }
  return resolved;
}

export async function getConfig() {
  if (!fs.existsSync(".knowhow/knowhow.json")) {
    if (!loggedWarning) {
      loggedWarning = true;
      const warnNeeds = process.env.KNOWHOW_WARN_NEEDS ?? "";
      const shouldWarn = warnNeeds.split(",").includes("config");
      if (shouldWarn && !process.argv.includes("init")) {
        console.warn(
          "KnowHow config file not found. Please run `knowhow init` to create it."
        );
      }
    }
    return {} as Config;
  }
  try {
    const config = await readFile(".knowhow/knowhow.json", "utf8");
    const parsedConfig = JSON.parse(config);
    // Resolve any { from: "..." } SourceRef entries in sources / embedSources
    parsedConfig.sources = resolveSourceRefs<GenerationSource>(parsedConfig.sources, "sources");
    parsedConfig.embedSources = resolveSourceRefs<EmbedSource>(parsedConfig.embedSources, "embedSources");
    warnUnpinnedMcpPackages(parsedConfig.mcps, ".knowhow/knowhow.json");
    warnLiteralSecrets(parsedConfig, ".knowhow/knowhow.json");
    // CLI-5: keep login/token files in .knowhow owner-only (no-op on win32)
    enforceKnowhowSecretFiles(".knowhow");
    return parsedConfig as Config;
  } catch (error) {
    console.error("Error reading .knowhow/knowhow.json:", error);
    throw new Error("Failed to load KnowHow configuration.");
  }
}

export async function getGlobalConfig(): Promise<Config> {
  const globalConfigDir = getGlobalConfigDir();
  const globalConfigPath = path.join(globalConfigDir, "knowhow.json");
  if (!fs.existsSync(globalConfigPath)) {
    return {} as Config;
  }
  try {
    const config = await readFile(globalConfigPath, "utf8");
    const parsed = JSON.parse(config) as Config;
    warnUnpinnedMcpPackages(parsed.mcps, "~/.knowhow/knowhow.json");
    warnLiteralSecrets(parsed, "~/.knowhow/knowhow.json");
    return parsed;
  } catch (error) {
    console.warn("Failed to load global knowhow config:", error);
    return {} as Config;
  }
}

export async function updateGlobalConfig(config: Config) {
  if (!config || typeof config !== "object") {
    throw new Error("Invalid config object");
  }

  const globalConfigDir = getGlobalConfigDir();
  await mkdir(globalConfigDir, { recursive: true });
  const globalConfigPath = path.join(globalConfigDir, "knowhow.json");

  await writeConfigFileSecure(globalConfigPath, config);
}

export async function migrateConfig() {
  // Apply migrations, used to keep config structure up to date.
  if (!fs.existsSync(".knowhow/knowhow.json")) {
    // no config to migrate
    return;
  }
  const parsedConfig = await getConfig();
  const { modified, config: migratedConfig } = applyMigrations(parsedConfig);

  // After migrations, check if any plugins from defaultConfig are missing
  let configModified = modified;
  if (migratedConfig.plugins) {
    const enabled = migratedConfig.plugins.enabled || [];
    const disabled = migratedConfig.plugins.disabled || [];
    const missingPlugins = defaultConfig.plugins.enabled.filter(
      (plugin) => !enabled.includes(plugin) && !disabled.includes(plugin)
    );

    if (missingPlugins.length > 0) {
      console.log(
        `Adding missing plugins to enabled list: ${missingPlugins.join(", ")}`
      );
      migratedConfig.plugins.enabled = [...enabled, ...missingPlugins];
      configModified = true;
    }
  }

  // If migrations were applied, save the updated config
  if (configModified) {
    await updateConfig(migratedConfig);
  }
}

export async function loadPrompt(promptName: string) {
  const config = await getConfig();
  if (!promptName) {
    return "";
  }

  const promptsDir = config.promptsDir || ".knowhow/prompts";

  // Try to find the prompt as a file in promptsDir (with .mdx extension)
  const promptFilePath = path.join(promptsDir, `${promptName}.mdx`);
  if (fs.existsSync(promptFilePath)) {
    const prompt = await readFile(promptFilePath, "utf8");
    return ensureTextPlaceholder(prompt);
  }

  // Try as a direct file path (in case promptName is a path or has its own extension)
  if (fs.existsSync(promptName)) {
    const prompt = await readFile(promptName, "utf8");
    return ensureTextPlaceholder(prompt);
  }

  // Otherwise treat promptName itself as the prompt string
  return ensureTextPlaceholder(promptName);
}

/**
 * Ensures that the prompt contains a {text} placeholder.
 * If it doesn't, appends \n\n{text} to the end so that
 * the input text is included when the prompt is rendered.
 */
function ensureTextPlaceholder(prompt: string): string {
  if (!prompt.includes("{text}")) {
    return `${prompt}\n\n{text}`;
  }
  return prompt;
}

export async function getIgnorePattern() {
  const ignoreList = new Array<string>();
  const gitIgnore = await fileExists(".gitignore");
  if (gitIgnore) {
    ignoreList.push(...gitignoreToGlob(".gitignore"));
  }
  const knowhowIgnore = await fileExists(".knowhow/.ignore");
  if (knowhowIgnore) {
    ignoreList.push(...gitignoreToGlob(".knowhow/.ignore"));
  }
  return ignoreList.map((pattern) => pattern.replace("!", "./"));
}
