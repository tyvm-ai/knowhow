import fs from "fs";
import os from "os";
import path from "path";
import { applyHiddenInput } from "../../../src/services/secrets/prompt";
import { VaultProvider } from "../../../src/services/secrets/providers/VaultProvider";
import { writeConfigFileSecure } from "../../../src/config";

const feed = (...chunks: string[]) => {
  let state: { value: string; done?: "submit" | "cancel" } = { value: "" };
  for (const c of chunks) {
    state = applyHiddenInput(state, c);
    if (state.done) break;
  }
  return state;
};

describe("applyHiddenInput (readHidden key handling)", () => {
  it("strips bracketed-paste markers around a pasted passphrase", () => {
    expect(feed("\x1b[200~Test-Pass-123\x1b[201~", "\r")).toEqual({ value: "Test-Pass-123", done: "submit" });
    expect(feed("\x1b[200~Test-Pass-123\x1b[201~\r")).toEqual({ value: "Test-Pass-123", done: "submit" });
  });

  it("handles a paste with a trailing newline (CRLF) as one submit", () => {
    expect(feed("Test-Pass-123\r\n")).toEqual({ value: "Test-Pass-123", done: "submit" });
  });

  it("ignores arrow keys / lone ESC and supports backspace and Ctrl+U", () => {
    expect(feed("ab\x1b[Dc\x1b", "\x7fd\r")).toEqual({ value: "abd", done: "submit" });
    expect(feed("junk\x15pw\r")).toEqual({ value: "pw", done: "submit" });
  });

  it("cancels on Ctrl+C", () => {
    expect(feed("pw\x03")).toMatchObject({ done: "cancel" });
  });
});

describe("VaultProvider wrong passphrase", () => {
  const originalEnv = { ...process.env };
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-pw-"));
    delete process.env.KNOWHOW_SECRETS_SESSION;
    delete process.env.KNOWHOW_VAULT_PASSPHRASE;
    jest.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => {
    process.env = { ...originalEnv };
    fs.rmSync(root, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  async function seed() {
    const v = new VaultProvider({ dir: path.join(root, "secrets"), getPassphrase: async () => "right" });
    await v.setMany("knowhow", { JWT: "x" });
    delete process.env.KNOWHOW_SECRETS_SESSION;
  }

  it("re-prompts after a typo and then succeeds", async () => {
    await seed();
    const answers = ["typo", "right"];
    const v = new VaultProvider({ dir: path.join(root, "secrets"), getPassphrase: async () => answers.shift()! });
    await expect(v.readGroup("knowhow")).resolves.toEqual({ JWT: "x" });
    expect(answers).toHaveLength(0);
  });

  it("gives up with a clear error after MAX_PASSPHRASE_TRIES", async () => {
    await seed();
    let prompts = 0;
    const v = new VaultProvider({
      dir: path.join(root, "secrets"),
      getPassphrase: async () => {
        prompts++;
        return "nope";
      },
    });
    await expect(v.readGroup("knowhow")).rejects.toThrow(/Wrong passphrase for secrets group 'knowhow'/);
    expect(prompts).toBe(VaultProvider.MAX_PASSPHRASE_TRIES);
  });
});

describe("writeConfigFileSecure", () => {
  it("creates a missing .knowhow directory instead of failing with ENOENT", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-cfg-"));
    const file = path.join(root, ".knowhow", "knowhow.json");
    await writeConfigFileSecure(file, { a: 1 });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ a: 1 });
    fs.rmSync(root, { recursive: true, force: true });
  });
});
