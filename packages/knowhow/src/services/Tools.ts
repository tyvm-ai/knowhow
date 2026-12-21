import { ChatCompletionTool } from "openai/resources/chat";
import { TraceAll } from "../util/Trace";
import { replaceEscapedNewLines, restoreEscapedNewLines } from "../utils";
import { includedTools } from "../agents/tools/list";
import { AgentService } from "./AgentService";
import { EventService } from "./EventService";
import { AIClient } from "../clients";
import { Tool, ToolCall } from "../clients/types";
import {
  ToolOverrideRegistration,
  ToolWrapperRegistration,
  ToolOverrideFunction,
  ToolWrapper,
  createPatternMatcher,
} from "./types";
import { PluginService } from "../plugins/plugins";
import { McpService } from "./Mcp";
import { BehaviorsService } from "./BehaviorsService";
import { SecretRedactor, getDefaultRedactor } from "./secrets/Redactor";
import {
  ToolPolicy,
  PolicyVerdict,
  EvaluateOptions,
  ToolPolicyDeniedError,
  evaluatePolicy,
  normalizeArgs,
  getActiveToolPolicy,
  assertValidPolicy,
  defaultResolveToolName,
} from "./toolPolicy";
import type { CompiledToolRules, ToolRuleEvaluator } from "./toolRules";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  assertToolAllowedByActiveAllowlist,
  getActiveToolAllowlists,
} from "./toolAllowlist";

/** A registered policy: a declarative ToolPolicy or a custom check. */
export type ToolPolicyCheck = (
  toolName: string,
  namedArgs: { [k: string]: any },
  tool: Tool | undefined
) => PolicyVerdict | boolean;

export interface ToolPolicyRegistration {
  id: string;
  check: ToolPolicyCheck;
}

/** A registered set of compiled tool rules (see ./toolRules.ts). */
export interface ToolRulesRegistration {
  id: string;
  rules: CompiledToolRules;
}

/**
 * Serializable per-call context handed to tool rules as `context`. Set by
 * callTool; never contains the caller object or other non-cloneable values.
 */
const toolRuleContextStorage = new AsyncLocalStorage<Record<string, unknown>>();

/** Name reserved for the built-in CEL evaluator. */
export const BUILTIN_TOOL_RULE_EVALUATOR = "cel";

/**
 * Agent-control tools that touch nothing outside the agent itself. They are
 * never blocked by a policy, so a policy-scoped agent can still finish.
 */
export const POLICY_EXEMPT_TOOLS = [
  "finalAnswer",
  "listAvailableTools",
  "enableTools",
  "disableTools",
  "expandTokens",
];

/**
 * Per-invocation context passed into a tool call as `_ctx`.
 *
 * This is threaded through `callTool` and delivered to the tool implementation
 * as the LAST positional argument (for positional tools) or merged onto the
 * args object under the `_ctx` key (for non-positional tools).
 *
 * It enables self-referential tools: the calling agent can pass itself in via
 * `caller`, so tools can read `caller.getCurrentTaskId()`, call
 * `caller.addPendingUserMessage(...)`, subscribe to its events, etc. — without
 * relying on shared mutable state on the ToolsService (which would break under
 * concurrent tool usage).
 */
export interface ToolCallContext {
  /** The agent (or other entity) that initiated this tool call. */
  caller?: any;
  /** The task id of the calling agent, if known. */
  taskId?: string;
  /** The task id of the parent agent that spawned the calling agent, if any. */
  parentTaskId?: string;
  /** Arbitrary additional per-call context. */
  [key: string]: any;
}

export interface ToolContext {
  Agents?: AgentService;
  Events?: EventService;
  Clients?: AIClient;
  Tools?: ToolsService;
  Plugins?: PluginService;
  Mcp?: McpService;
  Behaviors?: BehaviorsService;
  Extensions?: import("./ExtensionsService").ExtensionsService;
  Secrets?: import("./secrets/SecretsService").SecretsService;
  metadata?: { [key: string]: any };
  /**
   * Services injected by modules (e.g. computer-use sets `ComputerUse`).
   * Core doesn't know their types; the owning module exports them.
   */
  [key: string]: any;
}

/*
 *
 * This ToolService design allows an agent to start with every tool
 *
 * Drawbacks:
 * some providers have limits on how many tools you can use
 * larger context bloat from having every tool defined in system prompt
 *
 */
