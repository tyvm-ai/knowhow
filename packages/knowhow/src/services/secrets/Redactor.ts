import {
  MIN_SECRET_LENGTH,
  PLACEHOLDER_VALUE,
  SENSITIVE_ENV_NAME,
  TOKEN_PATTERNS,
  isSecretCandidate,
  publicValueReason,
} from "./patterns";

/**
 * Replaces known secret values (and well-known token shapes) in text with
 * `[REDACTED:<label>]` markers, where the label is the reference an agent can
 * use instead of the value (e.g. `env://OPENAI_API_KEY`, `vault://ai/XAI_API_KEY`).
 *
 * Redaction only changes what is *shown* (tool results, model messages, logs,
 * saved sessions, remote sync). Tools still execute with the real values.
 */
export interface RedactResult<T> {
  value: T;
  /** Number of replacements */
  count: number;
  /** label → replacements (never the values) */
  labels: Record<string, number>;
}

export interface RedactorOptions {
  /** Also match TOKEN_PATTERNS (default true) */
  patterns?: boolean;
  /** Seed with sensitive process.env values (default true) */
  env?: boolean;
  /** Env source (default process.env, read lazily) */
  envSource?: () => Record<string, string | undefined>;
}

export function redactionDisabledByEnv(env: Record<string, string | undefined> = process.env) {
  const v = (env.KNOWHOW_REDACT_SECRETS || "").trim().toLowerCase();
  return v === "0" || v === "false" || v === "off" || v === "no";
}

