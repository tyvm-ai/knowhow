import { minimatch } from "minimatch";
import { TraceAll } from "../util/Trace";
import { ToolsService, ToolContext, ToolCallContext } from "./Tools";
import { Tool } from "../clients/types";
import { ToolCall } from "../clients/types";
import {
  listAvailableTools,
  enableTools,
  disableTools,
} from "../agents/tools/lazy";
import { definitions } from "../agents/tools/lazy/definitions";
import { filterByActiveToolAllowlist, getActiveToolAllowlists } from "./toolAllowlist";

/** Enabled automatically together with startAgentTask (agent collaboration primitives). */
export const AGENT_COORDINATION_TOOLS = [
  "sendAgentMessage",
  "waitForAgentCompleted",
  "waitForAgentMessage",
  "waitForInput",
  "observeAgent",
  "listAgents",
  "replyToParent",
];

/*
 *
 * This ToolService design allows an agent to start with a few enabled tools,
 * search and enable additional tools
 *
 * One drawback: enabling a tool will bust the cache, causing you to have to pay extra after enabling new tools
 * (mitigated where the model info has `toolAdditions`: BaseAgent declares
 * getCatalogTools() up front with defer_loading and appends a `_tool_changes`
 * marker instead, so the tools array never changes — see clients/toolChanges)
 * Benefit: for providers with limits on how many tools you can support, this tool service allows you to have the minimal set of tools you need to use in the tools array. Smaller context usage
 *
 * In a longer running session, where the agent's tools accumulate over multiple interactions, the cache busting is minimized
 * In web sessions where you get a new ToolService each interaction, then the cache busting is going to happen with each enable
 *
 */
@TraceAll()
export class LazyToolsService extends ToolsService {
  private allTools: Tool[] = [];
  // Start with lazy tools enabled by default
  private enabledPatterns: string[] = [
    "listAvailableTools",
    "enableTools",
    "disableTools",
    "finalAnswer",
  ];
  private disabledPatterns: string[] = [];

  constructor(context?: ToolContext) {
    super(context);
    this.registerLazyTools();
  }

  /**
   * Registers lazy tool management tools
   * These tools are only available when using LazyToolsService
   */
  private registerLazyTools(): void {
    // Add to allTools so they're always available
    this.allTools.push(...definitions);

    // Add to visible tools so they're immediately accessible
    super.addTools(definitions);

    // Register the function implementations
    this.addFunctions({
      listAvailableTools: listAvailableTools.bind(this),
      enableTools: enableTools.bind(this),
      disableTools: disableTools.bind(this),
    });
  }

  // Pinned tools (e.g. expandTokens) must be visible immediately.
  pinTools(names: string[]) {
    super.pinTools(names);
    this.updateVisibleTools();
  }

  // Override addTools to store all tools but not expose them yet
  addTools(tools: Tool[]) {
    // Store tools in allTools instead of this.tools
    const existingNames = this.allTools.map((t) => t.function.name);
    const newTools = tools.filter(
      (t) => !existingNames.includes(t.function.name)
    );
    this.allTools.push(...newTools);

    // Update visible tools based on patterns
    this.updateVisibleTools();
  }

  // Override addTool (singular) to also route through allTools so that
  // module-registered tools (via ModulesService.addTool) are tracked correctly.
  addTool(tool: Tool) {
    this.addTools([tool]);
  }

  // Override getTools to return only enabled tools
  getTools() {
    return this.tools; // Returns filtered subset
  }

  // The full catalog, enabled or not (declared deferred where supported).
  getCatalogTools(): Tool[] {
    return this.allTools;
  }

  // Definitions remain resolvable even when omitted from the model prompt.
  getTool(name: string): Tool {
    return this.allTools.find(
      (tool) =>
        name &&
        (tool.function.name === name || tool.function.name.endsWith(name))
    );
  }

  /** Rebuild the lazy catalog while preserving enable/disable preferences. */
  resetTools(): void {
    this.allTools = [];
    super.resetTools();
    this.registerLazyTools();
  }

