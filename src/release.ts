import { copyRuntime } from "./runtime.js";
import { randomBytes } from "node:crypto";
import { chmod, cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RunnerError } from "./protocol.js";
import { missing, privateDirectory, writeAtomic } from "./secrets.js";
import type { Paths } from "./state.js";

const code = dirname(fileURLToPath(import.meta.url));
const versionPattern = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i;
const releasePattern = /^[a-z0-9.-]+$/i;
/** A new release that stops this many times before it first runs a check-in loop gives way to the previous one. */
export const failedStarts = 3;

export async function packageVersion(from = code) {
  const manifest = JSON.parse(await readFile(join(from, "..", "package.json"), "utf8")) as { version: unknown };
  if (typeof manifest.version !== "string" || !versionPattern.test(manifest.version)) {
    throw new RunnerError("The runner package version is invalid.");
  }
  return manifest.version;
}

/** Orders plain release versions. A pre-release sorts before its release. */
export function compareVersions(a: string, b: string) {
  const parse = (value: string) => {
    const [core, pre] = value.split(/-(.*)/s);
    return { parts: core.split(".").map(Number), pre };
  };
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < 3; index++) {
    const difference = (left.parts[index] ?? 0) - (right.parts[index] ?? 0);
    if (difference) return Math.sign(difference);
  }
  if (left.pre === right.pre) return 0;
  if (left.pre === undefined) return 1;
  if (right.pre === undefined) return -1;
  return left.pre < right.pre ? -1 : 1;
}

/** The installed release this copy of the code runs from, if it runs from one. */
export async function ownRelease(paths: Paths, from = code) {
  const release = dirname(from);
  const installed = await realpath(paths.installed).catch(() => paths.installed);
  return dirname(release) === installed ? release.slice(installed.length + 1) : undefined;
}

type Launcher = { release: string; previous?: string };

export async function readLauncher(paths: Paths): Promise<Launcher | undefined> {
  const text = await readFile(paths.launcher, "utf8").catch(error => { if (!missing(error)) throw error; });
  if (!text) return undefined;
  // Releases 0.1.x wrote one import line.
  const legacy = /^import "\.\/installed\/([a-z0-9.-]+)\/dist\/cli\.js";$/im.exec(text);
  if (legacy) return { release: legacy[1] };
  const release = /^const release = "([a-z0-9.-]+)";$/im.exec(text)?.[1];
  const previous = /^const previous = "([a-z0-9.-]+)";$/im.exec(text)?.[1];
  return release ? { release, ...(previous ? { previous } : {}) } : undefined;
}

export async function releaseVersion(paths: Paths, release: string) {
  return packageVersion(join(paths.installed, release, "dist")).catch(() => undefined);
}

const marker = (paths: Paths, release: string, name: "healthy" | "starts" | "pending_verification") => join(paths.installed, release, name);

export async function healthy(paths: Paths, release: string) {
  return lstat(marker(paths, release, "healthy")).then(() => true, () => false);
}

export async function markHealthy(paths: Paths, release: string) {
  const target = marker(paths, release, "healthy");
  try {
    await rename(marker(paths, release, "pending_verification"), target);
  } catch (error) {
    // Upgrades from older launchers may not have a pending marker.
    if (!missing(error)) throw error;
    await writeFile(target, "", { mode: 0o600 });
  }
}

/** True when this release stopped too often to keep running and the launcher gave way to the previous one. */
export async function failedToStart(paths: Paths, release: string) {
  const starts = await readFile(marker(paths, release, "starts"), "utf8").then(Number, () => 0);
  return starts >= failedStarts && !await healthy(paths, release);
}

async function launcherText({ release, previous }: Launcher) {
  if (!releasePattern.test(release) || (previous && !releasePattern.test(previous))) {
    throw new RunnerError("The runner release name is invalid.");
  }
  const guard = await readFile(join(code, "verification.js"), "utf8");
  return `#!/usr/bin/env node
// Written by Context Runner. The recovery code must work even if the new release cannot load.
import { fileURLToPath } from "node:url";
${guard}
const release = "${release}";
${previous ? `const previous = "${previous}";` : "const previous = undefined;"}
let use = release;
const folder = new URL("./installed/" + release + "/", import.meta.url);
if (previous && !existsSync(new URL("healthy", folder))) {
  if (process.argv[2] === "_service") {
    watchCandidate(fileURLToPath(new URL(".", import.meta.url)), release, previous);
  } else {
    let starts = 0;
    try { starts = Number(readFileSync(new URL("starts", folder), "utf8")) || 0; } catch {}
    if (starts >= ${failedStarts}) use = previous;
    else writeFileSync(new URL("starts", folder), String(starts + 1), { mode: 0o600 });
  }
}
await import("./installed/" + use + "/dist/cli.js");
`;
}

export async function writeLauncher(paths: Paths, launcher: Launcher) {
  await writeAtomic(paths.launcher, await launcherText(launcher));
  await chmod(paths.launcher, 0o700);
}

/** Copies this code into the runner's storage and points the launcher at it. The running service keeps its own copy. */
export async function installRelease(paths: Paths) {
  const version = await packageVersion();
  const release = `${version}-${randomBytes(4).toString("hex")}`;
  await privateDirectory(paths.installed, true);
  const temporary = join(paths.installed, release + ".installing");
  await mkdir(temporary, { mode: 0o700 });
  try {
    await cp(code, join(temporary, "dist"), { recursive: true });
    await cp(join(code, "..", "craft"), join(temporary, "craft"), { recursive: true });
    await copyRuntime(temporary);
    await writeAtomic(join(temporary, "package.json"), JSON.stringify({ type: "module", version }));
    await writeFile(join(temporary, "pending_verification"), "", { mode: 0o600 });
    await rename(temporary, join(paths.installed, release));
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
  if (await releaseVersion(paths, release) !== version) throw new RunnerError("The runner copy could not be checked.");
  const current = await readLauncher(paths);
  let previous = current?.previous;
  if (current && await releaseVersion(paths, current.release)) {
    // Legacy connections predate both the fallback and the verification markers.
    const legacy = !previous && !await lstat(marker(paths, current.release, "pending_verification"))
      .catch(error => { if (!missing(error)) throw error; });
    if (legacy || await healthy(paths, current.release)) previous = current.release;
  }
  await writeLauncher(paths, { release, ...(previous ? { previous } : {}) });
  return { version, release };
}

/** Retire old, verified copies only. The active pair is always protected. */
export async function pruneReleases(paths: Paths, keep: (string | undefined)[]) {
  const entries = await readdir(paths.installed).catch(error => { if (!missing(error)) throw error; return []; });
  // Snapshot entries first: a concurrent install may have switched launchers or still be copying its files.
  const launcher = await readLauncher(paths);
  if (!launcher) return;
  const retained = new Set([...keep, launcher.release, launcher.previous]);
  for (const entry of entries) {
    // A copy still being written belongs to an install in progress.
    if (retained.has(entry) || entry.endsWith(".installing")) continue;
    // An unverified copy can be between rename and activation, or retained for rollback diagnostics.
    if (await healthy(paths, entry)) await rm(join(paths.installed, entry), { recursive: true, force: true });
  }
}
