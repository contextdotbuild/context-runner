import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { compareVersions, healthy, readLauncher, releaseVersion, writeLauncher } from "./release.js";
import { record, RunnerError } from "./protocol.js";
import { readPrivate, writeAtomic } from "./secrets.js";
import type { Paths } from "./state.js";

/** The only place a runner takes a new release from. Never read from Context, config or the environment. */
export const releaseRepository = "contextdotbuild/context-runner";
/**
 * The repository's own list of branches and tags, as `git ls-remote` reads it. GitHub's REST API allows 60 requests an
 * hour for each address without a sign-in, which an office network, a VPN or a shared CI machine can use up; this does not
 * count against it.
 */
const tagsUrl = `https://github.com/${releaseRepository}.git/info/refs?service=git-upload-pack`;
const hour = 3_600_000;
/** How often a runner checks for a release. */
export const checkEvery = 6 * hour;
const longestBackOff = 72 * hour;

type State = { nextCheckAt: number; failures: number };
export type Install = (version: string, paths: Paths, signal: AbortSignal) => Promise<boolean>;

/** Runs the same update a person runs, for exactly one release tag, and leaves the restart to the service. */
export const npxInstall = async (version: string, paths: Paths, signal: AbortSignal, node = process.execPath) => {
  // The npx beside the Node.js that runs the service. The PATH saved at connect can name a Node.js that is gone since.
  const folder = dirname(node);
  const npx = existsSync(join(folder, "npx")) ? join(folder, "npx") : "npx";
  const child = spawn(npx, ["--yes", `github:${releaseRepository}#v${version}`, "update", "--from-service", version], {
    cwd: homedir(), env: { ...process.env, PATH: [folder, process.env.PATH].filter(Boolean).join(delimiter), CONTEXT_RUNNER_HOME: paths.root },
    stdio: ["ignore", "inherit", "inherit"], detached: true,
  });
  const stop = () => { try { if (child.pid) process.kill(-child.pid, "SIGTERM"); } catch { /* Already gone. */ } };
  const timer = setTimeout(stop, 15 * 60_000);
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await new Promise<boolean>(resolve => {
      child.once("error", () => resolve(false));
      child.once("close", code => resolve(code === 0));
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
};

/** The plain release tags (`vX.Y.Z`) in a Git smart-HTTP reference list. Anything else in it is ignored. */
export function releaseTags(advertisement: string) {
  if (advertisement.length > 4 * 1024 * 1024) throw new RunnerError("GitHub returned an oversized list of runner releases.");
  const tags: string[] = [];
  let offset = 0;
  let announced = false;
  while (offset < advertisement.length) {
    const size = Number.parseInt(advertisement.slice(offset, offset + 4), 16);
    if (!/^[0-9a-f]{4}$/.test(advertisement.slice(offset, offset + 4)) || (size !== 0 && size < 4)) {
      throw new RunnerError("GitHub returned an unexpected list of runner releases.");
    }
    const line = size === 0 ? "" : advertisement.slice(offset + 4, offset + size).replace(/\n$/, "");
    offset += size === 0 ? 4 : size;
    if (line === "# service=git-upload-pack") announced = true;
    const ref = /^[0-9a-f]{40} (refs\/tags\/v\d{1,6}\.\d{1,6}\.\d{1,6})(?:\0.*)?$/s.exec(line)?.[1];
    if (ref) tags.push(ref.slice("refs/tags/".length));
  }
  if (!announced) throw new RunnerError("GitHub returned an unexpected list of runner releases.");
  return tags;
}

export function newestRelease(tags: string[], current: string) {
  let newest: string | undefined;
  for (const tag of tags) {
    const version = /^v(\d{1,6}\.\d{1,6}\.\d{1,6})$/.exec(tag)?.[1];
    if (version && compareVersions(version, newest ?? current) > 0) newest = version;
  }
  return newest;
}

export class SelfUpdate {
  constructor(
    private paths: Paths,
    private version: string,
    private fetcher: typeof fetch = fetch,
    private install: Install = npxInstall,
    private now = Date.now,
    private random = Math.random,
  ) {}

  private async state(): Promise<State | undefined> {
    const raw = await readPrivate(this.paths.updates).catch(() => undefined);
    const value = record(raw ? JSON.parse(raw) : undefined);
    return typeof value.nextCheckAt === "number" && typeof value.failures === "number" ? value as State : undefined;
  }

  private async schedule(failures: number) {
    const wait = failures ? Math.min(longestBackOff, checkEvery * 2 ** (failures - 1)) : checkEvery;
    await writeAtomic(this.paths.updates, JSON.stringify({ nextCheckAt: this.now() + wait * (0.9 + this.random() * 0.2), failures }));
  }

  /** After a start, wait a while before the first check so restarts do not add requests. */
  async begin() {
    const state = await this.state();
    const soonest = this.now() + (10 + this.random() * 30) * 60_000;
    if (!state || state.nextCheckAt < soonest) {
      await writeAtomic(this.paths.updates, JSON.stringify({ nextCheckAt: soonest, failures: state?.failures ?? 0 }));
    }
  }

  async due() {
    const state = await this.state();
    return !state || this.now() >= state.nextCheckAt;
  }

  /** A release this runner could not start counts as a failed update, and the runner returns to its own release. */
  async recordFailedStart() {
    await this.schedule(((await this.state())?.failures ?? 0) + 1);
  }

  /** Installs a newer release tag if there is one. True when the service should restart into it. */
  async check(signal: AbortSignal) {
    const failures = (await this.state())?.failures ?? 0;
    const before = await readLauncher(this.paths);
    if (!before || (before.previous && !await healthy(this.paths, before.release))) return false;
    try {
      const response = await this.fetcher(tagsUrl, {
        headers: { "user-agent": "git/2.0 (context-runner)" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]), redirect: "error",
      });
      if (!response.ok) throw new RunnerError(`GitHub did not list runner releases (HTTP ${response.status}).`);
      if (!response.headers.get("content-type")?.startsWith("application/x-git-upload-pack-advertisement")) {
        throw new RunnerError("GitHub returned an unexpected list of runner releases.");
      }
      const newest = newestRelease(releaseTags(await response.text()), this.version);
      if (!newest) {
        await this.schedule(0);
        return false;
      }
      console.log(`Installing Context Runner ${newest}.`);
      const installed = await this.install(newest, this.paths, signal);
      const after = await readLauncher(this.paths);
      if (installed && after?.previous === before.release && after.release !== before.release &&
          await releaseVersion(this.paths, after.release) === newest && await releaseVersion(this.paths, before.release)) {
        await this.schedule(0);
        return true;
      }
      // An install that says it worked but left another version behind is undone. A failed one changed nothing,
      // and a person's own update may be running at the same moment.
      if (installed && after?.release !== before.release) await writeLauncher(this.paths, before);
      throw new RunnerError(`Context Runner ${newest} could not be installed. This version keeps running.`);
    } catch (error) {
      if (signal.aborted) throw error;
      console.warn(error instanceof RunnerError ? error.message : "Could not check for a newer Context Runner.");
      await this.schedule(failures + 1);
      return false;
    }
  }
}
