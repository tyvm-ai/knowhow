import type { ToolsService } from "@tyvm/knowhow/ts_build/src/services/Tools";
import { ToolsService as LocalToolsService } from "@tyvm/knowhow/ts_build/src/services/Tools";
import { services } from "@tyvm/knowhow/ts_build/src/services";

/**
 * Is `value` a ToolsService, even one created by a DIFFERENT copy of
 * @tyvm/knowhow?
 *
 * Modules are often installed in a different node_modules tree than the CLI
 * that loads them (e.g. <project>/node_modules/@tyvm/knowhow next to the CLI
 * running from ~/dev/knowhow). `value instanceof ToolsService` is then false for
 * the agent's live ToolsService (two distinct classes), and falling back to
 * services().Tools yields the *module copy's* singleton - an empty one with no
 * registered tools. Scripts then see no tool globals and every callTool fails
 * ("Function X not enabled, options are ") and is swallowed to null.
 *
 * Duck-type instead of relying on class identity.
 */
export function isToolsService(value: unknown): value is ToolsService {
  if (!value || typeof value !== "object") return false;
  if (value instanceof LocalToolsService) return true;
  const v = value as Record<string, unknown>;
  return (
    typeof v.callTool === "function" &&
    typeof v.getContext === "function" &&
    typeof v.getToolNames === "function"
  );
}

/** The invoking agent's ToolsService when bound as `this`, else the process singleton. */
export function resolveToolsService(bound: unknown): ToolsService {
  return (isToolsService(bound) ? bound : services().Tools) as ToolsService;
}