@TraceAll()
export class ToolsService {
  private context: ToolContext = {};

  tools = [] as Tool[];
  private overrides: ToolOverrideRegistration[] = [];
  private wrappers: ToolWrapperRegistration[] = [];
  private originalFunctions: { [key: string]: (...args: any[]) => any } = {};
  private policies: ToolPolicyRegistration[] = [];
  private policyEvalOptions: EvaluateOptions = {};
  private toolRules: ToolRulesRegistration[] = [];
  private toolRuleEvaluators = new Map<string, ToolRuleEvaluator>();
  private mcpToolNames = new Set<string>();

  functions = {};

  constructor(context?: ToolContext) {
    if (context) {
      this.context = { ...context, Tools: this };
    } else {
      this.context = { Tools: this };
    }
  }

  /**
   * Remove every registered tool and handler while retaining service context,
   * wrappers, and overrides. Runtime reload uses this before rebuilding the
   * catalog from built-ins, MCP servers, and configured modules.
   */
  resetTools(): void {
    this.tools = [];
    this.functions = {};
    this.originalFunctions = {};
  }

  getContext(): ToolContext {
    return this.context;
  }

  setContext(context: ToolContext): void {
    this.context = { ...context, Tools: this };
  }

  addContext<K extends keyof ToolContext, V extends ToolContext[K]>(
    key: K,
    value: V
  ): void {
    this.context[key] = value;
  }

  getTools() {
    return this.tools;
  }

  /**
   * Every tool that could be offered to the model, including ones not enabled
   * yet. Agents declare this set (deferred) to models that support
   * mid-conversation tool additions. Lazy services override it.
   */
  getCatalogTools(): Tool[] {
    return this.getTools();
  }

  getToolsByNames(names: string[]) {
    return this.tools.filter((tool) =>
      names.some((name) => name && tool.function.name.endsWith(name))
    );
  }

  copyToolsFrom(toolNames: string[], toolsService: ToolsService) {
    const tools = toolsService.getToolsByNames(toolNames);
    this.addTools(tools);

    for (const name of toolNames) {
      const fn = toolsService.getFunction(name);
      if (!fn) {
        continue;
      }

      this.setFunction(name, fn);
    }
  }

  getToolNames() {
    return this.tools.map((tool) => tool.function.name);
  }

  /**
   * Return every registered function implementation. Unlike getToolNames(),
   * this is not a prompt-visibility list; lazy tool services may intentionally
   * hide definitions from the model while keeping their functions callable by
   * trusted programmatic consumers such as the script runtime.
   */
  getFunctionNames(): string[] {
    return Object.keys(this.functions).filter((name) => typeof this.functions[name] === "function");
  }

  getTool(name: string): Tool {
    return this.tools.find(
      (tool) =>
        name &&
        (tool.function.name === name || tool.function.name.endsWith(name))
    );
  }

  getFunction(name: string) {
    // Apply overrides and wrappers before returning (even if no base function exists)
    const tool = this.getTool(name);
    const functionName = tool ? tool.function.name : name;
    if (this.functions[functionName] || this.originalFunctions[functionName]) {
      this.applyOverridesAndWrappers(functionName);
    } else {
      // Check if there are overrides for this name even without a base function
      const matchingOverride = this.findMatchingOverride(functionName);
      if (matchingOverride) {
        this.functions[functionName] = this.withPolicy(
          functionName,
          this.withToolRules(functionName, matchingOverride.override as any)
        );
      } else {
        return undefined;
      }
    }
    return this.functions[functionName];
  }

  setFunction(name: string, func: (...args: any) => any) {
    // Always update the original function when setFunction is called
    this.originalFunctions[name] = func.bind(this);

    // Set the function (bound) and apply any overrides/wrappers
    this.functions[name] = func.bind(this);
    this.applyOverridesAndWrappers(name);
  }

  setFunctions(names: string[], funcs: ((...args: any) => any)[]) {
    for (let i = 0; i < names.length; i++) {
      if (!names[i] || typeof funcs[i] !== "function") {
        console.warn("Ignoring invalid function entry at index", i, "with name", names[i]);
        continue;
      }
      this.setFunction(names[i], funcs[i]);
    }
  }

  addTool(tool: Tool) {
    this.tools.push(tool);
  }

