import { SecretRedactor } from "../../../../src/services/secrets/Redactor";
import { publicValueReason } from "../../../../src/services/secrets/patterns";

const EMAIL = "someone.person@example.com";
const KEY = "fake-secret-value-1234567890";

describe("secrets allowlist (public / non-sensitive values)", () => {
  it("classifies plainly public values", () => {
    expect(publicValueReason(EMAIL)).toBe("email");
    expect(publicValueReason("https://jira.example.com")).toBe("url");
    expect(publicValueReason("jira.example.com")).toBe("hostname");
    expect(publicValueReason("0x" + "a".repeat(40))).toBe("public address");
    expect(publicValueReason("https://user:pw-1234567890@db.example.com")).toBeUndefined();
    expect(publicValueReason(KEY)).toBeUndefined();
  });

  it("addGroup skips public names and public-looking values by default", () => {
    const r = new SecretRedactor({ env: false, patterns: false });
    const n = r.addGroup(
      "work",
      { TVM_EMAIL: EMAIL, JIRA_USER: "micah-user-name-1234", JIRA_HOST: "jira.example.com", JIRA_API_TOKEN: KEY },
      { public: ["JIRA_USER"] }
    );
    expect(n).toBe(1);
    expect(r.listLabels()).toEqual(["vault://work/JIRA_API_TOKEN"]);
    expect(r.redact(`${EMAIL} micah-user-name-1234 ${KEY}`)).toBe(
      `${EMAIL} micah-user-name-1234 [REDACTED:vault://work/JIRA_API_TOKEN]`
    );
  });

  it("all:true tracks public-looking values, but never names marked public", () => {
    const r = new SecretRedactor({ env: false, patterns: false });
    expect(r.addGroup("work", { TVM_EMAIL: EMAIL, OTHER_EMAIL: "other.person@example.com" }, { all: true, public: ["TVM_EMAIL"] })).toBe(1);
    expect(r.redact(EMAIL)).toBe(EMAIL);
  });

  it("keeps public-looking values under credential-like names", () => {
    const r = new SecretRedactor({ env: false, patterns: false });
    expect(r.addGroup("x", { SERVICE_PASSWORD: "admin.example.com" })).toBe(1);
  });

  it("ignore() accepts refs, bare names, globs and secret:// and forgets tracked values", () => {
    const r = new SecretRedactor({ env: false, patterns: false });
    r.add("vault://ygg/YGG_USERNAME", "ygg-user-name-abcdef");
    r.add("env://JIRA_USER", "jira-user-name-abcdef");
    r.add("vault://ygg/YGG_PAYOUT_EMAIL_X", "payout-value-abcdefgh");
    r.add("vault://ai/OPENAI_API_KEY", KEY);
    r.ignore(["secret://ygg/YGG_USERNAME", "JIRA_USER", "vault://ygg/*_EMAIL_X"]);
    expect(r.listLabels()).toEqual(["vault://ai/OPENAI_API_KEY"]);
    expect(r.isIgnored("env://JIRA_USER")).toBe(true);
    expect(r.isIgnored("vault://ygg/YGG_USERNAME")).toBe(true);
    expect(r.redact("ygg-user-name-abcdef jira-user-name-abcdef")).toBe("ygg-user-name-abcdef jira-user-name-abcdef");
    // later adds of ignored labels are skipped
    expect(r.add("env://JIRA_USER", "another-jira-user-xyz")).toBeFalsy();
    expect(r.redact(KEY)).toBe("[REDACTED:vault://ai/OPENAI_API_KEY]");
  });

  it("does not redact a public value even when added under another label", () => {
    const r = new SecretRedactor({ env: false, patterns: false });
    r.addGroup("work", { TVM_EMAIL: "public-ish-value-12345" }, { public: ["TVM_EMAIL"] });
    r.add("env://SOME_TOKEN", "public-ish-value-12345");
    expect(r.redact("public-ish-value-12345")).toBe("public-ish-value-12345");
  });
});
