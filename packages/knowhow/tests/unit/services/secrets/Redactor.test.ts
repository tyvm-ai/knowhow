import { SecretRedactor, redactionDisabledByEnv } from "../../../../src/services/secrets/Redactor";
import { classifyEnvEntry, parseEnvFile, sensitiveEnvironment } from "../../../../src/services/secrets/patterns";

const FAKE = "fake-secret-value-1234567890";
const VAULT = "vault-only-value-abcdefgh";

describe("SecretRedactor", () => {
  const saved = process.env.KNOWHOW_REDACT_SECRETS;
  afterEach(() => {
    if (saved === undefined) delete process.env.KNOWHOW_REDACT_SECRETS;
    else process.env.KNOWHOW_REDACT_SECRETS = saved;
  });

  it("redacts sensitive env values (and ignores non-sensitive names)", () => {
    const env = { MY_API_KEY: FAKE, HOME_DIR: "/home/someone-long-path" };
    const r = new SecretRedactor({ patterns: false, envSource: () => env });
    expect(r.redact(`grep output: MY_API_KEY=${FAKE}`)).toBe("grep output: MY_API_KEY=[REDACTED:env://MY_API_KEY]");
    expect(r.redact("cd /home/someone-long-path")).toBe("cd /home/someone-long-path");
  });

  it("redacts vault group values with their reference", () => {
    const r = new SecretRedactor({ env: false, patterns: false });
    expect(r.addGroup("ai", { XAI_API_KEY: VAULT })).toBe(1);
    expect(r.redact(`key is ${VAULT}.`)).toBe("key is [REDACTED:vault://ai/XAI_API_KEY].");
    expect(r.listLabels()).toEqual(["vault://ai/XAI_API_KEY"]);
    expect(r.size).toBe(1);
  });

  it("skips short values and placeholders", () => {
    const r = new SecretRedactor({ env: false, patterns: false });
    expect(r.add("short", "abc123")).toBe(false);
    expect(r.add("ph", "changeme")).toBe(false);
    expect(r.add("ph2", "your-api-key-here")).toBe(false);
    expect(r.size).toBe(0);
    expect(r.redact("abc123 changeme")).toBe("abc123 changeme");
  });

  it("redacts URL-encoded, base64 and JSON-escaped variants", () => {
    const special = 'p@ss/word+"quoted"=1';
    const r = new SecretRedactor({ env: false, patterns: false });
    r.add("env://DB_PASSWORD", special);
    expect(r.redact(`u=${encodeURIComponent(special)}`)).toBe("u=[REDACTED:env://DB_PASSWORD]");
    expect(r.redact(Buffer.from(special).toString("base64"))).toBe("[REDACTED:env://DB_PASSWORD]");
    expect(r.redact(JSON.stringify({ v: special }))).toBe('{"v":"[REDACTED:env://DB_PASSWORD]"}');
  });

  it("prefers the longest value when values overlap", () => {
    const r = new SecretRedactor({ env: false, patterns: false });
    r.add("short", "abcdefgh12");
    r.add("long", "abcdefgh12345678");
    expect(r.redact("abcdefgh12345678")).toBe("[REDACTED:long]");
  });

  it("matches well-known token shapes", () => {
    const r = new SecretRedactor({ env: false });
    const gh = "ghp_" + "A".repeat(36);
    const ant = "sk-ant-api03-" + "b".repeat(48);
    expect(r.redact(`token ${gh} and ${ant}`)).toBe("token [REDACTED:github-token] and [REDACTED:anthropic-key]");
    // not inside base64 blobs
    const blob = "QUJD" + gh + "Zm9v";
    expect(r.redact(blob)).toBe(blob);
  });

  it("redacts nested messages deeply and reports labels", () => {
    const r = new SecretRedactor({ env: false, patterns: false });
    r.add("env://OPENAI_API_KEY", FAKE);
    const msg = {
      role: "assistant",
      content: [{ type: "text", text: `here ${FAKE}` }],
      reasoning: `thinking about ${FAKE}`,
      tool_calls: [{ id: "1", type: "function", function: { name: "x", arguments: JSON.stringify({ k: FAKE }) } }],
    };
    const res = r.redactDeep(msg);
    expect(res.count).toBe(3);
    expect(res.labels).toEqual({ "env://OPENAI_API_KEY": 3 });
    expect(JSON.stringify(res.value)).not.toContain(FAKE);
    // original untouched; unchanged input returns the same object
    expect(msg.reasoning).toContain(FAKE);
    const clean = { role: "user", content: "nothing here" };
    expect(r.redactDeep(clean).value).toBe(clean);
  });

  it("honours the opt-out (env and setEnabled) except when forced", () => {
    const r = new SecretRedactor({ env: false, patterns: false });
    r.add("x", FAKE);
    process.env.KNOWHOW_REDACT_SECRETS = "0";
    expect(redactionDisabledByEnv()).toBe(true);
    expect(r.redact(FAKE)).toBe(FAKE);
    expect(r.redactDeep({ a: FAKE }, { force: true }).count).toBe(1);
    delete process.env.KNOWHOW_REDACT_SECRETS;
    expect(r.redact(FAKE)).toBe("[REDACTED:x]");
    r.setEnabled(false);
    expect(r.redact(FAKE)).toBe(FAKE);
  });

  it("polls registered sources", () => {
    const r = new SecretRedactor({ env: false, patterns: false });
    r.addSource(() => ({ "vault://g/N": VAULT }));
    expect(r.redact(VAULT)).toBe("[REDACTED:vault://g/N]");
  });

  it("parses env files and filters sensitive env", () => {
    const parsed = parseEnvFile(`# c\nexport A_TOKEN="${FAKE}"\nB=plain # comment\nexport C_KEY='q v'\n`);
    expect(parsed).toEqual({ A_TOKEN: FAKE, B: "plain", C_KEY: "q v" });
    expect(sensitiveEnvironment({ A_TOKEN: FAKE, PATH: FAKE, X_SECRET: "short" }).map((e) => e.name)).toEqual(["A_TOKEN"]);
  });

  it("classifies env-file entries (paths, urls, emails are not secrets)", () => {
    const yes = (n: string, v: string) => expect([n, classifyEnvEntry(n, v).secret]).toEqual([n, true]);
    const no = (n: string, v: string) => expect([n, classifyEnvEntry(n, v).secret]).toEqual([n, false]);
    no("PATH", "/usr/local/bin:/usr/bin:/bin");
    no("GOPATH", "/Users/someone/go");
    no("FZF_DEFAULT_COMMAND", "rg --files --hidden");
    no("KNOWHOW_API_URL", "https://api.example.com");
    no("JIRA_HOST", "example.atlassian.net");
    no("JIRA_USER", "someone@example.com");
    no("CONTRACT_ADDRESS", "0x" + "a1".repeat(20));
    no("GALLERIES", "$HOME/galleries");
    yes("OPENAI_API_KEY", "sk-fake-" + "x1".repeat(20));
    yes("PRIV_KEY", "abcdef0123456789abcdef");
    yes("YGG_JWT", "eyJhbGciOiJIUzI1NiJ9.fake.sig123");
    yes("AXIE_RPC", "https://rpc.example.com/v2/abcDEF1234567890abcdef12");
    yes("DB_URL", "postgres://user:hunter2hunter2@db.example.com/app");
    yes("WEIRD_NAME", "Zx9Qw8Er7Ty6Ui5Op4");
  });
});