  /**
   * Names of tools that must always be visible/callable by the agent (e.g.
   * expandTokens once a compressor can emit placeholders pointing at it).
   * Pinned tools survive enable/disable filtering in lazy tool services.
   */
  private pinnedToolNames = new Set<string>();

  pinTools(names: string[]) {
    for (const name of names) {
      this.pinnedToolNames.add(name);
    }
  }

  getPinnedToolNames() {
    return [...this.pinnedToolNames];
  }

  isToolPinned(name: string) {
    return this.pinnedToolNames.has(name);
  }

  addTools(tools: Tool[]) {
    // Prevent duplicate tool names
    const existingTools = this.getToolNames();
    const filteredTools = tools.filter(
      (tool) => !existingTools.includes(tool.function.name)
    );

    this.tools.push(...filteredTools);
  }

  addFunctions(fns: { [fnName: string]: (...args: any) => any }) {
    for (const fnName of Object.keys(fns)) {
      if (typeof fns[fnName] !== "function") {
        // Skip non-function entries
        continue;
      }
      this.setFunction(fnName, fns[fnName]);
    }
  }

  defineTools(
    tools: Tool[],
    functions: { [fnName: string]: ((...args: any) => any) | any }
  ) {
    this.addTools(tools);
    this.addFunctions(functions);
  }

  async callTool(
    toolCall: ToolCall,
    enabledTools = this.getToolNames(),
    callContext?: ToolCallContext
  ) {
    const functionName = toolCall.function.name;
    let functionArgs: any;

    try {
      try {
        functionArgs =
          typeof toolCall.function.arguments === "string"
            ? JSON.parse(restoreEscapedNewLines(toolCall.function.arguments))
            : toolCall.function.arguments;
      } catch (error) {
        throw new Error(
          `Invalid JSON in tool call arguments: ${error.message}`
        );
      }

      // Check if tool is enabled
      if (!enabledTools.some((t) => t.endsWith(functionName))) {
        const options = enabledTools.join(", ");
        throw new Error(
          `Function ${functionName} not enabled, options are ${options}`
        );
      }

      // Check if tool definition exists
      const toolDefinition = this.getTool(functionName);
      if (!toolDefinition) {
        throw new Error(`Tool ${functionName} not found`);
      }

      // Check if function implementation exists
      // toolDefinition holds the real fn name
      const toolName = toolDefinition.function.name;
      const functionToCall = this.getFunction(toolName);
      if (!functionToCall) {
        const options = enabledTools.join(", ");
        throw new Error(
          `Function ${toolName} not found, options are ${options}`
        );
      }

      // Prepare function arguments
      const properties = toolDefinition?.function?.parameters?.properties || {};
      const isPositional =
        toolDefinition?.function?.parameters?.positional || false;
      const usesContext =
        toolDefinition?.function?.parameters?.usesContext || false;

      // Thread the per-call context (`_ctx`) into the invocation so tools can be
      // self-referential (e.g. read the calling agent off `_ctx.caller`).
      // Only tools that opt-in via `usesContext: true` receive `_ctx`. This keeps
      // the context (which holds non-serializable, circular references like the
      // calling agent / AI client) out of tools that don't need it — notably MCP
      // tools, whose args are serialized to JSON and sent over the wire.
      // - positional tools receive `_ctx` as the LAST positional argument
      // - non-positional tools receive it merged onto the args object as `_ctx`
      const ctx: ToolCallContext = { ...(callContext || {}), Tools: this };

      const positionalArgs = isPositional
        ? Object.keys(properties).map((p) => functionArgs[p])
        : functionArgs;

      const fnArgs = isPositional
        ? usesContext
          ? [...positionalArgs, ctx]
          : positionalArgs
        : usesContext
        ? { ...functionArgs, _ctx: ctx }
        : functionArgs;

      // Execute the function
      // Only plain, serializable ids reach tool rules (never `caller`).
      const ruleContext: Record<string, unknown> = {};
      if (typeof ctx.taskId === "string") ruleContext.taskId = ctx.taskId;
      if (typeof ctx.parentTaskId === "string")
        ruleContext.parentTaskId = ctx.parentTaskId;
      const rawResponse = toolRuleContextStorage.run(ruleContext, () =>
        isPositional
          ? functionToCall.call(this, ...fnArgs)
          : functionToCall.call(this, fnArgs)
      );
      const functionResponse = await Promise.resolve(rawResponse).catch((e) => {
        throw new Error("ERROR: " + e.message);
      });

      // Helper function to convert objects to JSON
      const toJsonIfObject = (arg: any) => {
        if (arg === null) {
          return "null";
        }
        if (arg === undefined) {
          return "undefined";
        }
        if (typeof arg === "object") {
          return JSON.stringify(arg, null, 2);
        }
        return arg;
      };

      let toolMessages = [];

      // Handle special case for parallel tool use
      if (functionName === "multi_tool_use.parallel") {
        // Extract tool_calls array from arguments
        // Use the original (un-`_ctx`-augmented) args for extraction.
        const toolCallsArg = Array.isArray(functionArgs)
          ? functionArgs
          : [functionArgs];
        const toolCalls = Array.isArray(toolCallsArg) ? toolCallsArg : [];

        const calls = toolCalls as {
          recipient_name: string;
          parameters: any;
        }[];

        toolMessages = calls.map((call, index) => {
          return {
            tool_call_id: `call_parallel_${index}`,
            role: "tool",
            name: call.recipient_name.split(".").pop(),
            content: toJsonIfObject(functionResponse[index]) || "Done",
          };
        });
      } else {
        toolMessages = [
          {
            tool_call_id: toolCall.id,
            role: "tool",
            name: functionName,
            content: toJsonIfObject(functionResponse) || "Done",
          },
        ];
      }

      // Redact secret values from what the model / logs / sessions see.
      // The tool already ran with the real arguments.
      return this.redactToolResult({
        toolMessages,
        toolCallId: toolCall.id,
        functionName,
        functionArgs,
        functionResp: this.unwrapMcpResponse(functionResponse) || "Done",
      });
    } catch (error) {
      console.log(this.getRedactor().redact(String(error?.message ?? error)));
      const toolMessages = [
        {
          tool_call_id: toolCall.id,
          role: "tool",
          name: "error",
          content: error.message,
        },
      ];

      return this.redactToolResult({
        toolMessages,
        toolCallId: toolCall.id,
        functionName,
        functionArgs,
        functionResp: undefined,
      });
    }
  }

