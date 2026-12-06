import * as fs from "fs";
import * as os from "os";
import * as path from "path";

jest.mock("../../src/utils", () => ({ execAsync: jest.fn() }));
jest.mock("../../src/config", () => ({ updateConfig: jest.fn() }));

import { execFileAsync } from "../../src/utils/execFileAsync";
import { assertDockerId } from "../../src/services/DockerService";

const SRC = path.join(__dirname, "../../src");

/** Files fixed for CLI-3: they must never build a shell string with interpolation. */
const FIXED_FILES = [
  "chat/modules/ClipboardImageModule.ts",
  "agents/tools/ycmd/installer.ts",
  "services/DockerService.ts",
  "services/MediaProcessorService.ts",
  "services/conversion/ConversionService.ts",
  "dataset/diffs/generate.ts",
  // sf4: argv-only now (see utils/lintCommand.ts); the file name is never part of a shell string.
  "agents/tools/lintFile.ts",
  "plugins/LinterPlugin.ts",
  "plugins/tmux.ts",
  "commands/hash.ts",
];

/** sf4: these must not run anything through a shell string at all. */
const NO_SHELL_FILES = ["agents/tools/lintFile.ts", "plugins/LinterPlugin.ts", "plugins/tmux.ts", "commands/hash.ts"];

/**
 * Intentional shell features (documented in sf3-cli.md): the user/config explicitly supplies a shell
 * command line. They are allow-listed here so a NEW interpolated exec elsewhere fails this test.
 */
const INTENTIONAL_SHELL = new Set([
  "chat/modules/ShellCommandModule.ts", // user typed `!cmd` in chat
  "plugins/exec.ts", // exec plugin: user/agent shell tool
  "agents/tools/execCommand.ts", // agent shell tool (sandbox/consent gated)
  "services/AppPublish.ts", // config-supplied publish command
  "microphone.ts", // user-configured mic command ($1 validated)
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

/** Strip comments so the doc comments mentioning `execSync` don't trip the scan. */
function stripComments(src: string) {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

// exec/execSync/execAsync/execPromise( <whitespace> `template with ${...}`   or   "..." + x
const SHELL_CALL = /\b(?:execSync|execAsync|exec|execPromise)\(\s*(?:`[^`]*\$\{|["'][^"']*["']\s*\+|[a-zA-Z_][\w.]*\s*[,)])/;
const SHELL_TEMPLATE_CALL = /\b(?:execSync|execAsync|exec|execPromise)\(\s*`[^`]*\$\{/;

describe("CLI-3: no interpolated shell strings", () => {
  it.each(FIXED_FILES)("%s has no exec/execSync/execAsync with template interpolation", (rel) => {
    const code = stripComments(fs.readFileSync(path.join(SRC, rel), "utf8"));
    expect(code).not.toMatch(SHELL_TEMPLATE_CALL);
    // and no `execSync(variable)` style calls built elsewhere in these files
    expect(code).not.toMatch(/\b(?:execSync|execAsync|exec)\(\s*[a-zA-Z_]\w*\s*[,)]/);
  });

  it.each(NO_SHELL_FILES)("%s has no shell:true / execCommand / execSync / execAsync", (rel) => {
    const code = stripComments(fs.readFileSync(path.join(SRC, rel), "utf8"));
    expect(code).not.toMatch(/shell:\s*true/);
    expect(code).not.toMatch(/\b(?:execCommand|execSync|execAsync|exec)\(/);
  });

  it("no source file outside the documented intentional-shell list interpolates into a shell exec", () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      const rel = path.relative(SRC, file).split(path.sep).join("/");
      if (rel.startsWith("worker.ts") || rel.startsWith("workers/")) continue; // owned by CLI-1 (sf3-worker-tools)
      if (INTENTIONAL_SHELL.has(rel)) continue;
      const code = stripComments(fs.readFileSync(file, "utf8"));
      if (SHELL_TEMPLATE_CALL.test(code)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });

  it("intentional-shell allow-list entries still exist (keeps the list honest)", () => {
    for (const rel of INTENTIONAL_SHELL) {
      expect(fs.existsSync(path.join(SRC, rel))).toBe(true);
    }
  });

  it("DockerService / ycmd installer / clipboard use argv based exec", () => {
    const docker = fs.readFileSync(path.join(SRC, "services/DockerService.ts"), "utf8");
    // argv array (never a shell string); an options arg is allowed: --sandbox passes secrets via `env`, not argv
    expect(docker).toMatch(/execFileAsync\("docker", dockerArgs[,)]/);
    expect(docker).not.toMatch(/docker (stop|rm|run) \$\{/);
    const ycmd = fs.readFileSync(path.join(SRC, "agents/tools/ycmd/installer.ts"), "utf8");
    expect(ycmd).toMatch(/execFileSync\('git', \['clone'/);
    const clip = fs.readFileSync(path.join(SRC, "chat/modules/ClipboardImageModule.ts"), "utf8");
    expect(clip).toMatch(/execFileAsync\("osascript"/);
    expect(clip).not.toMatch(/KNOWHOW_CLIP_OUT.*\$\{/);
  });

  // keep SHELL_CALL referenced so the broader pattern remains available for future tightening
  it("pattern sanity", () => {
    expect(SHELL_CALL.test("execSync(`git ${x}`)")).toBe(true);
    expect(SHELL_TEMPLATE_CALL.test("execFileSync('git', [x])")).toBe(false);
    expect(SHELL_TEMPLATE_CALL.test("execAsync(`docker stop ${id}`)")).toBe(true);
  });
});

describe("execFileAsync (argv, no shell)", () => {
  it("passes metacharacters as literal arguments", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kh-exec-"));
    const marker = path.join(dir, "pwned");
    try {
      const evil = `x"; touch ${marker}; echo "`;
      const { stdout } = await execFileAsync(process.execPath, ["-e", "process.stdout.write(process.argv[1])", evil]);
      expect(stdout).toBe(evil);
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects with stdout/stderr on non-zero exit", async () => {
    await expect(
      execFileAsync(process.execPath, ["-e", "console.error('boom'); process.exit(3)"])
    ).rejects.toMatchObject({ code: 3, stderr: expect.stringContaining("boom") });
  });

  it("supports buffer encoding", async () => {
    const { stdout } = await execFileAsync(process.execPath, ["-e", "process.stdout.write(Buffer.from([1,2,3]))"], {
      encoding: "buffer",
    });
    expect(Buffer.isBuffer(stdout)).toBe(true);
    expect([...stdout]).toEqual([1, 2, 3]);
  });
});

describe("assertDockerId", () => {
  it.each(["abc123", "knowhow-worker-1a2b3c4d", "a.b_c-d"])("accepts %s", (id) => {
    expect(assertDockerId(id)).toBe(id);
  });
  it.each(["", "a b", "a;rm -rf /", "$(id)", "-rf", "a`id`", "a\nb", "../x", "x".repeat(200)])(
    "rejects %j",
    (id) => {
      expect(() => assertDockerId(id)).toThrow(/Invalid docker container id/);
    }
  );
});
