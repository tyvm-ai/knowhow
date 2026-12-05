let capturedStdio: any;
let capturedSpawn: any;

jest.mock("@modelcontextprotocol/sdk/client/stdio.js", () => {
  const actual = jest.requireActual("@modelcontextprotocol/sdk/client/stdio.js");
  return {
    ...actual,
    StdioClientTransport: jest.fn().mockImplementation((params: unknown) => {
      capturedStdio = params;
      return { close: jest.fn() };
    }),
  };
});

jest.mock("child_process", () => {
  const actual = jest.requireActual("child_process");
  return {
    ...actual,
    spawn: jest.fn().mockImplementation((_cmd: string, _args: string[], opts: any) => {
      capturedSpawn = opts;
      const { EventEmitter } = require("events");
      const child = new EventEmitter();
      child.unref = jest.fn();
      // simulate immediate exit so ensureLocalServer fails fast
      setTimeout(() => child.emit("exit", 1, null), 5);
      return child;
    }),
  };
});

import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpService, buildMcpChildEnv, ensureLocalServer } from "../../../src/services/Mcp";
import { SecretsService } from "../../../src/services/secrets/SecretsService";

describe("MCP child process env isolation", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    capturedStdio = undefined;
    capturedSpawn = undefined;
    process.env.SUPER_SECRET_API_KEY = "leak-me-not";
    process.env.ALLOWED_VAR = "allowed";
  });

  afterEach(() => {
    process.env = { ...saved };
  });

  it("does not pass parent secrets when no env is configured (defaults only)", async () => {
    await new McpService().createTransport({ name: "x", command: "node", args: ["s.js"] });
    expect(capturedStdio.env).toEqual(getDefaultEnvironment());
    expect(capturedStdio.env.SUPER_SECRET_API_KEY).toBeUndefined();
    expect(capturedStdio.env.PATH).toBe(process.env.PATH);
  });

  it("passes explicit env keys (e.g. PATH / ANDROID_HOME overrides) but not other parent vars", async () => {
    await new McpService().createTransport({
      name: "mobile",
      command: "npx",
      env: { ANDROID_HOME: "/sdk", PATH: "/custom/bin" },
    });
    expect(capturedStdio.env.ANDROID_HOME).toBe("/sdk");
    expect(capturedStdio.env.PATH).toBe("/custom/bin");
    expect(capturedStdio.env.HOME).toBe(process.env.HOME);
    expect(capturedStdio.env.SUPER_SECRET_API_KEY).toBeUndefined();
  });

  it("inheritEnv: true passes the full parent env", () => {
    const env = buildMcpChildEnv({ inheritEnv: true, env: { A: "1" } });
    expect(env.SUPER_SECRET_API_KEY).toBe("leak-me-not");
    expect(env.A).toBe("1");
  });

  it("inheritEnv: [names] passes only listed vars", () => {
    const env = buildMcpChildEnv({ inheritEnv: ["ALLOWED_VAR", "NOT_SET_VAR"] });
    expect(env.ALLOWED_VAR).toBe("allowed");
    expect("NOT_SET_VAR" in env).toBe(false);
    expect(env.SUPER_SECRET_API_KEY).toBeUndefined();
  });

  it("resolves env:// references in env without exposing other vars", async () => {
    await new McpService(new SecretsService()).createTransport({
      name: "gh",
      command: "npx",
      env: { GITHUB_TOKEN: "env://SUPER_SECRET_API_KEY", LITERAL: "plain-value" },
    });
    expect(capturedStdio.env.GITHUB_TOKEN).toBe("leak-me-not");
    expect(capturedStdio.env.LITERAL).toBe("plain-value");
    expect(capturedStdio.env.SUPER_SECRET_API_KEY).toBeUndefined();
  });

  it("gives a clear error for a missing secret reference", async () => {
    await expect(
      new McpService(new SecretsService()).createTransport({
        name: "gh",
        command: "npx",
        env: { TOKEN: "env://DEFINITELY_NOT_SET_123" },
      })
    ).rejects.toThrow(/Missing secret env:\/\/DEFINITELY_NOT_SET_123/);
  });

  it("ensureLocalServer's detached spawn uses the isolated env", async () => {
    await expect(
      ensureLocalServer({
        name: "browser",
        url: "http://127.0.0.1:1/mcp",
        command: "node",
        args: ["server.js"],
        env: { EXTRA: "yes" },
      })
    ).rejects.toThrow(/exited before/);
    expect(capturedSpawn.detached).toBe(true);
    expect(capturedSpawn.env.EXTRA).toBe("yes");
    expect(capturedSpawn.env.PATH).toBe(process.env.PATH);
    expect(capturedSpawn.env.SUPER_SECRET_API_KEY).toBeUndefined();
  });
});
