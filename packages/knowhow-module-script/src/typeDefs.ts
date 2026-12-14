import { WORKER_HELPERS_TYPEDEFS } from "./workerHelpers";
import { PHONE_HELPERS_TYPEDEFS } from "./phoneHelpers";
import { Tool } from "@tyvm/knowhow/ts_build/src/clients";

/**
 * Sanitize a string for safe embedding inside a JSDoc /** ... *\/ comment.
 * - Strips `*\/` sequences (they would close the comment early)
 * - Trims to first line only (multi-line descriptions with code fences like
 *   ```typescript...``` contain their own `*\/` and corrupt the typedef)
 * - Escapes backticks (cosmetic — TS doesn't care, but avoids confusion)
 */
function sanitizeJsDoc(text: string): string {
  if (!text) return "";
  // Take only the first line of multi-line descriptions
  const firstLine = text.split("\n")[0].trim();
  // Remove anything that would close a JSDoc comment
  return firstLine.replace(/\*\//g, "* /").replace(/\/\*/g, "/ *");
}

/**
 * Converts a JSON Schema property definition to a TypeScript type string.
 * Mirrors the knowhow-web tool-script intellisense generator so scripts run in
 * the CLI sandbox get the SAME typing/autocomplete story as the web editor.
 */
function schemaTypeToTs(schema: any, indent = 0): string {
  if (!schema) return "any";
  const pad = "  ".repeat(indent);

  if (schema.type === "object" || schema.properties) {
    const props = schema.properties || {};
    const required: string[] = schema.required || [];
    const lines = Object.entries(props).map(([key, val]) => {
      const optional = required.includes(key) ? "" : "?";
      return `${pad}  /** ${
        (val as any).description || key
      } */\n${pad}  ${key}${optional}: ${schemaTypeToTs(val, indent + 1)};`;
    });
    return lines.length > 0
      ? `{\n${lines.join("\n")}\n${pad}}`
      : "Record<string, any>";
  }

  switch (schema.type) {
    case "string":
      return schema.enum
        ? schema.enum.map((v: string) => `"${v}"`).join(" | ")
        : "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "array": {
      const itemType = schema.items ? schemaTypeToTs(schema.items, indent) : "any";
      return `${itemType}[]`;
    }
    case "null":
      return "null";
    default:
      if (schema.anyOf || schema.oneOf) {
        const variants = (schema.anyOf || schema.oneOf).map((s: any) =>
          schemaTypeToTs(s, indent)
        );
        return variants.join(" | ");
      }
      return "any";
  }
}

/** Strip the mcp_N_ prefix from a tool name to get just the suffix. */
function stripMcpPrefix(name: string): string {
  return name.replace(/^mcp_\d+_/, "");
}

/** Turn a tool name into a valid JS identifier for interface/global names. */
function toolNameToJsId(name: string): string {
  return name.replace(/[^a-zA-Z0-9_$]/g, "_");
}

/** Whether a name is a valid bare JS identifier (so it can be a global fn). */
function isValidIdentifier(name: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name);
}

// Globals the sandbox reserves — never generate a tool global that shadows them.
const RESERVED_GLOBALS = new Set([
  "callTool",
  "llm",
  "decide",
  "noul",
  "choice",
  "score",
  "agent",
  "sleep",
  "createArtifact",
  "getQuotaUsage",
  "console",
  "globalThis",
  "executeScript",
  "scriptArgs",
  "emit",
  "waitForMessage",
  "onMessage",
  "offMessage",
  "isCancelled",
  "untilCancelled",
  "scriptState",
  "runInfo",
  "setState",
  "checkpoint",
  "workers",
  "phone",
  "remoteAgent",
  "tools",
]);

/**
 * Generate a TypeScript declaration string for the executeScript sandbox.
 *
 * Provides:
 *  - a `KnowhowTools` namespace with a typed `<Tool>Args` interface per tool
 *  - `callTool` overloads (typed args by literal tool name) + a fallback
 *  - a top-level typed global function per tool (the generic function resolver:
 *    `textSearch({...})` === `callTool('textSearch', {...})`)
 *  - the built-in sandbox globals: llm, agent, sleep, createArtifact,
 *    getQuotaUsage, console
 */