function escapeRegex(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class SecretRedactor {
  /** value → label */
  private values = new Map<string, string>();
  private matcher?: RegExp | null;
  private envSnapshot?: string;
  private envLabels = new Set<string>();
  private _enabled: boolean;
  readonly usePatterns: boolean;
  private useEnv: boolean;
  private envSource: () => Record<string, string | undefined>;
  private sources: Array<() => Record<string, string> | void> = [];
  private lastRefresh = 0;
  /** Minimum interval between env / source refreshes (ms) */
  refreshIntervalMs = 2000;
  /** Allowlisted (public / non-sensitive) refs, names and glob patterns */
  private ignored = new Set<string>();
  /** Values seen under an allowlisted ref: never redacted, whatever label they come with */
  private publicValues = new Set<string>();

  constructor(options: RedactorOptions = {}) {
    this.usePatterns = options.patterns !== false;
    this.useEnv = options.env !== false;
    this.envSource = options.envSource || (() => process.env);
    this._enabled = !redactionDisabledByEnv();
  }

  get enabled() {
    return this._enabled && !redactionDisabledByEnv();
  }

  setEnabled(enabled: boolean) {
    this._enabled = enabled;
  }

  /** Number of tracked raw values (encoded variants excluded). */
  get size() {
    let n = 0;
    for (const label of this.values.values()) if (!label.endsWith("#encoded")) n++;
    return n;
  }

  /** Labels of tracked values (never values). */
  listLabels() {
    return [...new Set([...this.values.values()].map((l) => l.replace(/#encoded$/, "")))].sort();
  }

  /**
   * Track a secret value. Values shorter than 8 characters or that look like
   * placeholders are ignored (too many false positives). URL-encoded and
   * base64 variants are tracked too.
   */
  add(label: string, value: unknown) {
    if (!isSecretCandidate(value)) return false;
    const v = value.trim();
    if (this.isIgnored(label)) {
      this.markPublicValue(v);
      return false;
    }
    if (this.publicValues.has(v)) return false;
    const set = (val: string, lbl: string) => {
      if (val.length < MIN_SECRET_LENGTH) return;
      const existing = this.values.get(val);
      if (existing && !existing.endsWith("#encoded")) return; // first real label wins
      this.values.set(val, lbl);
      this.matcher = undefined;
    };
    set(v, label);
    if (v !== value) set(value as string, label);
    const variants = new Set<string>();
    try {
      variants.add(encodeURIComponent(v));
    } catch {
      // lone surrogate etc.
    }
    variants.add(Buffer.from(v, "utf8").toString("base64"));
    variants.add(Buffer.from(v, "utf8").toString("base64").replace(/=+$/, ""));
    variants.add(JSON.stringify(v).slice(1, -1)); // JSON-escaped form
    for (const variant of variants) if (variant !== v) set(variant, `${label}#encoded`);
    return true;
  }

  /**
   * Allowlist public / non-sensitive entries so they are never redacted, e.g.
   * `vault://work/TVM_EMAIL`, `env://JIRA_USER`, a bare name (`JIRA_USER`,
   * matches any source) or a glob (`vault://ygg/*_EMAIL`). Values already
   * tracked under a matching label are forgotten.
   */
  ignore(...refs: Array<string | string[] | undefined>) {
    let n = 0;
    for (const ref of refs.flat()) {
      const r = (ref || "").trim().replace(/^secret:\/\//i, "vault://");
      if (!r || this.ignored.has(r)) continue;
      this.ignored.add(r);
      n++;
    }
    if (!n) return 0;
    for (const [value, label] of [...this.values]) {
      if (!label.endsWith("#encoded") && this.isIgnored(label)) this.markPublicValue(value);
    }
    return n;
  }

  /** Allowlisted refs/names (never values). */
  listIgnored() {
    return [...this.ignored].sort();
  }

  /** True when a label (`vault://group/NAME`, `env://NAME`) is allowlisted. */
  isIgnored(label: string) {
    if (!this.ignored.size) return false;
    const base = label.replace(/#encoded$/, "");
    const name = base.replace(/^[a-z]+:\/\//i, "").split("/").pop() || base;
    for (const ref of this.ignored) {
      if (ref === base || ref === name) return true;
      if (ref.includes("*")) {
        const re = new RegExp(`^${ref.split("*").map(escapeRegex).join(".*")}$`);
        if (re.test(base) || re.test(name)) return true;
      }
    }
    return false;
  }

  /** Never redact this value (and drop it, plus its encoded variants, if tracked). */
  private markPublicValue(value: string) {
    const v = value.trim();
    this.publicValues.add(v);
    let removed = false;
    const variants = new Set([v]);
    try {
      variants.add(encodeURIComponent(v));
    } catch {
      // ignore
    }
    variants.add(Buffer.from(v, "utf8").toString("base64"));
    variants.add(Buffer.from(v, "utf8").toString("base64").replace(/=+$/, ""));
    variants.add(JSON.stringify(v).slice(1, -1));
    for (const variant of variants) if (this.values.delete(variant)) removed = true;
    if (removed) this.matcher = undefined;
  }

  /** Track many values: `{ label: value }` */
  addMany(entries: Record<string, unknown>) {
    let n = 0;
    for (const [label, value] of Object.entries(entries)) if (this.add(label, value)) n++;
    return n;
  }

  /** Track sensitive-looking env entries (labels `env://NAME`). */
  addEnv(env: Record<string, string | undefined> = process.env, opts: { all?: boolean } = {}) {
    let n = 0;
    for (const [name, value] of Object.entries(env)) {
      if (!opts.all && !SENSITIVE_ENV_NAME.test(name)) continue;
      if (this.add(`env://${name}`, value)) {
        this.envLabels.add(`env://${name}`);
        n++;
      }
    }
    return n;
  }

  /**
   * Track the values of a vault group (labels `vault://group/NAME`).
   * Entries named in `opts.public` (the group's non-sensitive list) are
   * allowlisted. Unless `opts.all`, values that are plainly public (emails,
   * URLs/hosts without credentials, 0x addresses) are skipped too, except
   * under a credential-like name (…_API_KEY, …_PASSWORD).
   */
  addGroup(group: string, values: Record<string, string>, opts: { public?: string[]; all?: boolean } = {}) {
    const pub = new Set(opts.public || []);
    let n = 0;
    for (const [name, value] of Object.entries(values)) {
      const label = `vault://${group}/${name}`;
      if (pub.has(name)) {
        this.ignore(label);
        if (typeof value === "string" && value.trim()) this.markPublicValue(value);
        continue;
      }
      if (!opts.all && typeof value === "string" && !SENSITIVE_ENV_NAME.test(name) && publicValueReason(value)) continue;
      if (this.add(label, value)) n++;
    }
    return n;
  }

  /** Forget all tracked values. */
  clear() {
    this.values.clear();
    this.matcher = undefined;
    this.envSnapshot = undefined;
    this.envLabels.clear();
    this.lastRefresh = 0;
  }

  /**
   * Register a synchronous source of `{ label: value }` pairs that is polled
   * (throttled) before redacting, e.g. already-unlocked vault session groups.
   * Sources must never prompt.
   */
  addSource(source: () => Record<string, string> | void) {
    this.sources.push(source);
    this.lastRefresh = 0;
  }

  /** Force the next redaction to re-read env and sources. */
  invalidate() {
    this.lastRefresh = 0;
  }

  /** Re-scan process.env (when it changed) and registered sources; throttled. */
  private refresh() {
    const now = Date.now();
    if (this.lastRefresh && now - this.lastRefresh < this.refreshIntervalMs) return;
    this.lastRefresh = now;
    for (const source of this.sources) {
      try {
        const entries = source();
        if (entries) this.addMany(entries);
      } catch {
        // sources are best effort
      }
    }
    if (!this.useEnv) return;
    const env = this.envSource();
    let fp = "";
    for (const name of Object.keys(env)) {
      if (SENSITIVE_ENV_NAME.test(name)) fp += `${name}:${(env[name] || "").length};`;
    }
    if (fp === this.envSnapshot) return;
    this.envSnapshot = fp;
    this.addEnv(env);
  }

  private getMatcher(): RegExp | null {
    this.refresh();
    if (this.matcher !== undefined) return this.matcher;
    if (!this.values.size) return (this.matcher = null);
    // Longest first so a value containing another is replaced whole.
    const keys = [...this.values.keys()].sort((a, b) => b.length - a.length);
    this.matcher = new RegExp(keys.map(escapeRegex).join("|"), "g");
    return this.matcher;
  }

  /** Redact a string. */
  redactString(text: string): RedactResult<string> {
    const labels: Record<string, number> = {};
    let count = 0;
    if (typeof text !== "string" || text.length < MIN_SECRET_LENGTH) return { value: text, count, labels };
    let out = text;
    const matcher = this.getMatcher();
    if (matcher) {
      matcher.lastIndex = 0;
      out = out.replace(matcher, (m) => {
        const label = (this.values.get(m) || "secret").replace(/#encoded$/, "");
        labels[label] = (labels[label] || 0) + 1;
        count++;
        return `[REDACTED:${label}]`;
      });
    }
    if (this.usePatterns) {
      for (const { label, pattern } of TOKEN_PATTERNS) {
        pattern.lastIndex = 0;
        out = out.replace(pattern, (m) => {
          if (PLACEHOLDER_VALUE.test(m)) return m;
          labels[label] = (labels[label] || 0) + 1;
          count++;
          return `[REDACTED:${label}]`;
        });
      }
    }
    return { value: out, count, labels };
  }

  /** Redact a string, returning just the text. No-op when disabled. */
  redact(text: string): string {
    if (!this.enabled) return text;
    return this.redactString(text).value;
  }

  /**
   * Deeply redact any JSON-like value (messages, tool results, session files):
   * every string (content parts, tool_call arguments, reasoning fields, …) is
   * redacted. Returns a copy only when something changed.
   */
  redactDeep<T>(input: T, opts: { force?: boolean } = {}): RedactResult<T> {
    const labels: Record<string, number> = {};
    let count = 0;
    if (!opts.force && !this.enabled) return { value: input, count, labels };
    const seen = new WeakMap<object, any>();
    const walk = (v: any): any => {
      if (typeof v === "string") {
        const r = this.redactString(v);
        if (!r.count) return v;
        count += r.count;
        for (const [k, n] of Object.entries(r.labels)) labels[k] = (labels[k] || 0) + n;
        return r.value;
      }
      if (!v || typeof v !== "object") return v;
      if (Buffer.isBuffer(v) || v instanceof Date || ArrayBuffer.isView(v)) return v;
      if (seen.has(v)) return seen.get(v);
      if (Array.isArray(v)) {
        let changed = false;
        const out: any[] = new Array(v.length);
        seen.set(v, v);
        for (let i = 0; i < v.length; i++) {
          out[i] = walk(v[i]);
          if (out[i] !== v[i]) changed = true;
        }
        const res = changed ? out : v;
        seen.set(v, res);
        return res;
      }
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) return v; // class instances (agents, clients…)
      seen.set(v, v);
      let changed = false;
      const out: Record<string, any> = {};
      for (const key of Object.keys(v)) {
        out[key] = walk(v[key]);
        if (out[key] !== v[key]) changed = true;
      }
      const res = changed ? out : v;
      seen.set(v, res);
      return res;
    };
    return { value: walk(input), count, labels };
  }

  /** Redact message objects in place (used by the message processor). */
  redactMessagesInPlace(messages: any[]): number {
    if (!this.enabled || !Array.isArray(messages)) return 0;
    let total = 0;
    for (let i = 0; i < messages.length; i++) {
      const r = this.redactDeep(messages[i]);
      if (r.count) {
        messages[i] = r.value;
        total += r.count;
      }
    }
    return total;
  }
}

let defaultRedactor: SecretRedactor | undefined;

/** Process-wide redactor shared by the secrets service, tools, processors and session saving. */
export function getDefaultRedactor(): SecretRedactor {
  return (defaultRedactor ??= new SecretRedactor());
}

/** Replace the process-wide redactor (tests). */
export function setDefaultRedactor(redactor: SecretRedactor | undefined) {
  defaultRedactor = redactor;
}
