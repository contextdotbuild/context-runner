import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath, stat, readdir, rmdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { RunnerError, type Workspace } from "./protocol.js";
import { missing, privateDirectory } from "./secrets.js";

const run = promisify(execFile);
export type Project = Workspace & { path: string; git: boolean };
const safeGitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

function git(cwd: string, args: string[], signal?: AbortSignal) {
  return run("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], {
    env: safeGitEnv(), signal, timeout: 25_000, maxBuffer: 128 * 1024,
  });
}

export async function project(input: string): Promise<Project> {
  const directory = await realpath(resolve(input)).catch(() => undefined);
  if (!directory || directory === "/" || !(await stat(directory)).isDirectory()) {
    throw new RunnerError("Choose an existing project directory.");
  }
  const top = await git(directory, ["rev-parse", "--show-toplevel"]).then(
    async result => realpath(result.stdout.replace(/\r?\n$/, "")), () => undefined);
  const path = top ?? directory;
  return {
    path,
    id: "dir_" + createHash("sha256").update(path).digest("hex"),
    name: basename(path).trim().slice(0, 256) || "Project",
    git: top !== undefined,
  };
}

async function resolveBaseBranch(path: string, branch: string, signal: AbortSignal) {
  const refs = branch.startsWith("refs/heads/") || branch.startsWith("refs/remotes/")
    ? [branch] : ["refs/heads/" + branch, "refs/remotes/" + branch, "refs/remotes/origin/" + branch];
  for (const ref of refs) {
    try {
      const result = await git(path, ["for-each-ref", "--format=%(refname) %(objectname)", "--", ref], signal);
      const exact = result.stdout.split("\n").find(row => row.startsWith(ref + " "));
      if (exact) return exact.slice(ref.length + 1);
    } catch (error) {
      signal.throwIfAborted();
      throw new RunnerError("Could not verify the requested Git base branch in the approved project.");
    }
  }
  throw new RunnerError(`Git base branch "${branch}" does not exist in the approved project.`);
}

export async function workingDirectory(
  target: Project, workRoot: string, workId: string, signal: AbortSignal, baseBranch?: string,
) {
  await checkDirectory(target.path);
  if (!target.git) {
    if (baseBranch) throw new RunnerError("A Git checkout is required to use a base branch.");
    return target.path;
  }
  const startPoint = baseBranch ? await resolveBaseBranch(target.path, baseBranch, signal) : "HEAD";
  await privateDirectory(workRoot, true);
  const cwd = join(workRoot, workId);
  try {
    await git(target.path, ["worktree", "add", "--detach", cwd, startPoint], signal);
    return cwd;
  } catch {
    throw new RunnerError("Could not create a Git worktree. Check that the project has a commit and Git is available.");
  }
}

/** Git directories a worktree must be allowed to write. The main checkout's git directory is outside the worktree, so a sandbox
 * that only allows the worktree refuses branch, commit and push. The runner's own state is never included. */
export async function writableGitDirectories(cwd: string, stateRoot: string): Promise<string[]> {
  const found: string[] = [];
  const root = await realpath(stateRoot).catch(() => stateRoot);
  const rootPrefix = root.endsWith("/") ? root : `${root}/`;
  for (const flag of ["--git-common-dir", "--git-dir"]) {
    try {
      const result = await git(cwd, ["rev-parse", "--path-format=absolute", flag]);
      const path = result.stdout.trim();
      if (!path.startsWith("/") || path.includes("\0")) continue;
      const resolved = await realpath(path);
      if (resolved === root || resolved.startsWith(rootPrefix) || found.includes(resolved)) continue;
      found.push(resolved);
    } catch { /* Not a git checkout, or git metadata is gone. */ }
  }
  return found;
}

export async function checkDirectory(path: string) {
  if (await realpath(path).catch(() => undefined) !== path || !(await stat(path)).isDirectory()) {
    throw new RunnerError("The approved working directory is unavailable.");
  }
}

export async function checkSessionDirectory(target: Project, cwd: string, workRoot: string, signal: AbortSignal) {
  await checkDirectory(target.path);
  await checkDirectory(cwd);
  if (!target.git && cwd === target.path) return;
  if (target.git && cwd.startsWith(workRoot + "/")) {
    const roots = await Promise.all([cwd, target.path].map(path =>
      git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"], signal)
        .then(value => value.stdout.trim(), () => undefined)));
    if (roots[0] && roots[0] === roots[1]) return;
  }
  throw new RunnerError("The native session's original workspace is unavailable.");
}

export async function pruneWorktrees(workRoot: string) {
  if (!await privateDirectory(workRoot, false)) return false;
  const children = await readdir(workRoot, { withFileTypes: true });
  for (const child of children) {
    if (!child.isDirectory() || !/^[a-f0-9-]{36}$/.test(child.name)) continue;
    const cwd = join(workRoot, child.name);
    // Preserve modifications, ignored files and commits made after the detached checkout.
    try {
      const head = await git(cwd, ["reflog", "--format=%H", "HEAD"]);
      const history = head.stdout.trim().split("\n");
      if (history.length !== 1 || !history[0]) continue;
      const info = await git(cwd, ["status", "--porcelain", "--ignored", "--untracked-files=all"]);
      if (info.stdout.trim()) continue;
      await git(cwd, ["worktree", "remove", cwd]);
    } catch { /* Git's normal removal check is authoritative. */ }
  }
  await rmdir(workRoot).catch(error => {
    if (!missing(error) && error.code !== "ENOTEMPTY") throw error;
  });
  return (await stat(workRoot).catch(error => { if (!missing(error)) throw error; })) !== undefined;
}