  /** The redactor for tool output: the context's secrets service, else the process default. */
  getRedactor(): SecretRedactor {
    return this.context.Secrets?.redactor || getDefaultRedactor();
  }

  /**
   * Replace secret values in tool output (messages + emitted response) with
   * `[REDACTED:<ref>]` markers. Arguments are returned untouched.
   */
  private redactToolResult<T extends { toolMessages: any[]; functionResp: any }>(result: T): T {
    const redactor = this.getRedactor();
    if (!redactor.enabled) return result;
    try {
      const messages = redactor.redactDeep(result.toolMessages);
      const resp = redactor.redactDeep(result.functionResp);
      if (!messages.count && !resp.count) return result;
      return { ...result, toolMessages: messages.value, functionResp: resp.value };
    } catch {
      return result;
    }
  }

  // Tool Override Methods
  registerOverride(
    pattern: string | RegExp,
    override: ToolOverrideFunction,
    priority: number = 0
  ): void {
    this.overrides.push({ pattern, override, priority });
    this.overrides.sort((a, b) => b.priority - a.priority);

    // Re-apply overrides to existing functions
    for (const toolName of this.getToolNames()) {
      if (this.functions[toolName]) {
        this.applyOverridesAndWrappers(toolName);
      }
    }
  }

  registerWrapper(
    pattern: string | RegExp,
    wrapper: ToolWrapper,
    priority: number = 0
  ): void {
    this.wrappers.push({ pattern, wrapper, priority });

    // Sort wrappers by priority first
    this.wrappers.sort((a, b) => b.priority - a.priority);

    // Re-apply wrappers to existing functions
    for (const toolName of this.getToolNames()) {
      if (this.functions[toolName]) {
        this.applyOverridesAndWrappers(toolName);
      }
    }
  }

  removeOverride(pattern: string | RegExp): void {
    this.overrides = this.overrides.filter((reg) => reg.pattern !== pattern);
    // Re-apply functions after removing override
    for (const toolName of this.getToolNames()) {
      if (this.originalFunctions[toolName]) {
        this.setFunction(toolName, this.originalFunctions[toolName]);
      }
    }
  }

