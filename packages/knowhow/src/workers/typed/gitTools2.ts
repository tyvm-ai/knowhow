import {
  TypedToolError,
  assertRef,
  confinePath,
  resolveRoot,
  toRelative,
} from "./confine";
import { combined, gitEnv, mustSucceed, runGit } from "./git";

export async function khGitRemotes(_args: Record<string, never>, rootArg?: string) {
  const root = resolveRoot(rootArg);
  const r = mustSucceed(await runGit(root, ["remote", "-v"], { readOnly: true }), "git_failed");
  const map = new Map<string, { name: string; fetchUrl?: string; pushUrl?: string }>();
  for (const line of r.stdout.split("\n")) {
    const m = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line.trim());
    if (!m) continue;
    const e = map.get(m[1]) ?? { name: m[1] };
    if (m[3] === "fetch") e.fetchUrl = m[2];
    else e.pushUrl = m[2];
    map.set(m[1], e);
  }
  return { remotes: [...map.values()] };
}

export async function khGitRemoteRename(args: { from: string; to: string }, rootArg?: string) {
  const root = resolveRoot(rootArg);
  const from = assertRef(args.from, "remote");
  const to = assertRef(args.to, "remote");
  const r = await runGit(root, ["remote", "rename", from, to]);
  return r.code === 0 ? { output: combined(r) } : { error: "rename_failed", message: combined(r).trim() };
}

export async function khGitUnpushed(args: { remote: string; branch: string }, rootArg?: string) {
  const root = resolveRoot(rootArg);
  const remote = assertRef(args.remote, "remote");
  const branch = assertRef(args.branch, "branch");
  const r = await runGit(root, ["log", `${remote}/${branch}..HEAD`, "--oneline"], { readOnly: true });
  if (r.code !== 0) {
    // unknown remote branch: everything on HEAD is unpushed
    return { unpushed: true };
  }
  const count = r.stdout.split("\n").filter(Boolean).length;
  return { unpushed: count > 0, count };
}

export async function khGitRepoInfo(args: { remote?: string; dirtyLimit?: number }, rootArg?: string) {
  const root = resolveRoot(rootArg);
  const top = mustSucceed(
    await runGit(root, ["rev-parse", "--show-toplevel", "--show-prefix"], { readOnly: true }),
    "not_a_repo"
  );
  const [toplevel, prefix = ""] = top.stdout.split("\n");
  const branch = (await runGit(root, ["branch", "--show-current"], { readOnly: true })).stdout.trim();
  const head = (await runGit(root, ["rev-parse", "HEAD"], { readOnly: true })).stdout.trim();
  const remote = args.remote ? assertRef(args.remote, "remote") : "origin";
  const originUrl = (await runGit(root, ["remote", "get-url", remote], { readOnly: true })).stdout.trim();
  let defaultBranch: string | undefined;
  const sym = await runGit(root, ["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`], { readOnly: true });
  if (sym.code === 0) defaultBranch = sym.stdout.trim().replace(`${remote}/`, "") || undefined;
  const st = await runGit(root, ["status", "--porcelain"], { readOnly: true });
  const all = st.stdout.split("\n").filter(Boolean);
  const limit = Math.min(500, Math.max(1, Math.floor(Number(args.dirtyLimit ?? 50)) || 50));
  return {
    root: toplevel.trim(),
    prefix: prefix.trim(),
    branch,
    head,
    originUrl,
    defaultBranch,
    remote: originUrl ? remote : undefined,
    dirtyCount: all.length,
    dirty: all.slice(0, limit),
  };
}

export async function khGitCommit(
  args: { message: string; paths: string[]; push?: boolean; remote?: string; branch?: string },
  rootArg?: string
) {
  const root = resolveRoot(rootArg);
  if (typeof args.message !== "string" || !args.message.trim() || args.message.length > 10000) {
    throw new TypedToolError("bad_message", "message must be 1..10000 characters");
  }
  if (!Array.isArray(args.paths) || args.paths.length < 1 || args.paths.length > 500) {
    throw new TypedToolError("bad_paths", "paths must contain 1..500 entries");
  }
  const remote = args.push ? assertRef(args.remote ?? "origin", "remote") : undefined;
  const branch = args.push && args.branch ? assertRef(args.branch, "branch") : undefined;
  mustSucceed(await runGit(root, ["rev-parse", "--show-toplevel"], { readOnly: true }), "not_a_repo");
  // Paths are confined to the worker root and passed root-relative after `--`.
  // GIT_LITERAL_PATHSPECS=1 disables glob/magic pathspec parsing, so names are always literal.
  const specs = args.paths.map((p) => {
    return toRelative(root, confinePath(root, p)) || ".";
  });
  const env = gitEnv(false, { GIT_LITERAL_PATHSPECS: "1" });
  let out = "";
  for (const spec of specs) {
    const a = await runGit(root, ["add", "--", spec], { env });
    out += combined(a);
    if (a.code !== 0) return { committed: false, output: out, error: "add_failed", message: out.trim() };
  }
  // `-- <paths>` commits only these paths, even if other files were already staged.
  const c = await runGit(root, ["commit", "-m", args.message, "--", ...specs], { env, timeoutMs: 120_000 });
  out += combined(c);
  if (c.code !== 0) return { committed: false, output: out, error: "commit_failed", message: out.trim() };
  if (!args.push) return { committed: true, output: out };
  const p = await runGit(root, ["push", remote!, branch ?? "HEAD"], { timeoutMs: 120_000 });
  out += combined(p);
  return p.code === 0
    ? { committed: true, pushed: true, output: out }
    : { committed: true, pushed: false, output: out, error: "push_failed", message: combined(p).trim() };
}
