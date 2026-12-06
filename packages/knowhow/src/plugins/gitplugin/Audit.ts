import { GitRunner } from "./GitRunner";
import { TIMELINE_REF } from "./types";
import { parseTrailers } from "./History";
import { TOKEN_PATTERNS, classifyEnvEntry } from "../../services/secrets/patterns";

/**
 * Content scan of the .knowhow/.git timeline (CLI-6). The timeline keeps a copy
 * of every file an agent edited, so a secret that was ever written into a source
 * file lives on in it. Findings carry the path, the commit that introduced the
 * blob, the line and the rule name: never the matched value.
 */
export interface TimelineFinding {
  path: string;
  /** first (oldest) commit that contains this blob at this path */
  commit: string;
  /** `Agent:` trailer of that commit (task id, "user", "system") */
  agent: string;
  /** 1-based line of the first match in the blob */
  line: number;
  /** rule label, e.g. `github-token`, `private-key`, `env:API_TOKEN` */
  pattern: string;
  /** blob is also what the tip of the timeline has for this path (the file still holds it) */
  inTip: boolean;
}

export interface TimelineScanResult {
  commitsScanned: number;
  blobsScanned: number;
  findings: TimelineFinding[];
  /** a cap was hit: the scan is partial */
  truncated: boolean;
  /** distinct agent/task ids with findings */
  agents: string[];
  /** distinct paths with findings */
  paths: string[];
}

export interface TimelineScanOptions {
  maxCommits?: number;
  maxBlobs?: number;
  /** skip blobs larger than this (default 2 MiB) */
  maxBlobBytes?: number;
}

const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z][A-Za-z0-9_]*)\s*[=:]\s*["']?([^\s"',]+)["']?\s*,?\s*$/;

/** Rule names (and line of the first hit) found in one text. Pure; exported for tests. */
export function scanText(text: string): { pattern: string; line: number }[] {
  const out = new Map<string, number>();
  const lineAt = (idx: number) => {
    let n = 1;
    for (let i = 0; i < idx; i++) if (text.charCodeAt(i) === 10) n++;
    return n;
  };
  for (const p of TOKEN_PATTERNS) {
    const re = new RegExp(p.pattern.source, p.pattern.flags.includes("g") ? p.pattern.flags : p.pattern.flags + "g");
    const m = re.exec(text);
    if (m && !out.has(p.label)) out.set(p.label, lineAt(m.index));
  }
  // NAME=value / NAME: value lines whose NAME says secret and whose value looks real
  const lines = text.split("\n");
  for (let i = 0; i < lines.length && i < 20000; i++) {
    const l = lines[i];
    if (l.length > 2000) continue;
    const m = ENV_LINE.exec(l);
    if (!m) continue;
    const c = classifyEnvEntry(m[1], m[2]);
    if (c.secret && (c.reason === "name" || c.reason === "url with credentials/token")) {
      const key = `env:${m[1]}`;
      if (!out.has(key)) out.set(key, i + 1);
    }
  }
  return [...out].map(([pattern, line]) => ({ pattern, line }));
}

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** Read blobs with one `cat-file --batch` per chunk; skips missing/oversize. */
function readBlobs(git: GitRunner, shas: string[], maxBytes: number): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const CHUNK = 200;
  for (let i = 0; i < shas.length; i += CHUNK) {
    const part = shas.slice(i, i + CHUNK);
    let buf: Buffer;
    try {
      buf = git.runBuffer(["cat-file", "--batch"], { input: part.join("\n") + "\n" });
    } catch {
      continue;
    }
    let pos = 0;
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      if (nl < 0) break;
      const header = buf.toString("utf8", pos, nl).split(" ");
      pos = nl + 1;
      if (header[1] === "missing") continue;
      const size = Number(header[2]);
      if (!Number.isFinite(size)) break;
      if (size <= maxBytes) out.set(header[0], buf.subarray(pos, pos + size));
      pos += size + 1;
    }
  }
  return out;
}

