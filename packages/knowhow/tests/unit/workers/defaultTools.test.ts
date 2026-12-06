import { resolveWorkerToolNames, WORKER_RAW_SHELL_TOOLS } from "../../../src/workers/toolAccess";

describe("default worker tool list (sf4 decision 5)", () => {
  const all = ["startAgentTask", "kh_fs_write", "readFile", "writeFileChunk", ...WORKER_RAW_SHELL_TOOLS];
  it("keeps startAgentTask and file-write tools in the default list but not raw shell tools", () => {
    const names = resolveWorkerToolNames(undefined, all);
    expect(names).toEqual(expect.arrayContaining(["startAgentTask", "kh_fs_write", "writeFileChunk"]));
    for (const t of WORKER_RAW_SHELL_TOOLS) expect(names).not.toContain(t);
  });
  it("--full-access exposes everything", () => {
    expect(resolveWorkerToolNames(undefined, all, true)).toEqual(all);
  });
});