  removeWrapper(pattern: string | RegExp): void {
    this.wrappers = this.wrappers.filter((reg) => reg.pattern !== pattern);
    // Re-apply functions after removing wrapper
    for (const toolName of this.getToolNames()) {
      if (this.originalFunctions[toolName]) {
        this.setFunction(toolName, this.originalFunctions[toolName]);
      }
    }
  }

  private applyOverridesAndWrappers(name: string): void {
    if (!this.originalFunctions[name]) {
      // Store original function if not already stored
      this.originalFunctions[name] = this.functions[name];
    }

    const originalFunc = this.originalFunctions[name];

    // Overrides basically replace the function entirely
    const matchingOverride = this.findMatchingOverride(name);
    if (matchingOverride) {
      // Create a wrapper function that calls the override with correct arguments
      this.functions[name] = ((...args: any[]) => {
        // Call the override function with originalArgs array and tool definition
        const toolDefinition = this.getTool(name);
        // Override functions expect (originalArgs: any[], originalTool: Tool)
        return matchingOverride.override.call(this, args, toolDefinition);
      }).bind(this);
      this.functions[name] = this.withPolicy(
        name,
        this.withToolRules(name, this.functions[name])
      );
      return;
    }

    // Wrappers are like russian dolls,
    // each wrapper gets the previous function as its "inner" function to call, and can modify arguments and return value as needed
    // the first wrapper gets the original function, the second wrapper gets the first wrapper as its inner function, etc
    const wrappers = this.findMatchingWrappers(name);
    if (wrappers.length > 0) {
      let wrappedFunction = originalFunc;

      // Apply wrappers in priority order
      for (const wrapperReg of wrappers) {
        const innerFunc = wrappedFunction;
        wrappedFunction = ((...args: any[]) => {
          const toolDefinition = this.getTool(name);
          return wrapperReg.wrapper(innerFunc, args, toolDefinition);
        }).bind(this);
      }

      this.functions[name] = wrappedFunction.bind(this);
    } else {
      // No wrappers, use current function (might be override or original)
      this.functions[name] = originalFunc;
    }

    // Policies are always the outermost layer (outside overrides and wrappers);
    // tool rules sit just inside them, outside every wrapper and override.
    this.functions[name] = this.withPolicy(
      name,
      this.withToolRules(name, this.functions[name])
    );
  }

  // ---------------------------------------------------------------------------
  // Tool-call policies (argument-aware allowlists). See ./toolPolicy.ts.
  // ---------------------------------------------------------------------------

  /**
   * Register a policy enforced on every call path (callTool, getFunction/MCP,
   * overrides, wrappers, multi_tool_use.parallel sub-calls). All registered
   * policies must allow a call. Returns the registration id.
   */
  registerPolicy(
    policy: ToolPolicy | ToolPolicyCheck,
    options: { id?: string } = {}
  ): string {
    const id = options.id || `policy_${Date.now()}_${this.policies.length}`;
    let check: ToolPolicyCheck;
    if (typeof policy === "function") {
      check = policy;
    } else {
      const valid = assertValidPolicy(policy);
      check = (name, args) =>
        evaluatePolicy(valid, name, args, this.policyEvalOptions);
    }
    this.policies = this.policies.filter((p) => p.id !== id);
    this.policies.push({ id, check });
    this.reapplyAll();
    return id;
  }

  removePolicy(id: string): void {
    this.policies = this.policies.filter((p) => p.id !== id);
    this.reapplyAll();
  }

  getPolicyIds(): string[] {
    return this.policies.map((p) => p.id);
  }

  /** Options for declarative policies, e.g. a worker_N_ -> workerId resolver. */
  setPolicyEvalOptions(options: EvaluateOptions): void {
    this.policyEvalOptions = { ...options };
  }

  private reapplyAll(): void {
    const names = new Set([
      ...Object.keys(this.functions),
      ...Object.keys(this.originalFunctions),
    ]);
    for (const name of names) {
      if (this.originalFunctions[name] || this.functions[name]) {
        this.applyOverridesAndWrappers(name);
      }
    }
  }

