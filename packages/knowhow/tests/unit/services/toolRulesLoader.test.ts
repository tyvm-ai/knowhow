import fs from "fs";
import os from "os";
import path from "path";
import { ToolsService } from "../../../src/services/Tools";
import { ToolRuleEvaluator } from "../../../src/services/toolRules";
import { loadAndRegisterToolRules, findRepoRuleDirs } from "../../../src/services/toolRulesLoader";

const eq: ToolRuleEvaluator = (expr) => {
  const [k, v] = expr.split("=");
  return ({ args }) => (args as any)?.[k] === v;
};
const doc = (rules: any[]) => JSON.stringify({ version: 1, rules });
const celDoc = (expression: string) =>
  doc([{ tool: "*", phase: "before", action: "validate", expression }]);
const extDoc = (expression: string, evaluator = "eq") =>
  doc([{ tool: "*", phase: "before", action: "validate", evaluator, expression }]);

let root: string, home: string, repo: string;
const writeIn = (dir: string, content: string, name = "tool-policies.json") => {
  fs.mkdirSync(path.join(dir, ".knowhow"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".knowhow", name), content);
};
const writeRoot = (content: string) => writeIn(repo, content);
const svcWithEq = () => {
  const s = new ToolsService();
  s.registerToolRuleEvaluator("eq", eq);
  s.defineTools(
    [{ type: "function", function: { name: "echo", description: "", parameters: { type: "object", properties: { x: { type: "string" } } } } }],
    { echo: (a: any) => a.x }
  );
  return s;
};
const denies = async (s: ToolsService, x = "ok") => {
  try {
    await s.getFunction("echo")({ x });
    return false;
  } catch {
    return true;
  }
};
const load = (s: ToolsService, extra: any = {}) =>
  loadAndRegisterToolRules(s, { cwd: repo, home, ...extra });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rules-"));
  home = path.join(root, "home");
  repo = path.join(root, "repo");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("tool rules loader", () => {
  it("missing files => no layers, calls pass", async () => {
    const s = svcWithEq();
    expect(load(s)).toEqual([]);
    expect(await denies(s)).toBe(false);
  });

  it("repo file (from a nested cwd) and personal layer; both must pass", async () => {
    writeRoot(celDoc("args.x == 'ok'"));
    const nested = path.join(repo, "a", "b");
    fs.mkdirSync(nested, { recursive: true });
    expect(findRepoRuleDirs(nested, home)).toContain(repo);
    let s = svcWithEq();
    expect(load(s, { cwd: nested }).map((l) => l.layer)).toEqual(["repo"]);
    expect(await denies(s, "ok")).toBe(false);
    expect(await denies(s, "no")).toBe(true);

    writeIn(home, celDoc("args.x != 'ok'"));
    s = svcWithEq();
    expect(load(s, { cwd: nested }).map((l) => l.layer)).toEqual(["repo", "personal"]);
    expect(await denies(s, "ok")).toBe(true);
    expect(await denies(s, "no")).toBe(true);
  });

  it("personal-only layer works when no repo file exists", async () => {
    writeIn(home, celDoc("args.x == 'ok'"));
    const s = svcWithEq();
    expect(load(s).map((l) => l.layer)).toEqual(["personal"]);
    expect(await denies(s, "no")).toBe(true);
  });

  it("only reads .knowhow/tool-policies.json; a root knowhow.tool-policies.json is ignored", async () => {
    fs.writeFileSync(path.join(repo, "knowhow.tool-policies.json"), celDoc("false"));
    let s = svcWithEq();
    expect(load(s)).toEqual([]);
    expect(await denies(s, "ok")).toBe(false);

    writeIn(repo, celDoc("args.x == 'ok'"));
    s = svcWithEq();
    expect(load(s).map((l) => path.basename(l.file))).toEqual(["tool-policies.json"]);
    expect(await denies(s, "no")).toBe(true);
    expect(await denies(s, "ok")).toBe(false);
  });

  it.each([
    ["malformed JSON", "{nope"],
    ["bad version", JSON.stringify({ version: 2, rules: [] })],
    ["unknown evaluator", extDoc("x", "missing")],
    ["bad CEL", celDoc("args.x ==")],
  ])("fails closed on %s", async (_n, content) => {
    writeRoot(content);
    const s = svcWithEq();
    const [l] = load(s);
    expect(l.failed).toBe(true);
    await expect(s.getFunction("echo")({ x: "ok" })).rejects.toThrow("Tool policy could not be loaded");
  });

  it("fails closed on a dangling symlink and on a non-directory .knowhow", async () => {
    fs.mkdirSync(path.join(repo, ".knowhow"));
    fs.symlinkSync(path.join(root, "nowhere"), path.join(repo, ".knowhow", "tool-policies.json"));
    let s = svcWithEq();
    expect(load(s)[0].failed).toBe(true);
    expect(await denies(s)).toBe(true);

    fs.rmSync(path.join(repo, ".knowhow"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".knowhow"), "a file");
    s = svcWithEq();
    // ENOTDIR on the fallback path is a failure, not "absent"
    expect(load(s)[0].failed).toBe(true);
  });

  it("repo file cannot select extension evaluators unless the user opted in", async () => {
    writeRoot(extDoc("x=ok"));
    let s = svcWithEq();
    expect(load(s)[0].failed).toBe(true);
    s = svcWithEq();
    expect(load(s, { allowRepoExtensionEvaluators: true })[0].failed).toBe(false);
    expect(await denies(s, "no")).toBe(true);
    expect(await denies(s, "ok")).toBe(false);

    // opt-in comes from the personal config only
    writeIn(home, JSON.stringify({ toolRules: { allowRepoExtensionEvaluators: true } }), "knowhow.json");
    s = svcWithEq();
    expect(load(s)[0].failed).toBe(false);
    fs.rmSync(path.join(home, ".knowhow", "knowhow.json"));
    writeIn(repo, JSON.stringify({ toolRules: { allowRepoExtensionEvaluators: true } }), "knowhow.json");
    s = svcWithEq();
    expect(load(s)[0].failed).toBe(true);
  });

  it("personal layer may use registered evaluators; cwd === home never drops it", async () => {
    writeIn(home, extDoc("x=ok"));
    const s = svcWithEq();
    expect(load(s, { cwd: home }).map((l) => l.layer)).toEqual(["personal"]);
    expect(await denies(s, "no")).toBe(true);
  });

  it("reload replaces earlier layers", async () => {
    writeRoot(celDoc("args.x == 'ok'"));
    const s = svcWithEq();
    load(s);
    fs.rmSync(path.join(repo, ".knowhow", "tool-policies.json"));
    load(s);
    expect(s.getToolRulesIds()).toEqual([]);
    expect(await denies(s, "no")).toBe(false);
  });
});
