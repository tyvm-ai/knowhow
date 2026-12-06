import fs from "fs";
import os from "os";
import path from "path";
import { SecretRedactor } from "./Redactor";
import { writeFileAtomic } from "./providers/VaultProvider";

/**
 * Local-only sessions store their own slug in `knowhowTaskId`; only UUIDs are
 * real remote (synced) task ids. Mirrors remoteTaskIdForMetadata.
 */
const REMOTE_TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function remoteTaskId(value?: unknown): string | undefined {
  return typeof value === "string" && REMOTE_TASK_ID.test(value) ? value : undefined;
}

/**
 * Hindsight redaction: find files (agent sessions, chat history, process logs)
 * that already contain secret values, and scrub them. Never returns or prints
 * secret values: findings carry labels (e.g. `vault://ai/OPENAI_API_KEY`) and counts.
 */

export interface AuditTargetOptions {
  /** Project root (default cwd) */
  cwd?: string;
  /** Home dir (default os.homedir()) */
  home?: string;
  /** Include `.knowhow/chats/sessions/*.json` (default true unless `paths` given) */
  sessions?: boolean;
  /** Include `.knowhow/chats/history*.json` (default true unless `paths` given) */
  history?: boolean;
  /** Include `.knowhow/processes/**` */
  processes?: boolean;
  /**
   * Include .knowhow config/state files (knowhow.json, *.bak*, .jwt*, grafana.secret, tasks/**, docs/**,
   * prompts/**). Default true unless `paths` given. Never the vault, key files or .git.
   */
  config?: boolean;
  /** Everything above + `~/.knowhow/{chats,processes}` */
  all?: boolean;
  /** Explicit files or directories */
  paths?: string[];
}

export interface AuditFinding {
  file: string;
  kind: "session" | "json" | "text";
  count: number;
  /** label → occurrences */
  labels: Record<string, number>;
  /** e.g. `threads[0][12]`, `initialInput` (JSON files) */
  locations: string[];
  /** Session metadata, when the file is an agent session */
  sessionId?: string;
  knowhowTaskId?: string;
  /** Set after a fix */
  fixed?: boolean;
  error?: string;
}

export interface AuditScanOptions {
  /** Rewrite the file with redactions (atomic; keeps the file mode) */
  fix?: boolean;
  /** Keep `<file>.bak-<ts>` (contains the unredacted values!) */
  backup?: boolean;
  /** Skip files larger than this (default 512MB) */
  maxBytes?: number;
}

const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;

function walk(dir: string, out: string[]) {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === ".git" || e.name === "node_modules") continue;
      walk(full, out);
    } else if (e.isFile()) out.push(full);
  }
}

/** Directories under `.knowhow` that hold secret material by design (the vault) or are not task data. */
const KNOWHOW_SKIP_DIRS = new Set(["secrets", "vault", "keys", "node_modules", ".git", "processes", "chats", "embeddings", "generated"]);
/** File names never scanned: encrypted blobs and key material (they would only produce noise, and must not be rewritten). */
const KNOWHOW_SKIP_FILE = /(?:\.enc$|^id_(?:rsa|ed25519|ecdsa)(?:\.pub)?$|\.(?:pem|key|p12|pfx)$|\.vault$|^vault\.json$)/i;

/**
 * Files that the CLI itself reads at runtime (config, backups, token files): `--fix` must not rewrite them
 * (a `[REDACTED:..]` marker in knowhow.json or .jwt breaks the CLI). They are reported, with the way out:
 * `knowhow config migrate-secrets`.
 */
export function isReportOnlyFile(file: string): boolean {
  const base = path.basename(file);
  if (/^\.jwt(\..+)?$/.test(base) || base === "grafana.secret") return true;
  return path.basename(path.dirname(file)) === ".knowhow";
}

