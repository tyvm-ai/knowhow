/**
 * Regression: a plain tool result that has a string `content` field (kh_fs_read returns
 * `{ path, content: "<file text>" }`) was returned verbatim by McpServerService as the MCP result.
 * The MCP client validates results with CallToolResultSchema (content must be an ARRAY), so the
 * worker's reply failed with "expected array, received string". Run through a real MCP
 * client/server pair (in-memory transport) with the real typed kh_fs_read tool.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { McpServerService } from "../../src/services/McpServer";
import { ToolsService } from "../../src/services/Tools";
import { typedToolDefinitions, typedTools } from "../../src/workers/typed";

async function connect(tools: ToolsService) {
  const mcpServer = new McpServerService(tools);
  mcpServer.createServer("test", "1.0.0");
  mcpServer.withTools(tools.getTools());
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await mcpServer.server!.connect(serverT);
  const client = new Client({ name: "c", version: "1.0.0" });
  await client.connect(clientT);
  return client;
}

describe("McpServerService result envelope", () => {
  const origCwd = process.cwd();
  let dir: string;

  beforeAll(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kh-mcp-")));
    fs.mkdirSync(path.join(dir, "home-management"));
    process.chdir(dir);
  });
  afterAll(() => {
    process.chdir(origCwd);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ["home-management/grocery-staples.md", "# Staples\n- milk\n"],
    ["package.json", '{"name":"test"}\n'],
    ["index.ts", "export const value = 42;\n"],
    ["empty.txt", ""],
  ])("kh_fs_read over MCP preserves %s", async (file, content) => {
    fs.writeFileSync(path.join(dir, file), content);
    const tools = new ToolsService();
    tools.defineTools(typedToolDefinitions, typedTools);
    const client = await connect(tools);

    try {
      const res = await client.callTool(
        { name: "kh_fs_read", arguments: { path: file } },
        CallToolResultSchema
      );
      const [block] = CallToolResultSchema.parse(res).content;
      if (block.type !== "text") throw new Error("Expected a text result");
      expect(JSON.parse(block.text)).toMatchObject({ path: file, content });
    } finally {
      await client.close();
    }
  });

  it("still passes through results that are already MCP content arrays", async () => {
    const tools = new ToolsService();
    tools.defineTools(
      [
        {
          type: "function",
          function: {
            name: "already_mcp",
            description: "returns an MCP result",
            parameters: { type: "object", positional: false, properties: { a: { type: "string", description: "a" } }, required: [] },
          },
        },
      ],
      { already_mcp: async () => ({ content: [{ type: "text", text: "hi" }] }) }
    );
    const client = await connect(tools);
    const res = await client.callTool({ name: "already_mcp", arguments: {} }, CallToolResultSchema);
    expect(res.content).toEqual([{ type: "text", text: "hi" }]);
    await client.close();
  });
});
