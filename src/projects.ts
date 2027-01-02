import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, realpath, stat, readdir, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { RunnerError, type Workspace } from "./protocol.js";
import { missing, privateDirectory } from "./secrets.js";

const run = promisify(execFile);
/** `repo` names the repository a project is a copy of, so copies and linked worktrees count once. */
export type Repository = { path: string; repo?: string; repositoryId?: string | number };
export type Project = Workspace & Repository & { git: boolean };

// Only for exclusions. A matching name is never evidence of ownership or authority.
function restrictionKey(repo?: string) {
  if (!repo || !/^github:/i.test(repo)) return repo;
  const name = repo.toLowerCase().replace(/\/$/, "").replace(/\.git$/, "");
  return name === "github:contextdotbuild/context-runner" ? "github:contextdotbuild/factory" : name;
}

function immutableKey(item: Repository) {
  return item.repositoryId?.toString() ?? /^github(?:-id|:id)?:([0-9]+)$/i.exec(item.repo ?? "")?.[1];
}

export function restrictedBy(item: Repository, entry: Repository) {
  const a = restrictionKey(item.repo), b = restrictionKey(entry.repo);
  const left = immutableKey(item), right = immutableKey(entry);
  return item.path === entry.path || (!!a && a === b) || (!!left && left === right) ||
    (left === "1482908004" && b === "github:contextdotbuild/factory") ||
    (right === "1482908004" && a === "github:contextdotbuild/factory");
}

export function disabledProjects(projects: Project[], ids: string[]) {
  const disabled = new Set(ids);
  const blocked = projects.filter(p => disabled.has(p.id));
  for (const project of projects) {
    if (blocked.some(entry => restrictedBy(project, entry))) disabled.add(project.id);
  }
  return disabled;
}
const safeGitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

function git(cwd: string, args: string[], signal?: AbortSignal) {
  return run("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], {
    env: safeGitEnv(), signal, timeout: 25_000, maxBuffer: 128 * 1024,
  });
}