/** `.knowhow` files that can carry pasted secrets: config, backups, token files, task notes. */
function collectKnowhowFiles(root: string, out: string[]) {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  const walkDir = (dir: string, depth: number) => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (KNOWHOW_SKIP_DIRS.has(e.name) || depth >= 6) continue;
        walkDir(full, depth + 1);
      } else if (e.isFile() && !KNOWHOW_SKIP_FILE.test(e.name)) {
        out.push(full);
      }
    }
  };
  for (const e of entries) {
    const full = path.join(root, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isFile()) {
      if (!KNOWHOW_SKIP_FILE.test(e.name)) out.push(full);
    } else if (e.isDirectory() && !KNOWHOW_SKIP_DIRS.has(e.name)) {
      walkDir(full, 1);
    }
  }
}

/** Files to audit, deduplicated, in a stable order. */
export function collectAuditTargets(opts: AuditTargetOptions = {}): string[] {
  const cwd = opts.cwd || process.cwd();
  const home = opts.home || os.homedir();
  const explicit = !!opts.paths?.length;
  const sessions = opts.all || (opts.sessions ?? !explicit);
  const history = opts.all || (opts.history ?? !explicit);
  const processes = opts.all || !!opts.processes;
  const config = opts.all || (opts.config ?? !explicit);
  const files: string[] = [];
  const roots = [path.join(cwd, ".knowhow")];
  if (opts.all) roots.push(path.join(home, ".knowhow"));

  for (const root of [...new Set(roots)]) {
    if (sessions) walk(path.join(root, "chats", "sessions"), files);
    if (history) {
      try {
        for (const f of fs.readdirSync(path.join(root, "chats"))) {
          if (/^history.*\.json$/.test(f)) files.push(path.join(root, "chats", f));
        }
      } catch {
        // no chats dir
      }
    }
    if (processes) walk(path.join(root, "processes"), files);
    if (config) collectKnowhowFiles(root, files);
  }
  for (const p of opts.paths || []) {
    const full = path.resolve(cwd, p);
    try {
      if (fs.statSync(full).isDirectory()) walk(full, files);
      else files.push(full);
    } catch {
      // missing path: ignored (reported by caller if needed)
    }
  }
  return [...new Set(files.map((f) => path.resolve(f)))];
}