  /**
   * Check one call against registered policies and the async-context policy
   * (agentCall / executeScript). Throws ToolPolicyDeniedError when denied.
   */
  checkToolPolicy(toolName: string, args: any[] | { [k: string]: any }): void {
    // Role allowlist (see toolAllowlist.ts): strict, no exemptions. The
    // parallel wrapper is checked per sub-call below instead.
    if (toolName !== "multi_tool_use.parallel") {
      assertToolAllowedByActiveAllowlist(toolName);
    }
    const active = getActiveToolPolicy();
    const allowlisted = !!getActiveToolAllowlists();
    if (this.policies.length === 0 && !active && !allowlisted) return;
    if (POLICY_EXEMPT_TOOLS.includes(toolName)) return;

    if (toolName === "multi_tool_use.parallel") {
      const list = Array.isArray(args) ? args[0] : args;
      const calls = Array.isArray(list) ? list : [];
      for (const call of calls) {
        const sub = String(call?.recipient_name || "").split(".").pop();
        const subTool = this.getTool(sub);
        // parameters are named; the sub-call itself is checked again when
        // callParallel invokes the (guarded) function, so both must pass.
        this.checkToolPolicy(subTool?.function?.name || sub, {
          ...(call?.parameters || {}),
        });
      }
      return;
    }

    const tool = this.getTool(toolName);
    const named = this.policyArgs(tool, args);
    for (const p of this.policies) {
      const v = p.check(toolName, named, tool);
      const allowed = typeof v === "boolean" ? v : v.allowed;
      if (!allowed) {
        const reason = typeof v === "boolean" ? `denied by ${p.id}` : v.reason || `denied by ${p.id}`;
        throw new ToolPolicyDeniedError(toolName, reason);
      }
    }
    if (active) {
      const v = evaluatePolicy(active, toolName, named, this.policyEvalOptions);
      if (!v.allowed) throw new ToolPolicyDeniedError(toolName, v.reason || "denied by call policy");
    }
  }

  /**
   * Named args for policy matching. Tools that don't take a `cwd` argument
   * (execCommand, ...) run in this process's cwd, so `cwd` is set to it and
   * cannot be spoofed by an extra argument.
   */
  private policyArgs(tool: Tool | undefined, args: any[] | { [k: string]: any }) {
    const named = normalizeArgs(tool, args);
    const props = tool?.function?.parameters?.properties || {};
    if (!("cwd" in props)) {
      delete named.cwd;
      const name = tool?.function?.name || "";
      const resolved = (this.policyEvalOptions.resolveToolName || defaultResolveToolName)(name);
      // Remote (worker_N_*) tools run in the worker's root; only the resolver
      // knows it. Unknown => undefined, so a pinned cwd never matches (deny).
      named.cwd = resolved ? resolved.cwd : process.cwd();
      if (named.cwd === undefined) delete named.cwd;
    }
    return named;
  }

  private withPolicy(name: string, fn: (...args: any[]) => any) {
    if (typeof fn !== "function") return fn;
    if ((fn as any).__policyWrapped) return fn;
    const self = this;
    const guarded = function (this: any, ...args: any[]) {
      self.checkToolPolicy(name, args);
      return fn.apply(this, args);
    };
    (guarded as any).__policyWrapped = true;
    return guarded;
  }

  // ---------------------------------------------------------------------------
  // Tool rules (declarative validate/filter rules). See ./toolRules.ts.
  // Rules run after grants/policies/allowlists and outside every wrapper and
  // override, on every call path (callTool, getFunction/MCP, parallel sub-calls).
  // ---------------------------------------------------------------------------

  /**
   * Register an extension evaluator for tool rules. This is a code-level
   * (trusted) API for modules; a rules file can only select it when the loader
   * allows it. "cel" is built in and cannot be replaced.
   */
  registerToolRuleEvaluator(name: string, evaluator: ToolRuleEvaluator): void {
    if (!name || name === BUILTIN_TOOL_RULE_EVALUATOR) {
      throw new Error("Invalid tool rule evaluator name");
    }
    this.toolRuleEvaluators.set(name, evaluator);
  }

  removeToolRuleEvaluator(name: string): void {
    this.toolRuleEvaluators.delete(name);
  }

  /** Snapshot of the registered extension evaluators. */
  getToolRuleEvaluators(): ReadonlyMap<string, ToolRuleEvaluator> {
    return new Map(this.toolRuleEvaluators);
  }

  /**
   * Register compiled rules under an id (replaces an existing id). Every
   * registration must allow a call; the first registered is the outermost.
   */
  registerToolRules(id: string, rules: CompiledToolRules): string {
    this.toolRules = this.toolRules.filter((r) => r.id !== id);
    this.toolRules.push({ id, rules });
    this.reapplyAll();
    return id;
  }

