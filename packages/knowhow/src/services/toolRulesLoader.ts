import fs from "fs";
import os from "os";
import path from "path";
import { compileToolRules, CompiledToolRules, ToolRuleEvaluator } from "./toolRules";
import type { ToolsService } from "./Tools";

/** File name of a tool rules document inside a `.knowhow` directory (repo and personal layers). */
export const TOOL_RULES_FILE = "tool-policies.json";

export type ToolRulesLayerName = "repo" | "personal";

export interface ToolRulesLoadOptions {
  /** Project root containing `.knowhow/` (default: process.cwd()). */
  cwd?: string;
  /** Home directory holding the personal `.knowhow/` (default: os.homedir()). */
  home?: string;
  /**
   * User-owned opt-in (from ~/.knowhow/knowhow.json, never the repo config):
   * let the repo file select registered extension evaluators. Default false.
   */
  allowRepoExtensionEvaluators?: boolean;
}

const ID_PREFIX = "tool-rules:";
export const TOOL_RULES_LOAD_ERROR = "Tool policy could not be loaded";

/** Rules that deny every call; installed when a layer fails to load. */
const denyAllRules = new WeakSet<object>();

function denyAll(): CompiledToolRules {
  const deny = async () => {
    throw new Error(TOOL_RULES_LOAD_ERROR);
  };
  const rules = {
    applies: () => true,
    run: deny,
    runMcp: deny,
  } as CompiledToolRules;
  denyAllRules.add(rules);
  return rules;
}

/** Read the user-owned opt-in from ~/.knowhow/knowhow.json (never the repo). */
export function readToolRulesOptIn(home = os.homedir()): boolean {
  try {
    const cfg = JSON.parse(
      fs.readFileSync(path.join(home, ".knowhow", "knowhow.json"), "utf8")
    );
    return cfg?.toolRules?.allowRepoExtensionEvaluators === true;
  } catch {
    return false;
  }
}

/**
 * Load one layer. Only a genuinely absent file (lstat ENOENT) is "no layer".
 * Everything else — dangling symlink, ENOTDIR, unreadable, bad JSON, invalid
 * document, unsupported evaluator — yields deny-all rules.
 */
export function loadToolRulesLayer(
  file: string,
  evaluators: ReadonlyMap<string, ToolRuleEvaluator>
): CompiledToolRules | undefined {
  try {
    fs.lstatSync(file);
  } catch (e: any) {
    return e?.code === "ENOENT" ? undefined : denyAll();
  }
  try {
    return compileToolRules(
      JSON.parse(fs.readFileSync(file, "utf8")),
      evaluators
    );
  } catch {
    return denyAll();
  }
}

/** The repo layer file for one directory: `<dir>/.knowhow/tool-policies.json`. */
export function repoRulesFile(dir: string): string {
  return path.join(dir, ".knowhow", TOOL_RULES_FILE);
}

/**
 * Directories whose repo rules file (see repoRulesFile) form the repo layer: from
 * `cwd` up to and including the nearest git root. Without a git root, `cwd`
 * only. Rules can only restrict, so every ancestor file applies.
 */
export function findRepoRuleDirs(cwd: string, home: string): string[] {
  const dirs: string[] = [];
  let dir = path.resolve(cwd);
  for (;;) {
    dirs.push(dir);
    if (fs.existsSync(path.join(dir, ".git"))) return dirs.filter((d) => d !== path.resolve(home));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [path.resolve(cwd)].filter((d) => d !== path.resolve(home));
}

export interface LoadedToolRules {
  layer: ToolRulesLayerName;
  id: string;
  file: string;
  rules: CompiledToolRules;
  failed: boolean;
}

/**
 * Load the repo and personal layers and register them on `tools`. Layers are
 * independent; both must allow a call. Trust model: the personal file may use
 * any evaluator registered on `tools`; the repo file may only use the built-in
 * `cel` unless the user opted in via personal config.
 */
export function loadAndRegisterToolRules(
  tools: ToolsService,
  options: ToolRulesLoadOptions = {}
): LoadedToolRules[] {
  const cwd = options.cwd ?? process.cwd();
  const home = options.home ?? os.homedir();
  const optIn =
    options.allowRepoExtensionEvaluators ?? readToolRulesOptIn(home);
  const trusted = tools.getToolRuleEvaluators();
  // Drop layers from a previous load so reloads never leave stale rules.
  for (const id of tools.getToolRulesIds()) {
    if (id.startsWith(ID_PREFIX)) tools.removeToolRules(id);
  }
  const personalFile = path.join(home, ".knowhow", TOOL_RULES_FILE);
  const layers: [ToolRulesLayerName, string, ReadonlyMap<string, ToolRuleEvaluator>][] = [
    ...findRepoRuleDirs(cwd, home).map(
      (dir): [ToolRulesLayerName, string, ReadonlyMap<string, ToolRuleEvaluator>] => [
        "repo",
        repoRulesFile(dir),
        optIn ? trusted : new Map<string, ToolRuleEvaluator>(),
      ]
    ),
    ["personal", personalFile, trusted],
  ];
  const loaded: LoadedToolRules[] = [];
  const personalReal = safeRealpath(personalFile);
  let n = 0;
  for (const [layer, file, evaluators] of layers) {
    // A repo path that resolves to the personal file is the personal layer
    // (loaded once, with personal trust); it never disables the personal layer.
    if (layer === "repo" && safeRealpath(file) === personalReal) continue;
    const rules = loadToolRulesLayer(file, evaluators);
    if (!rules) continue;
    const id = layer === "repo" ? `${ID_PREFIX}repo:${n++}` : `${ID_PREFIX}personal`;
    tools.registerToolRules(id, rules);
    loaded.push({ layer, id, file, rules, failed: denyAllRules.has(rules) });
  }
  return loaded;
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}
