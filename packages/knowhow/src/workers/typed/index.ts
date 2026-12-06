import { Tool } from "../../clients/types";
import { TypedToolError } from "./confine";
import { khFsList, khFsRead, khFsWrite, khFsStat, khFsReadRange } from "./fsTools";
import { khMediaDownload, khMediaUpload } from "./mediaTool";
import {
  khGitStatus,
  khGitDiff,
  khGitBranchList,
  khGitCheckout,
  khGitPull,
  khGitPush,
} from "./gitTools";
import {
  khGitRemotes,
  khGitRemoteRename,
  khGitUnpushed,
  khGitRepoInfo,
  khGitCommit,
} from "./gitTools2";
import { khDownloadFile } from "./downloadTool";

export * from "./confine";
export { runArgv, runGit } from "./git";

/**
 * Typed worker RPC tools (`kh_*`). They are part of the DEFAULT tool list (no `--full-access` needed):
 * typed JSON args, argv arrays via execFile (never a shell), paths confined to the worker root.
 * Contract: knowhow-web .knowhow/tasks/security-fixes-2/sf2-cli1.md section 2.
 */

type Fn = (args: any, root?: string) => Promise<unknown>;

/** Wrap a typed tool: validate that args is a plain object and turn failures into `{ error, message }` results. */
export function wrapTypedTool(fn: Fn) {
  return async (args?: unknown) => {
    try {
      if (args === undefined || args === null) args = {};
      if (typeof args !== "object" || Array.isArray(args)) {
        throw new TypedToolError("bad_args", "arguments must be a JSON object");
      }
      // never forward injected context keys into the implementation
      const { _ctx, ...clean } = args as Record<string, unknown>;
      void _ctx;
      return await fn(clean);
    } catch (e: unknown) {
      if (e instanceof TypedToolError) return { error: e.code, message: e.message };
      return { error: "internal_error", message: e instanceof Error ? e.message : String(e) };
    }
  };
}

const str = (description: string) => ({ type: "string", description });
const bool = (description: string) => ({ type: "boolean", description });
const num = (description: string) => ({ type: "number", description });

function def(name: string, description: string, properties: Record<string, any>, required: string[] = []): Tool {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: { type: "object", positional: false, properties, required },
    },
  };
}

const IMPLS: Record<string, Fn> = {
  kh_fs_list: khFsList,
  kh_fs_read: khFsRead,
  kh_fs_write: khFsWrite,
  kh_git_status: khGitStatus,
  kh_git_diff: khGitDiff,
  kh_git_branch_list: khGitBranchList,
  kh_git_checkout: khGitCheckout,
  kh_git_pull: khGitPull,
  kh_git_push: khGitPush,
  kh_git_commit: khGitCommit,
  kh_git_remotes: khGitRemotes,
  kh_git_remote_rename: khGitRemoteRename,
  kh_git_unpushed: khGitUnpushed,
  kh_git_repo_info: khGitRepoInfo,
  kh_download_file: khDownloadFile,
  kh_fs_stat: khFsStat,
  kh_fs_read_range: khFsReadRange,
  kh_media_download: khMediaDownload,
  kh_media_upload: khMediaUpload,
};

export const TYPED_TOOL_NAMES = Object.keys(IMPLS);

