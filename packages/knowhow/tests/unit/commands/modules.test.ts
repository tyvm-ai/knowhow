import * as childProcess from "child_process";

jest.mock("child_process", () => ({
  ...jest.requireActual("child_process"),
  execFileSync: jest.fn(),
  execSync: jest.fn(),
}));
jest.mock("../../../src/config", () => ({
  getConfig: jest.fn(),
  getGlobalConfig: jest.fn(),
  updateConfig: jest.fn(),
  updateGlobalConfig: jest.fn(),
}));

import {
  validateModuleSpec,
  npmInstallToKnowhow,
  confirmModuleInstall,
} from "../../../src/commands/modules";

const execFileSync = childProcess.execFileSync as unknown as jest.Mock;
const execSync = childProcess.execSync as unknown as jest.Mock;

describe("validateModuleSpec (CLI-3)", () => {
  const ok = [
    "left-pad",
    "@tyvm/knowhow-module-script",
    "@tyvm/knowhow-module-script@0.0.4",
    "pkg@latest",
    "pkg@^1.2.3",
    "pkg@~1.2.3",
    "pkg@1.0.0-beta.1",
  ];
  const bad = [
    "",
    "x; touch /tmp/pwn",
    "$(id)",
    "`id`",
    "a b",
    "a&&b",
    "a|b",
    "a>b",
    "--registry=evil",
    "-g",
    "git+https://evil.example/x.git",
    "http://evil.example/x.tgz",
    "https://evil.example/x.tgz",
    "file:../x",
    "npm:other@1",
    "./local",
    "../local",
    "/abs/path",
    "a\nb",
    "a\"b",
    "a'b",
    "x".repeat(300),
  ];
  it.each(ok)("accepts %s", (s) => expect(validateModuleSpec(s)).toBe(true));
  it.each(bad)("rejects %j", (s) => expect(validateModuleSpec(s)).toBe(false));
  it("rejects non-strings", () => {
    expect(validateModuleSpec(undefined)).toBe(false);
    expect(validateModuleSpec({} as any)).toBe(false);
  });
});

describe("npmInstallToKnowhow (CLI-3)", () => {
  beforeEach(() => {
    execFileSync.mockReset();
    execSync.mockReset();
  });

  it("calls execFileSync with an args array and never a shell string", () => {
    npmInstallToKnowhow("@tyvm/pkg@1.0.0", "/tmp/kh dir", { allowScripts: false });
    expect(execSync).not.toHaveBeenCalled();
    expect(execFileSync).toHaveBeenCalledTimes(1);
    const [cmd, args] = execFileSync.mock.calls[0];
    expect(cmd).toMatch(/^npm(\.cmd)?$/);
    expect(args).toEqual([
      "install",
      "--prefix",
      "/tmp/kh dir",
      "@tyvm/pkg@1.0.0",
      "--omit=peer",
    ]);
  });

  it("adds script flags only when allowScripts is set", () => {
    npmInstallToKnowhow("pkg", "/tmp/kh", { allowScripts: true });
    const args = execFileSync.mock.calls[0][1];
    expect(args).toEqual(
      expect.arrayContaining(["--foreground-scripts", "--ignore-scripts=false"])
    );
  });

  it.each(["x; touch /tmp/pwn", "$(id)", "a b", "--registry=evil"])(
    "refuses to run npm for malicious spec %j",
    (spec) => {
      expect(() => npmInstallToKnowhow(spec, "/tmp/kh")).toThrow(/Invalid module spec/);
      expect(execFileSync).not.toHaveBeenCalled();
      expect(execSync).not.toHaveBeenCalled();
    }
  );
});

describe("confirmModuleInstall (CLI-3)", () => {
  const origIsTTY = process.stdin.isTTY;
  afterEach(() => {
    (process.stdin as any).isTTY = origIsTTY;
    jest.restoreAllMocks();
  });

  it("--yes approves without prompting", async () => {
    await expect(confirmModuleInstall(["pkg"], { yes: true })).resolves.toBe(true);
  });

  it("fails closed in a non-interactive session without --yes", async () => {
    (process.stdin as any).isTTY = false;
    await expect(confirmModuleInstall(["pkg"], {})).rejects.toThrow(/--yes/);
  });

  it("rejects invalid specs even with --yes", async () => {
    await expect(confirmModuleInstall(["x;id"], { yes: true })).rejects.toThrow(
      /Invalid module spec/
    );
  });

  it("returns false when the user declines the prompt", async () => {
    (process.stdin as any).isTTY = true;
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    const readline = require("readline");
    jest.spyOn(readline, "createInterface").mockReturnValue({
      question: (_q: string, cb: (a: string) => void) => cb("n"),
      close: () => undefined,
    } as any);
    await expect(confirmModuleInstall(["pkg"], {})).resolves.toBe(false);
  });

  it("returns true when the user accepts the prompt and lists packages", async () => {
    (process.stdin as any).isTTY = true;
    const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const readline = require("readline");
    jest.spyOn(readline, "createInterface").mockReturnValue({
      question: (_q: string, cb: (a: string) => void) => cb("y"),
      close: () => undefined,
    } as any);
    await expect(
      confirmModuleInstall(["pkg-a", "pkg-b"], { allowScripts: true })
    ).resolves.toBe(true);
    const out = log.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(out).toContain("pkg-a");
    expect(out).toContain("pkg-b");
    expect(out).toMatch(/scripts WILL run/);
  });
});
