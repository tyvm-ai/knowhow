import {
  WORKER_RAW_SHELL_TOOLS,
  resolveWorkerToolNames,
  shellNotice,
  withoutRawShellTools,
} from "../../../src/workers/toolAccess";
import { TUNNEL_MINIMAL_TOOLS } from "../../../src/tunnel";

const ALL = ["readFile", "patchFile", "execCommand", "executeScript", "startScript", "workerExec", "textSearch"];

describe("worker tool access (CLI-1)", () => {
  test("default tool list has no raw shell tools", () => {
    const names = resolveWorkerToolNames(undefined, ALL, false);
    expect(names).toEqual(["readFile", "patchFile", "textSearch"]);
    for (const t of WORKER_RAW_SHELL_TOOLS) expect(names).not.toContain(t);
  });

  test("--full-access enables all tools (previous behaviour)", () => {
    expect(resolveWorkerToolNames(undefined, ALL, true)).toEqual(ALL);
  });

  test("explicit worker.allowedTools override is honoured untouched, even when it lists execCommand", () => {
    expect(resolveWorkerToolNames(["readFile", "execCommand"], ALL, false)).toEqual(["readFile", "execCommand"]);
    expect(resolveWorkerToolNames(["readFile"], ALL, false)).toEqual(["readFile"]);
  });

  test("tunnel minimal override is not widened or filtered", () => {
    expect(resolveWorkerToolNames(TUNNEL_MINIMAL_TOOLS, ALL, false)).toEqual(TUNNEL_MINIMAL_TOOLS);
  });

  test("withoutRawShellTools does not mutate its input", () => {
    const input = [...ALL];
    withoutRawShellTools(input);
    expect(input).toEqual(ALL);
  });

  test("startup notice: shell disabled mentions --full-access", () => {
    const msg = shellNotice(resolveWorkerToolNames(undefined, ALL, false), false);
    expect(msg).toMatch(/disabled/);
    expect(msg).toContain("--full-access");
  });

  test("startup notice: full access and config-enabled shell are called out", () => {
    expect(shellNotice(ALL, true)).toMatch(/full-access/);
    expect(shellNotice(["execCommand"], false)).toMatch(/worker\.allowedTools/);
  });
});