  // Enable tools matching glob patterns
  enableTools(patterns: string[]) {
    // Resolve globs to permitted concrete names before storing any preferences.
    if (getActiveToolAllowlists()) {
      patterns = filterByActiveToolAllowlist(this.allTools, t => t.function.name)
        .map(t => t.function.name)
        .filter(name => patterns.some(p => minimatch(name, p, { nocase: true })));
    }
    for (const pattern of patterns) {
      if (!this.enabledPatterns.includes(pattern)) {
        this.enabledPatterns.push(pattern);
      }
    }

    // Agents that can spawn sub-agents must also be able to coordinate with them.
    if (
      !getActiveToolAllowlists() &&
      this.enabledPatterns.some((p) => minimatch("startAgentTask", p, { nocase: true }))
    ) {
      for (const tool of AGENT_COORDINATION_TOOLS) {
        if (!this.enabledPatterns.includes(tool)) this.enabledPatterns.push(tool);
      }
    }

    this.updateVisibleTools();

    return {
      enabled: this.tools.length,
      total: this.allTools.length,
      patterns: this.enabledPatterns,
    };
  }

  /** Replace glob state with an exact persisted request-visible tool list. */
  restoreEnabledTools(names: string[]): void {
    this.enabledPatterns = [...new Set(names)];
    this.disabledPatterns = [];
    this.updateVisibleTools();
  }

  // Disable tools matching glob patterns
  disableTools(patterns: string[]) {
    for (const pattern of patterns) {
      if (!this.disabledPatterns.includes(pattern)) {
        this.disabledPatterns.push(pattern);
      }
    }

    this.updateVisibleTools();

    return {
      enabled: this.tools.length,
      total: this.allTools.length,
      patterns: this.disabledPatterns,
    };
  }

  // List all available tools (not just enabled ones)
  listAvailableTools(patterns?: string[]) {
    const enabledNames = this.tools.map((t) => t.function.name);
    const disabledNames = this.allTools
        .filter(
          (t) => !this.tools.find((et) => et.function.name === t.function.name)
        )
        .map((t) => t.function.name);

    // Don't reveal tools the active session allowlist forbids.
    const filterByPatterns = (names: string[]) => {
      const allowed = filterByActiveToolAllowlist(names, (n) => n);
      return patterns && patterns.length > 0
        ? allowed.filter((name) =>
            patterns.some((pattern) => minimatch(name, pattern, { nocase: true }))
          )
        : allowed;
    };

    return {
      enabled: filterByPatterns(enabledNames),
      disabled: filterByPatterns(disabledNames),
      total: this.allTools.length,
      enabledCount: this.tools.length,
      disabledCount: this.allTools.length - this.tools.length,
    };
  }

  // Prompt visibility is not authorization. Registered functions remain
  // callable without changing which definitions are sent to the model.
  async callTool(
    toolCall: ToolCall,
    enabledTools?: string[],
    callContext?: ToolCallContext
  ) {
    return super.callTool(
      toolCall,
      enabledTools ?? this.getFunctionNames(),
      callContext
    );
  }

  // Internal: Update visible tools based on patterns
  private updateVisibleTools() {
    const enabledTools: Tool[] = [];

    for (const tool of this.allTools) {
      const name = tool.function.name;

      // Pinned tools are always visible and cannot be disabled
      if (this.isToolPinned(name)) {
        enabledTools.push(tool);
        continue;
      }

      // Check if disabled by any pattern
      const isDisabled = this.disabledPatterns.some((pattern) =>
        minimatch(name, pattern, { nocase: true })
      );

      if (isDisabled) {
        continue;
      }

      // Check if enabled by any pattern (requires explicit enabling)
      const isEnabled =
        this.enabledPatterns.length > 0 &&
        this.enabledPatterns.some((pattern) => minimatch(name, pattern, { nocase: true }));

      if (isEnabled) {
        enabledTools.push(tool);
      }
    }

    // Update the visible tools array
    this.tools = enabledTools;
  }
}
