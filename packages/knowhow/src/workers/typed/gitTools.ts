import * as path from "path";
import {
  TypedToolError,
  assertRef,
  confinePath,
  resolveRoot,
  toRelative,
} from "./confine";
import { combined, gitEnv, mustSucceed, runGit } from "./git";

const clampBytes = (n: unknown) => Math.min(2 * 1024 * 1024, Math.max(1024, Math.floor(Number(n)) || 1024 * 1024));

/** A pathspec-safe, root-relative path (confined; `--` is always used before it). */
function relPath(root: string, p: unknown) {
  return toRelative(root, confinePath(root, p));
}

export async function khGitStatus(args: { branch?: boolean }, rootArg?: string) {
  const root = resolveRoot(rootArg);
  const argv = ["status", "--porcelain", ...(args.branch ? ["-b"] : [])];
  const r = mustSucceed(await runGit(root, argv, { readOnly: true }), "git_failed");
  return { output: r.stdout, truncated: r.truncated || undefined };
}

type DiffArgs = {
  mode: "unstaged" | "staged" | "head" | "untracked" | "base";
  path?: string;
  remote?: string;
  base?: string;
  maxBytes?: number;
};

export async function khGitDiff(args: DiffArgs, rootArg?: string) {
  const root = resolveRoot(rootArg);
  const maxBytes = clampBytes(args.maxBytes);
  const opts = { readOnly: true, maxBytes } as const;
  const paths = args.path ? ["--", relPath(root, args.path)] : [];
  const noExt = ["--no-ext-diff", "--no-textconv"];
  let r;
  switch (args.mode) {
    case "unstaged":
      r = await runGit(root, ["diff", ...noExt, ...paths], opts);
      break;
    case "staged":
      r = await runGit(root, ["diff", "--cached", ...noExt, ...paths], opts);
      break;
    case "head":
      r = await runGit(root, ["diff", "HEAD", ...noExt, ...paths], opts);
      break;
    case "untracked": {
      if (!args.path) throw new TypedToolError("bad_args", "path is required for mode=untracked");
      r = await runGit(root, ["diff", "--no-index", ...noExt, "--", "/dev/null", relPath(root, args.path)], opts);
      // git diff --no-index exits 1 when the files differ: that is success here.
      if (r.code === 1) r = { ...r, code: 0 };
      break;
    }
    case "base": {
      const remote = assertRef(args.remote, "remote");
      const base = assertRef(args.base, "base");
      await runGit(root, ["fetch", remote, base], { readOnly: false, timeoutMs: 60_000 }); // best effort
      r = await runGit(root, ["diff", ...noExt, `${remote}/${base}...HEAD`, ...paths], opts);
      break;
    }
    default:
      throw new TypedToolError("bad_args", `unknown diff mode: ${String((args as any).mode)}`);
  }
  mustSucceed(r, "git_failed");
  return { output: r.stdout, truncated: r.truncated || undefined };
}

export async function khGitBranchList(args: { fetch?: boolean; limit?: number }, rootArg?: string) {
  const root = resolveRoot(rootArg);
  const limit = Math.min(1000, Math.max(1, Math.floor(Number(args.limit ?? 400)) || 400));
  let fetched: boolean | undefined;
  if (args.fetch) {
    const f = await runGit(root, ["fetch", "--all", "--prune", "--quiet"], { timeoutMs: 30_000 });
    fetched = f.code === 0;
  }
  const cur = await runGit(root, ["branch", "--show-current"], { readOnly: true });
  const current = cur.stdout.trim();
  const refsRes = mustSucceed(
    await runGit(
      root,
      ["for-each-ref", "--sort=-committerdate", `--count=${limit}`,
        "--format=%(refname:short)%09%(objectname:short)%09%(committerdate:iso8601)%09%(HEAD)",
        "refs/heads", "refs/remotes"],
      { readOnly: true }
    ),
    "git_failed"
  );
  const refs = refsRes.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [refname, sha, date, head] = line.split("\t");
      return { refname, sha, date, head: head === "*" || undefined };
    });
  let lsRemote: { remote: string; names: string[] } | undefined;
  if (args.fetch && fetched === false) {
    const ls = await runGit(root, ["ls-remote", "--heads", "origin"], { readOnly: true, timeoutMs: 20_000 });
    if (ls.code === 0) {
      lsRemote = {
        remote: "origin",
        names: ls.stdout.split("\n").map((l) => l.split("\trefs/heads/")[1]).filter((n): n is string => !!n),
      };
    }
  }
  return { current, refs, fetched, lsRemote };
}

export async function khGitCheckout(
  args: { name: string; create?: boolean; track?: { remote: string; fetchFirst?: boolean } },
  rootArg?: string
) {
  const root = resolveRoot(rootArg);
  const name = assertRef(args.name, "branch name");
  let argv: string[];
  if (args.track) {
    const remote = assertRef(args.track.remote, "remote");
    if (args.track.fetchFirst) await runGit(root, ["fetch", remote, name], { timeoutMs: 60_000 });
    argv = ["checkout", "-b", name, "--track", `${remote}/${name}`];
  } else {
    argv = args.create ? ["checkout", "-b", name] : ["checkout", name];
  }
  const r = await runGit(root, argv, { timeoutMs: 60_000 });
  return { output: combined(r), ok: r.code === 0, ...(r.code === 0 ? {} : { error: "checkout_failed", message: combined(r).trim() }) };
}

export async function khGitPull(args: { remote: string; branch: string }, rootArg?: string) {
  const root = resolveRoot(rootArg);
  const remote = assertRef(args.remote, "remote");
  const branch = assertRef(args.branch, "branch");
  const f = await runGit(root, ["fetch", remote, branch], { timeoutMs: 120_000 });
  if (f.code !== 0) return { error: "fetch_failed", message: combined(f).trim(), output: combined(f) };
  const m = await runGit(root, ["merge", "--no-edit", `${remote}/${branch}`], { timeoutMs: 120_000 });
  const output = combined(f) + combined(m);
  return m.code === 0 ? { output } : { error: "merge_failed", message: combined(m).trim(), output };
}

export async function khGitPush(args: { remote: string; branch: string }, rootArg?: string) {
  const root = resolveRoot(rootArg);
  const remote = assertRef(args.remote, "remote");
  const branch = assertRef(args.branch, "branch");
  // No force flags are ever passed; `branch` cannot start with '-' or contain ':' / '+' refspec tricks (REF_RE excludes ':').
  if (branch.startsWith("+")) throw new TypedToolError("bad_ref", "force refspecs are not allowed");
  const r = await runGit(root, ["push", remote, branch], { timeoutMs: 120_000 });
  return r.code === 0 ? { output: combined(r) } : { error: "push_failed", message: combined(r).trim(), output: combined(r) };
}