export function scanTimeline(git: GitRunner, opts: TimelineScanOptions = {}): TimelineScanResult {
  const maxCommits = opts.maxCommits ?? 5000;
  const maxBlobs = opts.maxBlobs ?? 20000;
  const maxBytes = opts.maxBlobBytes ?? 2 * 1024 * 1024;
  const res: TimelineScanResult = { commitsScanned: 0, blobsScanned: 0, findings: [], truncated: false, agents: [], paths: [] };

  const revs = (git.tryRun(["rev-list", "--reverse", TIMELINE_REF]) || "").split("\n").filter(Boolean);
  if (!revs.length) return res;
  let commits = revs;
  if (revs.length > maxCommits) {
    commits = revs.slice(revs.length - maxCommits);
    res.truncated = true;
  }

  // blob sha -> first (oldest) introduction
  const first = new Map<string, { path: string; commit: string }>();
  const pairs = new Map<string, { path: string; commit: string }>();
  for (const c of commits) {
    res.commitsScanned++;
    const raw = git.tryRun(["diff-tree", "-r", "--root", "--no-renames", "--no-commit-id", "-z", "--diff-filter=AM", c], { raw: true });
    if (!raw) continue;
    const parts = raw.split("\0");
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const meta = parts[i].split(" ");
      const p = parts[i + 1];
      const newSha = meta[3];
      if (!newSha || /^0+$/.test(newSha) || !p) continue;
      if (!first.has(newSha)) first.set(newSha, { path: p, commit: c });
      const k = `${newSha}\0${p}`;
      if (!pairs.has(k)) pairs.set(k, { path: p, commit: c });
    }
  }

  let shas = [...first.keys()];
  if (shas.length > maxBlobs) {
    shas = shas.slice(shas.length - maxBlobs);
    res.truncated = true;
  }
  const blobs = readBlobs(git, shas, maxBytes);

  // tip tree: path -> blob
  const tip = new Map<string, string>();
  const ls = git.tryRun(["ls-tree", "-r", "-z", TIMELINE_REF], { raw: true }) || "";
  for (const ent of ls.split("\0").filter(Boolean)) {
    const m = /^\d+ blob ([0-9a-f]+)\t(.*)$/s.exec(ent);
    if (m) tip.set(m[2], m[1]);
  }

  const agentCache = new Map<string, string>();
  const agentOf = (c: string) => {
    let a = agentCache.get(c);
    if (a === undefined) {
      const body = git.tryRun(["show", "-s", "--format=%B", c], { raw: true }) || "";
      const t = parseTrailers(body);
      const subj = /^\[([^\]]+)\]/.exec(body);
      a = t.Agent || subj?.[1] || "unknown";
      agentCache.set(c, a);
    }
    return a;
  };

  const seenFinding = new Set<string>();
  for (const [k, where] of pairs) {
    const sha = k.split("\0")[0];
    const buf = blobs.get(sha);
    if (!buf || looksBinary(buf)) continue;
    // scan once per blob, report per (path, pattern)
    const hits = scanText(buf.toString("utf8"));
    for (const h of hits) {
      const key = `${where.path}\0${h.pattern}`;
      if (seenFinding.has(key)) {
        // the same path+rule in a newer blob: keep the oldest commit, but upgrade inTip
        const f = res.findings.find((x) => x.path === where.path && x.pattern === h.pattern);
        if (f && tip.get(where.path) === sha) f.inTip = true;
        continue;
      }
      seenFinding.add(key);
      res.findings.push({
        path: where.path,
        commit: where.commit,
        agent: agentOf(where.commit),
        line: h.line,
        pattern: h.pattern,
        inTip: tip.get(where.path) === sha,
      });
    }
  }
  res.blobsScanned = blobs.size;
  res.findings.sort((a, b) => a.path.localeCompare(b.path) || a.pattern.localeCompare(b.pattern));
  res.agents = [...new Set(res.findings.map((f) => f.agent))].sort();
  res.paths = [...new Set(res.findings.map((f) => f.path))].sort();
  return res;
}
