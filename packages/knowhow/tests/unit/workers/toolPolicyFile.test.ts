import fs from "fs";
import os from "os";
import path from "path";
import { loadWorkerToolPolicy } from "../../../src/workers/toolPolicy";
import { evaluatePolicy } from "../../../src/services/toolPolicy";

describe("loadWorkerToolPolicy", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khpol-"));

  it("returns undefined when not configured", () => {
    expect(loadWorkerToolPolicy(undefined)).toBeUndefined();
    expect(loadWorkerToolPolicy({})).toBeUndefined();
  });

  it("loads a rules array from a file relative to cwd", () => {
    fs.writeFileSync(
      path.join(dir, "policy.json"),
      JSON.stringify([{ tool: "execCommand", allow: [{ command: "gh pr list", cwd: dir }] }])
    );
    const p = loadWorkerToolPolicy({ toolPolicyFile: "policy.json" }, dir)!;
    expect(evaluatePolicy(p, "execCommand", { command: "gh pr list", cwd: dir }).allowed).toBe(true);
    expect(evaluatePolicy(p, "execCommand", { command: "ls", cwd: dir }).allowed).toBe(false);
  });

  it("combines inline + file with AND", () => {
    fs.writeFileSync(path.join(dir, "p2.json"), JSON.stringify({ rules: [{ tool: "readFile" }] }));
    const p = loadWorkerToolPolicy(
      { toolPolicy: [{ tool: "readFile", allow: [{ filePath: "a" }] }, { tool: "writeFile" }], toolPolicyFile: "p2.json" },
      dir
    )!;
    expect(evaluatePolicy(p, "readFile", { filePath: "a" }).allowed).toBe(true);
    expect(evaluatePolicy(p, "readFile", { filePath: "b" }).allowed).toBe(false);
    expect(evaluatePolicy(p, "writeFile", {}).allowed).toBe(false);
  });

  it("rejects invalid policies and missing files", () => {
    expect(() => loadWorkerToolPolicy({ toolPolicy: [{ tool: "execCommand" }] })).toThrow();
    expect(() => loadWorkerToolPolicy({ toolPolicyFile: "nope.json" }, dir)).toThrow(/not found/);
  });
});