/** owner/name of a GitHub remote. Credentials and other hosts are never read from the URL. */
export function githubName(remote: string) {
  const match = /^(?:git@github\.com:|ssh:\/\/git@github\.com(?::\d+)?\/|(?:https|git):\/\/(?:[^@/\s]+@)?github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i
    .exec(remote.trim());
  return match && match[1] !== "." && match[2] !== "." ? `${match[1]}/${match[2]}` : undefined;
}

/** A remote address without credentials, so copies cloned the same way match. Only ever stored as a hash. */
export function remoteKey(remote: string) {
  const text = remote.trim();
  if (!text) return undefined;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(text);
  const url = scp ? undefined : URL.parse(text);
  const [host, path] = scp ? [scp[1], scp[2]] : url?.host ? [url.host, url.pathname] : [undefined, text];
  const address = (host ? host.toLowerCase() + "/" : "") + path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  return "remote:" + createHash("sha256").update(address).digest("hex");
}

/** Git prints `--git-common-dir` relative to where it ran in older releases, so resolve it here. */
async function gitPath(cwd: string, flag: "--git-common-dir" | "--absolute-git-dir", signal?: AbortSignal) {
  const value = (await git(cwd, ["rev-parse", flag], signal)).stdout.replace(/\r?\n$/, "");
  if (!value || value.startsWith("-") || value.includes("\0")) throw new RunnerError("Git did not name the repository folder.");
  return resolve(cwd, value);
}

async function repository(path: string) {
  const remote = await git(path, ["config", "--get", "remote.origin.url"]).then(result => result.stdout.trim(), () => "");
  const github = githubName(remote);
  if (github) return { repo: "github:" + github.toLowerCase(), description: `GitHub repository ${github}` };
  const byRemote = remoteKey(remote);
  if (byRemote) return { repo: byRemote };
  const commonDir = await gitPath(path, "--git-common-dir").catch(() => undefined);
  return commonDir ? { repo: "git:" + await realpath(commonDir).catch(() => commonDir) } : {};
}

export async function project(input: string): Promise<Project> {
  const directory = await realpath(resolve(input)).catch(() => undefined);
  if (!directory || directory === "/" || !(await stat(directory)).isDirectory()) {
    throw new RunnerError("Choose an existing project directory.");
  }
  // `--show-toplevel` is absolute in every Git this runner supports. `--path-format` needs Git 2.31.
  const top = await git(directory, ["rev-parse", "--show-toplevel"])
    .then(result => result.stdout.replace(/\r?\n$/, ""), () => undefined)
    .then(value => value?.startsWith("/") ? value : undefined);
  const path = top ? await realpath(top) : directory;
  return {
    path,
    id: "dir_" + createHash("sha256").update(path).digest("hex"),
    name: basename(path).trim().slice(0, 256) || "Project",
    git: top !== undefined,
    ...(top ? await repository(path) : {}),
  };
}

/** A runner shares at most this many projects it found by itself, well under Context's limit. */
export const nearbyLimit = 50;

/** Git repositories in the folders that hold the shared projects, one copy of each repository. Never the home folder's. */
export async function nearby(shared: Project[], skip: (item: Project) => boolean, home = homedir()) {
  const homePath = await realpath(home).catch(() => resolve(home));
  const known = new Set(shared.map(item => item.path));
  const folders = new Set(shared.map(item => dirname(item.path)).filter(folder =>
    folder !== "/" && folder !== homePath && !homePath.startsWith(folder + "/")));
  const found = new Map<string, { item: Project; main: boolean; used: number }[]>();
  for (const folder of folders) {
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    const candidates = entries.filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
      .map(entry => join(folder, entry.name)).slice(0, 2000);
    for (let index = 0; index < candidates.length; index += 8) {
      await Promise.all(candidates.slice(index, index + 8).map(async path => {
        const dotGit = await lstat(join(path, ".git")).catch(() => undefined);
        if (!dotGit || known.has(path)) return;
        const item = await project(path).catch(() => undefined);
        if (!item?.git || !item.repo || item.path !== path || shared.some(entry => restrictedBy(item, entry)) || skip(item)) return;
        const used = await gitPath(path, "--absolute-git-dir")
          .then(dir => stat(join(dir, "index")), () => undefined)
          .then(info => info?.mtimeMs ?? 0, () => 0);
        const key = restrictionKey(item.repo)!;
        const copies = found.get(key) ?? [];
        copies.push({ item, main: dotGit.isDirectory(), used });
        found.set(key, copies);
      }));
    }
  }
  // Prefer the copy named like its repository, then the main checkout, then the one used last.
  const choices = [...found.values()].map(copies => copies.sort((a, b) => {
    const named = (copy: typeof a) => Number(copy.item.repo?.endsWith("/" + copy.item.name.toLowerCase()));
    return named(b) - named(a) || Number(b.main) - Number(a.main) || b.used - a.used || a.item.path.localeCompare(b.item.path);
  })[0]);
  return choices.sort((a, b) => b.used - a.used || a.item.path.localeCompare(b.item.path)).map(choice => choice.item);
}

async function resolveBaseBranch(path: string, branch: string, signal: AbortSignal, fetched = false) {
  // After a fetch the remote branch is the current code. A local branch of the same name may be behind it.
  const refs = branch.startsWith("refs/heads/") || branch.startsWith("refs/remotes/") ? [branch]
    : fetched ? ["refs/remotes/origin/" + branch, "refs/heads/" + branch, "refs/remotes/" + branch]
    : ["refs/heads/" + branch, "refs/remotes/" + branch, "refs/remotes/origin/" + branch];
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

/** Brings the remote branches up to date so a read sees current code. A failed fetch leaves the local copy to read. */
export async function fetchOrigin(path: string, signal: AbortSignal) {
  // A fetch checks every worktree's HEAD, so it can fail while another task is still creating its worktree.
  for (let attempt = 1; ; attempt++) {
    try {
      await run("git", ["-c", "core.hooksPath=/dev/null", "-C", path, "fetch", "--quiet", "--no-tags", "origin"], {
        env: { ...safeGitEnv(), GIT_TERMINAL_PROMPT: "0" }, signal, timeout: 60_000, maxBuffer: 128 * 1024,
      });
      return true;
    } catch {
      signal.throwIfAborted();
      if (attempt === 3) break;
      await wait(1000, undefined, { signal });
    }
  }
  console.warn("Could not fetch the project's remote branches. The run reads the local copy.");
  return false;
}

export async function workingDirectory(
  target: Project, workRoot: string, workId: string, signal: AbortSignal, baseBranch?: string, fresh = false,
) {
  await checkDirectory(target.path);
  if (!target.git) {
    if (baseBranch) throw new RunnerError("A Git checkout is required to use a base branch.");
    return target.path;
  }
  const fetched = fresh && await fetchOrigin(target.path, signal);
  const remoteHead = fetched && !baseBranch ? await git(target.path, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD^{commit}"], signal)
    .then(result => result.stdout.trim(), () => undefined) : undefined;
  const startPoint = baseBranch ? await resolveBaseBranch(target.path, baseBranch, signal, fetched) : remoteHead || "HEAD";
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
  for (const flag of ["--git-common-dir", "--absolute-git-dir"] as const) {
    try {
      const resolved = await realpath(await gitPath(cwd, flag));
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
      gitPath(path, "--git-common-dir", signal).then(value => realpath(value), () => undefined)));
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
