import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { localText, loadConfig } from "./craft.js";
import { RunnerError } from "./errors.js";
import { calibrate, type Change } from "./profile.js";

export function git(...args: string[]) {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 << 20 });
  } catch {
    throw new RunnerError("Check the Git checkout and base revision.");
  }
}

const manifest = z.object({ scopes: z.record(z.string(), z.array(z.string())) });
function widened(path: string, base: string) {
  try {
    const current = localText(path);
    if (current === undefined) return false;
    const next = manifest.parse(JSON.parse(current)).scopes;
    const old = git("ls-tree", "-z", base, "--", path)
      ? manifest.parse(JSON.parse(git("show", base + ":" + path))).scopes : {};
    return Object.entries(next).some(([key, values]) => values.some(value => !old[key]?.includes(value)));
  } catch { return true; }
}

export function inspect(base = "HEAD", depth?: string) {
  const config = loadConfig({ depth });
  const revision = git("rev-parse", "--verify", "--end-of-options", base + "^{commit}").trim();
  const changes: Change[] = [];
  function add(path: string, lines: number) {
    const app = path === "context-app.json" || path.endsWith("/context-app.json");
    changes.push({ path, lines, widened: app && widened(path, revision), target: app ? dirname(path) : undefined });
  }
  // Include deletions as well as destinations, even for a pure rename out of a protected path.
  const diff = git("diff", "--no-ext-diff", "--no-renames", "--numstat", "-z", revision, "--");
  for (const row of diff.split("\0").filter(Boolean)) {
    const [plus, minus, ...name] = row.split("\t");
    add(name.join("\t"), plus === "-" ? Infinity : Math.max(Number(plus), Number(minus)));
  }
  for (const path of git("ls-files", "-z", "--others", "--exclude-standard").split("\0").filter(Boolean)) {
    const info = lstatSync(path);
    const count = info.isFile() && info.size < 65536 ? readFileSync(path, "utf8").trimEnd().split("\n").length : Infinity;
    add(path, count);
  }
  return { ...calibrate(changes, config.criticalPaths, config.depth), revision, config, changes };
}

export function checkAttribution(text: string) {
  if (/^\s*(?:co-authored-by:|generated (?:with|by) )/im.test(text))
    throw new RunnerError("Remove attribution trailers from the proposed commits.");
}

export function verifyLocal(result: ReturnType<typeof inspect>) {
  const { depth, config, critical, revision } = result;
  const commits = git("log", "--format=%B", revision + "..HEAD");
  checkAttribution(commits);
  if (["verified", "critical"].includes(depth) && !localText("EXPECTATIONS.md")?.trim())
    throw new RunnerError("Write EXPECTATIONS.md before verification.");
  const run = (command: string, args: string[], extra = {}) => {
    const check = spawnSync(command, args, { stdio: "inherit", env: { ...process.env, ...extra } });
    if (check.status !== 0) throw new RunnerError("Verification failed. Check the command output.");
  };
  run("git", ["diff", "--check", revision, "--"]);
  run("npm", ["run", "verify:task"]);
  if (depth === "critical" && critical.length && config.commands.mutation)
    run("/bin/sh", ["-c", config.commands.mutation], { FACTORY_CRITICAL_PATHS: JSON.stringify(critical) });
}
