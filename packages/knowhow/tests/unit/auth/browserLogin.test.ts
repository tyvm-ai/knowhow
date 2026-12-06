import * as childProcess from "child_process";

const mockPlatform = jest.fn();
jest.mock("os", () => ({
  ...jest.requireActual("os"),
  platform: (...a: any[]) => mockPlatform(...a),
}));

jest.mock("child_process", () => ({
  ...jest.requireActual("child_process"),
  execFile: jest.fn((_cmd: string, _args: string[], _opts: any, cb: any) => cb(null)),
  exec: jest.fn(),
  execSync: jest.fn(),
}));

import {
  openBrowser,
  validateBrowserUrl,
  getOpenBrowserCommand,
} from "../../../src/auth/browserLogin";

const execFile = childProcess.execFile as unknown as jest.Mock;
const exec = childProcess.exec as unknown as jest.Mock;

describe("openBrowser (CLI-7)", () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    execFile.mockClear();
    exec.mockClear();
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    mockPlatform.mockReset();
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ["darwin", "open", ["https://app.example.com/login?s=1"]],
    ["linux", "xdg-open", ["https://app.example.com/login?s=1"]],
    [
      "win32",
      "rundll32",
      ["url.dll,FileProtocolHandler", "https://app.example.com/login?s=1"],
    ],
  ])("uses execFile with an args array on %s", async (platform, cmd, args) => {
    mockPlatform.mockReturnValue(platform);
    await openBrowser("https://app.example.com/login?s=1");
    expect(exec).not.toHaveBeenCalled();
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFile.mock.calls[0][0]).toBe(cmd);
    expect(execFile.mock.calls[0][1]).toEqual(args);
    // never routed through a shell
    expect(execFile.mock.calls[0][2]?.shell).toBeUndefined();
  });

  it("passes shell metacharacters as one literal argv element", async () => {
    mockPlatform.mockReturnValue("linux");
    const url = "https://app.example.com/a?x=$(id)`id`;rm%20-rf%20~&y=|z\"'";
    await openBrowser(url);
    expect(execFile).toHaveBeenCalledTimes(1);
    const args = execFile.mock.calls[0][1] as string[];
    expect(args).toHaveLength(1);
    expect(args[0].startsWith("https://app.example.com/a?x=")).toBe(true);
    expect(exec).not.toHaveBeenCalled();
  });

  it.each([
    "https://x.example.com/ ; rm -rf ~ #",
    "https://x.example.com/\nrm -rf ~",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "ftp://x.example.com/",
    "not a url",
    "",
  ])("rejects %j without launching anything (warning only)", async (url) => {
    mockPlatform.mockReturnValue("darwin");
    await expect(openBrowser(url)).resolves.toBeUndefined();
    expect(execFile).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
  });

  it("treats a failed launch as a warning, not an error", async () => {
    mockPlatform.mockReturnValue("linux");
    execFile.mockImplementationOnce((_c: string, _a: string[], _o: any, cb: any) =>
      cb(new Error("spawn xdg-open ENOENT"))
    );
    await expect(openBrowser("https://app.example.com/")).resolves.toBeUndefined();
    expect(warnSpy.mock.calls[0][0]).toMatch(/Could not automatically open browser/);
  });
});

describe("validateBrowserUrl / getOpenBrowserCommand", () => {
  it("accepts http and https and normalizes", () => {
    expect(validateBrowserUrl("http://localhost:3000/x")).toBe("http://localhost:3000/x");
    expect(validateBrowserUrl("https://a.example.com")).toBe("https://a.example.com/");
  });
  it("rejects other schemes", () => {
    expect(() => validateBrowserUrl("javascript:alert(1)")).toThrow();
    expect(() => validateBrowserUrl("file:///etc/passwd")).toThrow(/non-http/);
  });
  it("falls back to xdg-open for unknown platforms", () => {
    expect(getOpenBrowserCommand("freebsd", "https://a/").command).toBe("xdg-open");
  });
});