export function generateScriptTypeDefs(tools: Tool[]): string {
  const lines: string[] = [];

  lines.push("// Auto-generated KnowHow executeScript sandbox declarations.");
  lines.push("// These globals are injected by the runtime — do NOT import them.");
  lines.push("");
  // Use pure ambient declarations (no export/import = no module wrapper needed).
  // This matches Monaco's addExtraLib approach and avoids declare global quirks.
  lines.push("declare namespace KnowhowTools {");

  const seenIface = new Set<string>();
  for (const tool of tools) {
    const fn = tool.function;
    if (!fn?.name) continue;
    const shortName = stripMcpPrefix(fn.name);
    const ifaceName = toolNameToJsId(shortName);
    if (seenIface.has(ifaceName)) continue;
    seenIface.add(ifaceName);

    const params: any = fn.parameters;
    if (
      params?.type === "object" &&
      params.properties &&
      Object.keys(params.properties).length > 0
    ) {
      const required: string[] = params.required || [];
      lines.push(`  /** ${sanitizeJsDoc(fn.description || shortName)} */`);
      lines.push(`  interface ${ifaceName}Args {`);
      for (const [propName, propSchema] of Object.entries(
        params.properties as Record<string, any>
      )) {
        const optional = required.includes(propName) ? "" : "?";
        if (propSchema.description) {
          lines.push(`    /** ${sanitizeJsDoc(propSchema.description)} */`);
        }
        lines.push(`    ${propName}${optional}: ${schemaTypeToTs(propSchema, 2)};`);
      }
      lines.push(`  }`);
    } else {
      lines.push(`  /** ${sanitizeJsDoc(fn.description || shortName)} */`);
      lines.push(`  type ${ifaceName}Args = Record<string, any>;`);
    }
  }

  lines.push("}");
  lines.push("");

  // callTool overloads
  const seenOverloads = new Set<string>();
  for (const tool of tools) {
    const fn = tool.function;
    if (!fn?.name) continue;
    const rawName = fn.name;
    const shortName = stripMcpPrefix(rawName);
    const ifaceName = toolNameToJsId(shortName);

    if (!seenOverloads.has(shortName)) {
      seenOverloads.add(shortName);
      if (fn.description) lines.push(`/** ${sanitizeJsDoc(fn.description)} */`);
      lines.push(
        `declare function callTool(toolName: "${shortName}", args?: KnowhowTools.${ifaceName}Args): Promise<any>;`
      );
    }
    if (rawName !== shortName && !seenOverloads.has(rawName)) {
      seenOverloads.add(rawName);
      lines.push(
        `declare function callTool(toolName: "${rawName}", args?: KnowhowTools.${ifaceName}Args): Promise<any>;`
      );
    }
  }
  lines.push("/** Call any tool by name with arbitrary arguments. */");
  lines.push(
    "declare function callTool(toolName: string, args?: Record<string, any>): Promise<any>;"
  );
  lines.push("");
  lines.push(
    "/** Every registered tool by exact name (also names that are not valid identifiers, e.g. MCP `server.tool`). */"
  );
  lines.push(
    "declare const tools: Readonly<Record<string, (args?: Record<string, any>) => Promise<any>>>;"
  );
  lines.push("");

  // Per-tool top-level global (generic function resolver). e.g. textSearch({...})
  const seenGlobals = new Set<string>();
  for (const tool of tools) {
    const fn = tool.function;
    if (!fn?.name) continue;
    const shortName = stripMcpPrefix(fn.name);
    if (!isValidIdentifier(shortName)) continue;
    if (RESERVED_GLOBALS.has(shortName)) continue;
    if (seenGlobals.has(shortName)) continue;
    seenGlobals.add(shortName);
    const ifaceName = toolNameToJsId(shortName);
    if (fn.description) lines.push(`/** ${sanitizeJsDoc(fn.description)} */`);
    lines.push(
      `declare function ${shortName}(args?: KnowhowTools.${ifaceName}Args): Promise<any>;`
    );
  }
  lines.push("");

  // Built-in sandbox globals
  lines.push("declare interface LlmMessage { role: string; content: string; }");
  lines.push("declare interface LlmOptions { model?: string; maxTokens?: number; temperature?: number; }");
  lines.push("/** Run a single stateless LLM completion. */");
  lines.push(
    "declare function llm(messages: LlmMessage[], options?: LlmOptions): Promise<any>;"
  );
  lines.push("type DecisionContent = string | number | boolean | null | DecisionContent[] | { [key: string]: DecisionContent };");
  lines.push('interface NoulQuestion { type: "noul"; instructions: DecisionContent; criteria?: { true?: DecisionContent; false?: DecisionContent }; }');
  lines.push('interface ChoiceQuestion { type: "choice"; instructions: DecisionContent; criteria: Record<string, DecisionContent>; }');
  lines.push('interface ScoreQuestion { type: "score"; instructions: DecisionContent; criteria: DecisionContent[]; }');
  lines.push("type DecisionQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion;");
  lines.push('interface NoulAnswer { type: "noul"; noul: number; }');
  lines.push('interface ChoiceAnswer { type: "choice"; choice: string; probabilities: Record<string, number>; confidence: number; }');
  lines.push('interface ScoreAnswer { type: "score"; score: number; legend: Record<string, string>; probabilities: Record<string, number>; confidence: number; }');
  lines.push("type DecisionAnswer = NoulAnswer | ChoiceAnswer | ScoreAnswer;");
  lines.push("interface DecisionResponse { model: string; answers: Record<string, DecisionAnswer>; usage: { input_tokens: number; output_tokens: number }; }");
  lines.push("type DecisionCallOptions = { provider?: string; model?: string };");
  lines.push("/** Evaluate named typed questions with a decision model. provider defaults to \"jev\"; use { provider: \"google\" } for gemini-decision-1. */");
  lines.push('declare function decide(state: DecisionContent, questions: Record<string, DecisionQuestion>, options?: DecisionCallOptions): Promise<DecisionResponse>;');
  lines.push("/** Ask a yes/no question and return its probability answer. */");
  lines.push('declare function noul(state: DecisionContent, instructions: DecisionContent, criteria?: NoulQuestion["criteria"], options?: DecisionCallOptions): Promise<NoulAnswer>;');
  lines.push("/** Choose one option and return the choice and probability distribution. */");
  lines.push('declare function choice(state: DecisionContent, instructions: DecisionContent, criteria: ChoiceQuestion["criteria"], options?: DecisionCallOptions): Promise<ChoiceAnswer>;');
  lines.push("/** Score state against an ordered rubric. */");
  lines.push('declare function score(state: DecisionContent, instructions: DecisionContent, criteria: ScoreQuestion["criteria"], options?: DecisionCallOptions): Promise<ScoreAnswer>;');
  lines.push(
    "/** Run another registered agent as a node and get its final answer string. */"
  );
  lines.push("declare function agent(agentName: string, query: string): Promise<string>;");
  lines.push("/** Pause execution (max 2000ms). */");
  lines.push("declare function sleep(ms: number): Promise<void>;");
  lines.push(
    '/** Create a downloadable artifact. */'
  );
  lines.push(
    'declare function createArtifact(name: string, content: string, type?: "text" | "json" | "csv" | "html" | "markdown"): Promise<any>;'
  );
  lines.push("/** Get current resource quota usage. */");
  lines.push("declare function getQuotaUsage(): any;");
  lines.push("/** JSON arguments supplied when the script was started. */");
  lines.push("declare const scriptArgs: Readonly<Record<string, any>>;");
  lines.push("declare const console: {");
  lines.push("  log(...args: any[]): void;");
  lines.push("  info(...args: any[]): void;");
  lines.push("  warn(...args: any[]): void;");
  lines.push("  error(...args: any[]): void;");
  lines.push("};");
  lines.push("");

  // Async script messaging globals (only available in startScript async runs)
  lines.push("declare interface ScriptInboundMessage {");
  lines.push("  id: string;");
  lines.push("  sequence: number;");
  lines.push("  timestamp: string;");
  lines.push("  type: string;");
  lines.push("  data: any;");
  lines.push("  correlationId?: string;");
  lines.push("}");
  lines.push("declare interface WaitForMessageOptions { type?: string; afterSequence?: number; timeoutMs?: number; }");
  lines.push("declare interface OnMessageOptions { type?: string; }");
  lines.push("/** Emit a named event visible to the outer agent via getScriptEvents / waitForScriptEvents.\n * For /workflow graphs, emit workflow_announce once with stages and links, then use\n * phase_started, workflow_status, phase_completed/phase_failed, and workflow_completed.\n * Phase events should contain { phase: stageId, message, taskId? }. */");
  lines.push("declare function emit(type: string, data?: any): Promise<void>;");
  lines.push("/** Block until a matching inbound message arrives (sent via sendScriptMessage). Returns null on timeout or run end. */");
  lines.push("declare function waitForMessage(options?: WaitForMessageOptions): Promise<ScriptInboundMessage | null>;");
  lines.push("/** Register a handler loop for inbound messages. Returns a serializable subscription id. */");
  lines.push("declare function onMessage(handler: (msg: ScriptInboundMessage) => Promise<void> | void, options?: OnMessageOptions): number;");
  lines.push("/** Stop an inbound-message subscription. */");
  lines.push("declare function offMessage(subscriptionId: number): boolean;");
  lines.push("/** Returns true if the outer agent has requested cancellation. */");
  lines.push("declare function isCancelled(): Promise<boolean>;");
  lines.push("/** Resolves when the outer agent sends a cancel request. */");
  lines.push("declare function untilCancelled(): Promise<void>;");
  lines.push("");

  // Resumable runs
  lines.push("/** State persisted by setState(). {} on a fresh run; the last saved value when the run is resumed.\n * Resumable scripts destructure their progress from it: const { cursor = 0 } = scriptState; */");
  lines.push("declare const scriptState: Readonly<Record<string, any>>;");
  lines.push("/** Identity of this run. resumed is true when this attempt was started by a resume. */");
  lines.push("declare const runInfo: Readonly<{ runId?: string; name?: string | null; resumed: boolean; resumeCount: number }>;");
  lines.push("/** Persist resumable progress (shallow merge, or replace with { replace: true }). Resolves with the new state once it is saved. */");
  lines.push("declare function setState(patch: Record<string, any>, options?: { replace?: boolean }): Promise<Record<string, any>>;");
  lines.push("/** Safe point: resolves immediately when running, waits while the run is paused, throws if it was cancelled. */");
  lines.push("declare function checkpoint(): Promise<void>;");
  lines.push("");

  // Remote worker helpers
  lines.push(...WORKER_HELPERS_TYPEDEFS);
  lines.push(...PHONE_HELPERS_TYPEDEFS);
  lines.push("");

  return lines.join("\n");
}