export const typedToolDefinitions: Tool[] = [
  def("kh_fs_list", "List files/directories under a path inside the worker root (excludes node_modules and .git). No shell.", {
    path: str("Directory relative to the worker root ('' = root)"),
    depth: num("Levels to descend, 1..8 (default 1)"),
  }),
  def("kh_fs_read", "Read a text file inside the worker root (max 2 MB). No shell.", {
    path: str("File path relative to the worker root"),
    maxBytes: num("Maximum bytes to read (<= 2 MB)"),
  }, ["path"]),
  def("kh_fs_write", "Atomically write a text file inside the worker root (parent dir must exist; never inside .git). No shell.", {
    path: str("File path relative to the worker root"),
    content: str("Full new file content"),
  }, ["path", "content"]),
  def("kh_git_status", "git status --porcelain [-b] in the worker root.", {
    branch: bool("Include the branch line (-b)"),
  }),
  def("kh_git_diff", "git diff in the worker root. mode: unstaged | staged | head | untracked | base.", {
    mode: str("unstaged | staged | head | untracked | base"),
    path: str("Optional file path (required for untracked)"),
    remote: str("Remote name (mode=base)"),
    base: str("Base branch (mode=base)"),
    maxBytes: num("Output cap in bytes"),
  }, ["mode"]),
  def("kh_git_branch_list", "List local and remote branches by recency; optionally fetch first.", {
    fetch: bool("Run git fetch --all --prune first"),
    limit: num("Max refs, 1..1000"),
  }),
  def("kh_git_checkout", "git checkout [-b] <name>, or create a tracking branch.", {
    name: str("Branch name"),
    create: bool("Create the branch (-b)"),
    track: { type: "object", description: "Create tracking branch from a remote", properties: { remote: str("Remote name"), fetchFirst: bool("Fetch the branch first") } },
  }, ["name"]),
  def("kh_git_pull", "Fetch <remote> <branch> and merge it into the current branch.", {
    remote: str("Remote name"),
    branch: str("Branch name"),
  }, ["remote", "branch"]),
  def("kh_git_push", "git push <remote> <branch> (never forced).", {
    remote: str("Remote name"),
    branch: str("Branch name"),
  }, ["remote", "branch"]),
  def("kh_git_commit", "Stage the given paths and commit; optionally push.", {
    message: str("Commit message (1..10000 chars)"),
    paths: { type: "array", description: "Paths to stage (1..500), relative to the worker root", items: { type: "string" } },
    push: bool("Push after committing"),
    remote: str("Remote for push (default origin)"),
    branch: str("Branch for push (default HEAD)"),
  }, ["message", "paths"]),
  def("kh_git_remotes", "List git remotes with fetch/push URLs.", {}),
  def("kh_git_remote_rename", "git remote rename <from> <to>.", {
    from: str("Current remote name"),
    to: str("New remote name"),
  }, ["from", "to"]),
  def("kh_git_unpushed", "Whether HEAD has commits not on <remote>/<branch>.", {
    remote: str("Remote name"),
    branch: str("Branch name"),
  }, ["remote", "branch"]),
  def("kh_git_repo_info", "Repo root, prefix, branch, HEAD, origin URL, default branch and dirty files.", {
    remote: str("Remote to inspect (default origin)"),
    dirtyLimit: num("Max dirty entries to return"),
  }),
  def("kh_download_file", "Download a Knowhow Files path into the worker root.", {
    path: str("Knowhow Files path"),
    dest: str("Destination path relative to the worker root"),
  }, ["path", "dest"]),
  def("kh_fs_stat", "Size, mtime and video mime of a regular file inside the worker root. No shell.", {
    path: str("File path relative to the worker root"),
  }, ["path"]),
  def("kh_fs_read_range", "Binary-safe ranged read of a video file inside the worker root (base64, <= 4 MB per call). No shell.", {
    path: str("Video file path relative to the worker root (mp4, m4v, mov, webm, ogv)"),
    offset: num("Byte offset (>= 0)"),
    length: num("Bytes to read (1..4194304)"),
  }, ["path", "offset", "length"]),
  def("kh_media_download", "Download audio/video from a URL with yt-dlp into a per-job temp dir (argv only, size/time limited).", {
    url: str("http(s) media URL"),
    jobId: str("Job id (A-Za-z0-9- , max 36) naming the temp dir"),
    audioOnly: bool("Audio only (default true)"),
    maxBytes: num("Max file size in bytes (hard cap 8 GB)"),
    timeoutMs: num("Timeout in ms (hard cap 1 h)"),
  }, ["url", "jobId"]),
  def("kh_media_upload", "PUT a downloaded file from the job temp dir to an https presigned URL, then delete the temp dir. No curl.", {
    jobId: str("Job id used for kh_media_download"),
    fileName: str("File name inside the job temp dir"),
    uploadUrl: str("https presigned PUT URL"),
    contentType: str("Optional Content-Type"),
    timeoutMs: num("Timeout in ms (hard cap 1 h)"),
  }, ["jobId", "fileName", "uploadUrl"]),
];

/** name -> wrapped function, ready for `Tools.defineTools(typedToolDefinitions, typedTools)`. */
export const typedTools: Record<string, (args?: unknown) => Promise<unknown>> = Object.fromEntries(
  Object.entries(IMPLS).map(([name, fn]) => [name, wrapTypedTool(fn)])
);
