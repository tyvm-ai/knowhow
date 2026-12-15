import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { Tool, ToolProp } from "../clients/types";
import { ToolsService } from "./Tools";
import { MCPWebSocketTransport } from "./McpWebsocketTransport";
import { WebSocket } from "ws";
import type { Readable, Writable } from "stream";
import { TraceAll } from "../util/Trace";

export type McpServerConfig = { name: string; version: string };

@TraceAll()
export class McpServerService {
  server: McpServer | null = null;
  constructor(private toolsService: ToolsService) {}
  registeredTools = new Set<string>();
  private serverConfig: McpServerConfig | null = null;

  createServer(name: string, version: string) {
    if (this.server) {
      return this;
    }

    this.server = new McpServer({
      name,
      version,
    });
    this.serverConfig = { name, version };

    return this;
  }

  toZodSchema(
    properties: { [key: string]: ToolProp },
    required?: string[]
  ): z.ZodObject<any> {
    const schema: Record<string, z.ZodTypeAny> = {};
    for (const [key, value] of Object.entries(properties)) {
      if (value.type === "string") {
        schema[key] = z.string();
      } else if (value.type === "number") {
        schema[key] = z.number();
      } else if (value.type === "boolean") {
        schema[key] = z.boolean();
      } else if (value.type === "array" && value?.items?.properties) {
        schema[key] = z.array(this.toZodSchema(value.items.properties, required));
      } else if (value.type === "object" && value.properties) {
        schema[key] = this.toZodSchema(value.properties, required);
      } else {
        schema[key] = z.any();
      }
      
      // Make field optional if it's not in the required array
      if (required && !required.includes(key)) {
        schema[key] = schema[key].optional();
      }
    }
    
    return z.object(schema);
  }

  /**
   * Register tools on the MCP server. `opts.rename` exposes a tool under a
   * different public name (the call still goes to the original function);
   * `opts.allowNoProps` registers parameterless tools with an empty schema
   * instead of skipping them.
   */
  withTools(
    tools: Tool[],
    opts: { rename?: (name: string) => string; allowNoProps?: boolean } = {}
  ) {
    for (const tool of tools) {
      const props =
        tool.function.parameters?.properties ||
        (opts.allowNoProps ? {} : undefined);
      const required = tool.function.parameters?.required;
      const publicName = opts.rename
        ? opts.rename(tool.function.name)
        : tool.function.name;

      if (!props) {
        console.warn(`Tool ${tool.function.name} has no properties`);
        continue;
      }

      if (this.registeredTools.has(publicName)) {
        console.log(`Tool ${publicName} already registered`);
        continue;
      }

      console.log(`Registering tool ${publicName}`);
      this.registeredTools.add(publicName);

      const shape = this.toZodSchema(props, required).shape;

      this.server.tool(
        publicName,
        tool.function.description,
        shape,
        async (args, extra) => {
          const fn = this.toolsService.getFunction(tool.function.name);

          let response = "" as string | any;
          if (tool.function.parameters?.positional) {
            response = await fn(...Object.values(args));
          } else {
            response = await fn(args);
          }

          // Only pass through results that are already MCP tool results (content is an ARRAY of
          // content blocks). A plain tool result that merely has a `content` field (e.g. kh_fs_read
          // returns `{ path, content: "<file text>" }`) must be serialized as text, otherwise the
          // client's CallToolResultSchema rejects it: "expected array, received string".
          if (
            response && typeof response === "object" && Array.isArray(response.content)
          ) {
            return response;
          }

          return {
            content: [
              {
                type: "text",
                text:
                  typeof response === "string"
                    ? response
                    : JSON.stringify(response),
              },
            ],
          };
        }
      );
    }
    return this;
  }

  createServerWithAllTools(name: string, version: string) {
    return this.createServer(name, version).withTools(
      this.toolsService.getTools()
    );
  }

  async reset() {
    if (this.server) {
      try {
        await this.server.close();
      } catch (err) {
        console.warn("McpServerService: error closing server during reset:", err);
      }
      this.server = null;
    }
    this.registeredTools = new Set<string>();

    // Recreate the server with the same config if we have it
    if (this.serverConfig) {
      this.server = new McpServer({
        name: this.serverConfig.name,
        version: this.serverConfig.version,
      });
    }
  }

  /**
   * Serve over stdio. Pass explicit streams when process.stdout has been
   * diverted (e.g. logs redirected to stderr in `knowhow mcp serve`).
   */
  async runStdioServer(stdin?: Readable, stdout?: Writable) {
    const transport = new StdioServerTransport(stdin, stdout);
    await this.server.connect(transport);
    console.error(`MCP Server running on stdio`);
  }

  async runWsServer(
    ws: WebSocket,
    onrawmessage?: (message: unknown) => boolean | Promise<boolean>
  ) {
    const transport = new MCPWebSocketTransport(ws);
    // Optional pre-filter (e.g. the worker's CallGuard): return true to consume a message
    if (onrawmessage) transport.onrawmessage = onrawmessage;
    await this.server.connect(transport);
    console.error(`MCP Server running on websocket`);
  }
}
