import { minimatch } from "minimatch";
import type { Tool } from "../clients/types";

/**
 * Tool selection for `knowhow mcp serve`: decide which of Knowhow's tools are
 * re-exported over the stdio MCP bridge (consumed by Claude Code and other
 * external agent runtimes), and under which public names.
 */
export interface McpServeSelectionOptions {
  /** glob patterns on public OR internal tool names; empty = all */
  tools?: string[];
  /** only MCP servers with these config names; empty = all */
  servers?: string[];
  /** also include Knowhow's own (non-MCP) tools */
  includeKnowhowTools?: boolean;
}

/** Tools that only make sense inside Knowhow's own agent loop. */
export const BRIDGE_EXCLUDED_TOOLS = new Set([
  "finalAnswer",
  "listAvailableTools",
  "enableTools",
  "disableTools",
  "expandTokens",
  "askHuman",
]);

export interface McpServerRef {
  /** prefix Knowhow uses for this server's tools, e.g. "mcp_0_browser" */
  prefix: string;
  /** config name, e.g. "browser" */
  name: string;
}

export interface SelectedTool {
  tool: Tool;
  /** name exposed over MCP (Claude Code shows it as mcp__knowhow__<publicName>) */
  publicName: string;
  /** owning MCP server name, undefined for Knowhow built-ins */
  server?: string;
}

/** "mcp_0_browser_browser_tabs" -> "browser_browser_tabs"; built-ins unchanged. */
export function publicToolName(name: string, servers: McpServerRef[]): {
  publicName: string;
  server?: string;
} {
  // Longest prefix first so "mcp_1_foo_bar" beats "mcp_1_foo".
  const sorted = [...servers].sort((a, b) => b.prefix.length - a.prefix.length);
  for (const s of sorted) {
    if (name.startsWith(s.prefix + "_")) {
      const rest = name.slice(s.prefix.length + 1);
      return { publicName: `${s.name.replace(/\s+/g, "_")}_${rest}`, server: s.name };
    }
  }
  return { publicName: name };
}

export function selectBridgeTools(
  tools: Tool[],
  servers: McpServerRef[],
  opts: McpServeSelectionOptions = {}
): SelectedTool[] {
  const globs = (opts.tools || []).filter(Boolean);
  const serverFilter = (opts.servers || []).map((s) => s.toLowerCase());
  const seen = new Set<string>();
  const out: SelectedTool[] = [];

  for (const tool of tools) {
    const name = tool?.function?.name;
    if (!name || BRIDGE_EXCLUDED_TOOLS.has(name)) continue;
    const { publicName, server } = publicToolName(name, servers);

    if (!server && !opts.includeKnowhowTools) continue;
    if (server && serverFilter.length && !serverFilter.includes(server.toLowerCase())) {
      continue;
    }
    if (
      globs.length &&
      !globs.some((g) => minimatch(publicName, g) || minimatch(name, g))
    ) {
      continue;
    }
    if (seen.has(publicName)) continue;
    seen.add(publicName);
    out.push({ tool, publicName, server });
  }
  return out;
}

/** Split "a,b , c" CLI values (commander may also give repeated values). */
export function splitList(v?: string | string[]): string[] {
  if (!v) return [];
  const arr = Array.isArray(v) ? v : [v];
  return arr
    .flatMap((x) => x.split(","))
    .map((x) => x.trim())
    .filter(Boolean);
}