  removeToolRules(id: string): void {
    this.toolRules = this.toolRules.filter((r) => r.id !== id);
    this.reapplyAll();
  }

  getToolRulesIds(): string[] {
    return this.toolRules.map((r) => r.id);
  }

  /** Mark tool names as MCP tools: their results are raw MCP envelopes (runMcp). */
  registerMcpToolNames(names: string[]): void {
    for (const n of names) this.mcpToolNames.add(n);
  }

  private isMcpTool(name: string): boolean {
    return name.startsWith("mcp_") || this.mcpToolNames.has(name);
  }

  private withToolRules(name: string, fn: (...args: any[]) => any) {
    if (typeof fn !== "function") return fn;
    // Owner-tagged so functions copied from another service still get this
    // service's rules.
    const self = this;
    if ((fn as any).__rulesWrapped === self) return fn;
    const guarded = function (this: any, ...args: any[]) {
      // The parallel meta-tool is covered per sub-call (each goes through its
      // own guarded function), like grants/allowlists.
      if (name === "multi_tool_use.parallel") return fn.apply(this, args);
      const layers = self.toolRules.filter((r) => r.rules.applies(name));
      if (!layers.length) return fn.apply(this, args);
      const named = normalizeArgs(self.getTool(name), args);
      const context = toolRuleContextStorage.getStore() ?? {};
      const mcp = self.isMcpTool(name);
      let invoke: () => Promise<any> = async () => fn.apply(this, args);
      for (const layer of [...layers].reverse()) {
        const inner = invoke;
        invoke = () =>
          mcp
            ? layer.rules.runMcp(name, named, inner, context)
            : layer.rules.run(name, named, inner, context);
      }
      return invoke();
    };
    (guarded as any).__rulesWrapped = self;
    return guarded;
  }

  private findMatchingOverride(
    toolName: string
  ): ToolOverrideRegistration | null {
    let bestMatch: ToolOverrideRegistration | null = null;
    let highestPriority = -1;

    for (const registration of this.overrides) {
      const matcher = createPatternMatcher(registration.pattern);
      if (matcher.matches(toolName)) {
        if (registration.priority > highestPriority) {
          highestPriority = registration.priority;
          bestMatch = registration;
        }
      }
    }

    return bestMatch;
  }

  private findMatchingWrappers(toolName: string): ToolWrapperRegistration[] {
    const matchingWrappers: ToolWrapperRegistration[] = [];
    for (const registration of this.wrappers) {
      const matcher = createPatternMatcher(registration.pattern);
      if (matcher.matches(toolName)) {
        matchingWrappers.push(registration);
      }
    }
    return matchingWrappers;
  }

  /**
   * Tries to parse a string as JSON, returns null if it fails
   */
  private tryParseJson(value: string): any | null {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }

  /**
   * Unwraps nested MCP-style tool responses.
   *
   * Handles responses shaped like:
   *   { content: [{ type: "text", text: "<json string>" }] }
   *
   * If the `text` field is itself JSON (or contains another layer of the same
   * structure), this method unwraps recursively until there is nothing more
   * to unwrap.
   *
   * @param response - The raw tool response value (any type)
   * @returns The innermost unwrapped value
   */
  unwrapMcpResponse(response: any): any {
    // Only objects can have the content-array wrapper
    if (response === null || typeof response !== "object") {
      return response;
    }

    const { content } = response;
    if (!Array.isArray(content) || content.length === 0) {
      return response;
    }

    const firstItem = content[0];
    if (
      !firstItem ||
      firstItem.type !== "text" ||
      typeof firstItem.text !== "string"
    ) {
      return response;
    }

    // Try to parse the text as JSON
    const parsed = this.tryParseJson(firstItem.text);
    if (parsed === null) {
      // text is not JSON – return the text string as the unwrapped value
      return firstItem.text;
    }

    // Recursively unwrap in case there are more layers
    return this.unwrapMcpResponse(parsed);
  }

  getOriginalFunction(name: string): ((...args: any[]) => any) | undefined {
    return this.originalFunctions[name];
  }

  clearOverrides(): void {
    this.overrides = [];
    this.wrappers = [];
    // Restore original functions
    for (const [name, originalFunc] of Object.entries(this.originalFunctions)) {
      this.functions[name] = originalFunc;
    }
  }
}