function detectIndent(text: string): number | undefined {
  const m = /^[{[]\r?\n([ \t]+)/.exec(text);
  if (!m) return undefined;
  return m[1].includes("\t") ? undefined : m[1].length;
}

function merge(into: Record<string, number>, from: Record<string, number>) {
  for (const [k, n] of Object.entries(from)) into[k] = (into[k] || 0) + n;
}

/** Locations (JSON paths) of strings that contain secrets, capped. */
function findLocations(value: any, redactor: SecretRedactor, prefix = "", out: string[] = [], max = 50): string[] {
  if (out.length >= max) return out;
  if (typeof value === "string") {
    if (redactor.redactString(value).count) out.push(prefix || "$");
    return out;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => findLocations(v, redactor, `${prefix}[${i}]`, out, max));
    return out;
  }
  if (value && typeof value === "object") {
    for (const k of Object.keys(value)) findLocations(value[k], redactor, prefix ? `${prefix}.${k}` : k, out, max);
  }
  return out;
}

/** Collapse `threads[0][12].content[1].text` → `threads[0][12]` for session reports. */
function messageLocation(loc: string) {
  const m = /^(threads\[\d+\]\[\d+\])/.exec(loc);
  return m ? m[1] : loc.split(".")[0];
}

/**
 * Scan (and optionally fix) one file. Returns undefined when it is clean.
 * JSON files are parsed and redacted structurally (so escapes stay valid);
 * anything else is treated as text.
 */
export function auditFile(file: string, redactor: SecretRedactor, opts: AuditScanOptions = {}): AuditFinding | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (e: any) {
    return { file, kind: "text", count: 0, labels: {}, locations: [], error: e.message };
  }
  if (stat.size > (opts.maxBytes ?? DEFAULT_MAX_BYTES)) {
    return { file, kind: "text", count: 0, labels: {}, locations: [], error: `skipped: larger than ${opts.maxBytes ?? DEFAULT_MAX_BYTES} bytes` };
  }
  const text = fs.readFileSync(file, "utf8");
  // Fast pre-check on the raw text (the redactor also tracks JSON-escaped forms).
  const quick = redactor.redactString(text);
  if (!quick.count) return undefined;

  let parsed: any;
  let isJson = false;
  if (/\.json$/i.test(file) || /^\s*[{[]/.test(text)) {
    try {
      parsed = JSON.parse(text);
      isJson = true;
    } catch {
      isJson = false;
    }
  }

  let finding: AuditFinding;
  let output: string;
  if (isJson) {
    const r = redactor.redactDeep(parsed, { force: true });
    const isSession = parsed && typeof parsed === "object" && Array.isArray(parsed.threads);
    const locs = findLocations(parsed, redactor);
    finding = {
      file,
      kind: isSession ? "session" : "json",
      count: r.count,
      labels: r.labels,
      locations: [...new Set(isSession ? locs.map(messageLocation) : locs)],
      sessionId: isSession ? parsed.sessionId || parsed.taskId : undefined,
      knowhowTaskId: isSession ? remoteTaskId(parsed.knowhowTaskId) : undefined,
    };
    if (!r.count) {
      // Only matched inside an escape sequence boundary etc.: fall back to text replacement.
      finding = { file, kind: "text", count: quick.count, labels: quick.labels, locations: [] };
      output = quick.value;
    } else {
      output = JSON.stringify(r.value, null, detectIndent(text)) + (text.endsWith("\n") ? "\n" : "");
    }
  } else {
    finding = { file, kind: "text", count: quick.count, labels: quick.labels, locations: [] };
    output = quick.value;
  }

  if (opts.fix && isReportOnlyFile(file)) {
    finding.error = "report only: this file is read by the CLI (move the value to the vault: knowhow config migrate-secrets --apply)";
  } else if (opts.fix) {
    try {
      if (opts.backup) {
        fs.copyFileSync(file, `${file}.bak-${Date.now()}`);
      }
      writeFileAtomic(file, output, stat.mode & 0o777);
      finding.fixed = true;
    } catch (e: any) {
      finding.error = `fix failed: ${e.message}`;
    }
  }
  return finding;
}

export interface AuditSummary {
  scanned: number;
  findings: AuditFinding[];
  labels: Record<string, number>;
  total: number;
}

export function auditFiles(files: string[], redactor: SecretRedactor, opts: AuditScanOptions = {}): AuditSummary {
  const findings: AuditFinding[] = [];
  const labels: Record<string, number> = {};
  let total = 0;
  for (const file of files) {
    const f = auditFile(file, redactor, opts);
    if (!f) continue;
    if (f.count || f.error) findings.push(f);
    merge(labels, f.labels);
    total += f.count;
  }
  return { scanned: files.length, findings, labels, total };
}

// ── remote (synced tasks) ────────────────────────────────────────────────────

/** The subset of KnowhowSimpleClient used to scrub synced tasks. */
export interface RemoteTaskApi {
  getTaskThreads(taskId: string): Promise<any[][]>;
  replaceTaskThread(
    taskId: string,
    index: number,
    body: { messages: any[]; expectedLength?: number; result?: any }
  ): Promise<any>;
  getTaskDetails?(taskId: string, includeThreads?: boolean): Promise<{ data?: { result?: any } } | any>;
  /** Full task update; used when threads are stored inline (replace returns 409 inline_storage). */
  updateChatTask?(taskId: string, body: { threads?: any[][]; result?: any }): Promise<any>;
  /** Newer servers: rewrite response/threads without changing the task's status. */
  redactTask?(
    taskId: string,
    body: { response?: string; threads?: Array<{ index: number; messages: any[]; expectedLength?: number }> }
  ): Promise<any>;
  /** Newer servers: one bounded page of one thread. */
  getTaskThreadPage?(taskId: string, index: number, params?: { offset?: number; limit?: number }): Promise<any>;
}

export interface RemoteScrubResult {
  taskId: string;
  /** Thread indexes that contained secrets */
  threads: number[];
  count: number;
  labels: Record<string, number>;
  /** Result field contained secrets */
  result?: boolean;
  applied: boolean;
  error?: string;
}

function httpStatus(e: any): number | undefined {
  return e?.status ?? e?.response?.status;
}

function isInlineStorageError(e: any) {
  const body = e?.body ?? e?.data ?? e?.response?.data;
  const text = `${typeof body === "string" ? body : JSON.stringify(body ?? "")} ${e?.message ?? ""}`;
  return /inline_storage/.test(text);
}

/** The server predates an endpoint (route missing). */
export function isMissingEndpoint(e: any) {
  const status = httpStatus(e);
  return status === 404 || status === 405 || status === 501;
}

const unwrapData = (r: any) => (r && typeof r === "object" && "data" in r && !Array.isArray(r) ? r.data : r);

/**
 * Read a task's full threads. Newer servers: lengths from `getTaskDetails(id, false)` then bounded
 * pages per thread (never times out on huge tasks). Older servers: `getTaskDetails(id, true)`.
 * Also returns the full `response` when the server provides it.
 */
export async function fetchRemoteTaskThreads(
  client: RemoteTaskApi,
  taskId: string
): Promise<{ threads: any[][]; response?: any; threadStorage?: string; paged: boolean }> {
  if (client.getTaskThreadPage && client.getTaskDetails) {
    const d = unwrapData(await client.getTaskDetails(taskId, false));
    const lengths: unknown = d?.threadLengths;
    if (Array.isArray(lengths)) {
      const threads: any[][] = [];
      for (let index = 0; index < lengths.length; index++) {
        const total = Number(lengths[index]) || 0;
        const thread: any[] = [];
        let offset = 0;
        for (let guard = 0; offset < total && guard < 100_000; guard++) {
          const page = unwrapData(await client.getTaskThreadPage(taskId, index, { offset, limit: 500 }));
          const msgs: any[] = Array.isArray(page?.messages) ? page.messages : [];
          if (!msgs.length) break;
          thread.push(...msgs);
          offset += msgs.length;
          if (!page?.hasMore) break;
        }
        threads.push(thread);
      }
      return { threads, response: d?.response, threadStorage: d?.threadStorage ?? undefined, paged: true };
    }
  }
  const res: any = client.getTaskDetails ? await client.getTaskDetails(taskId, true) : await client.getTaskThreads(taskId);
  const d = Array.isArray(res) ? { threads: res } : unwrapData(res);
  return {
    threads: Array.isArray(d?.threads) ? d.threads : [],
    response: d?.response,
    threadStorage: d?.threadStorage ?? undefined,
    paged: false,
  };
}

/**
 * Redact a synced task's remote threads. With `apply: false` it only reports.
 * Newer servers: one `redactTask` call (task status untouched). Older servers: each changed
 * thread is replaced with `expectedLength` so a concurrent writer gets a 409 instead of being
 * clobbered (reported, retry later); sending `result` there marks the task completed.
 */
export async function scrubRemoteTask(
  client: RemoteTaskApi,
  taskId: string,
  redactor: SecretRedactor,
  opts: {
    apply?: boolean;
    /** Known task response (the task details endpoint does not return it; the chat messages listing does). */
    result?: any;
    /** Already-fetched full threads (skips the fetch). */
    threads?: any[][];
  } = {}
): Promise<RemoteScrubResult> {
  const out: RemoteScrubResult = { taskId, threads: [], count: 0, labels: {}, applied: false };
  let threads: any[][];
  try {
    if (opts.threads) {
      threads = opts.threads;
    } else if (client.redactTask && client.getTaskThreadPage) {
      const f = await fetchRemoteTaskThreads(client, taskId);
      threads = f.threads;
      if (opts.result === undefined && f.response != null) opts = { ...opts, result: f.response };
    } else {
      const res: any = await client.getTaskThreads(taskId);
      threads = Array.isArray(res) ? res : res?.data?.threads || [];
    }
  } catch (e: any) {
    const status = httpStatus(e);
    out.error = status === 404 ? "remote task not found (404)" : `could not fetch threads: ${status ? `HTTP ${status}` : e.message}`;
    return out;
  }

  let result: any = opts.result;
  let redactedResult: any;
  if (result !== undefined || client.getTaskDetails) {
    try {
      if (result === undefined && client.getTaskDetails) {
        const details: any = await client.getTaskDetails(taskId, false);
        const d = details?.data ?? details;
        result = d?.result ?? d?.response;
      }
      const r = redactor.redactDeep(result, { force: true });
      if (r.count) {
        redactedResult = r.value;
        out.result = true;
        out.count += r.count;
        merge(out.labels, r.labels);
      }
    } catch {
      // result scrubbing is best effort
    }
  }

  const changes: Array<{ index: number; messages: any[]; length: number }> = [];
  threads.forEach((thread, index) => {
    const r = redactor.redactDeep(thread, { force: true });
    if (!r.count) return;
    out.threads.push(index);
    out.count += r.count;
    merge(out.labels, r.labels);
    changes.push({ index, messages: r.value, length: Array.isArray(thread) ? thread.length : 0 });
  });

  if (!opts.apply || (!changes.length && !out.result)) return out;

  if (client.redactTask) {
    try {
      await client.redactTask(taskId, {
        ...(out.result && typeof redactedResult === "string" ? { response: redactedResult } : {}),
        threads: changes.map((c) => ({ index: c.index, messages: c.messages, expectedLength: c.length })),
      });
      out.applied = true;
      return out;
    } catch (e: any) {
      const status = httpStatus(e);
      if (!isMissingEndpoint(e)) {
        out.error = status === 409 ? "changed remotely (409), re-run later" : `redact: ${status ? `HTTP ${status}` : e.message}`;
        return out;
      }
      // Older server without the redact endpoint: fall back to per-thread writes.
    }
  }

  const errors: string[] = [];
  let resultSent = false;
  const fullUpdate = async () => {
    // Inline-stored tasks reject per-thread replace; a full update migrates them to rows.
    const next = threads.map((t, i) => changes.find((c) => c.index === i)?.messages ?? t);
    await client.updateChatTask!(taskId, { threads: next, ...(out.result ? { result: redactedResult } : {}) });
  };
  for (const change of changes) {
    try {
      await client.replaceTaskThread(taskId, change.index, {
        messages: change.messages,
        expectedLength: change.length,
        ...(out.result && !resultSent ? { result: redactedResult } : {}),
      });
      if (out.result) resultSent = true;
    } catch (e: any) {
      const status = httpStatus(e);
      if (status === 409 && isInlineStorageError(e) && client.updateChatTask) {
        try {
          await fullUpdate();
          out.applied = true;
          return out;
        } catch (e2: any) {
          errors.push(`full update: ${httpStatus(e2) ? `HTTP ${httpStatus(e2)}` : e2.message}`);
          break;
        }
      }
      errors.push(
        status === 409
          ? `thread ${change.index}: changed remotely (409), re-run later`
          : status === 404
          ? `thread ${change.index}: not found (404)`
          : `thread ${change.index}: ${status ? `HTTP ${status}` : e.message}`
      );
    }
  }
  if (out.result && !resultSent && threads.length) {
    // Only the result leaked: rewrite the last thread unchanged to carry the redacted result.
    const index = threads.length - 1;
    try {
      await client.replaceTaskThread(taskId, index, {
        messages: threads[index],
        expectedLength: threads[index].length,
        result: redactedResult,
      });
    } catch (e: any) {
      if (httpStatus(e) === 409 && isInlineStorageError(e) && client.updateChatTask) {
        try {
          await fullUpdate();
        } catch (e2: any) {
          errors.push(`result (full update): ${httpStatus(e2) ? `HTTP ${httpStatus(e2)}` : e2.message}`);
        }
      } else {
        errors.push(`result: ${httpStatus(e) ? `HTTP ${httpStatus(e)}` : e.message}`);
      }
    }
  }
  out.applied = errors.length === 0;
  if (errors.length) out.error = errors.join("; ");
  return out;
}
