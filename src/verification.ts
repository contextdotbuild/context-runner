// This module is also embedded in launch.mjs. Keep it independent of the candidate's imports.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

export const verificationWindow = 90_000;
export type RollbackReason = "startup_failed" | "interrupted" | "verification_timeout" | "check_in_refused" | "runtime_check_failed";

/** Start the clock on activation, not while the outgoing service is finishing a task. */
export function verificationDeadline(folder: string) {
  const pending = join(folder, "pending_verification");
  const saved = existsSync(pending) && readFileSync(pending, "utf8");
  if (saved) {
    const deadline = Number(saved);
    return Number.isFinite(deadline) ? Math.min(deadline, Date.now() + verificationWindow) : 0;
  }
  const deadline = Date.now() + verificationWindow;
  writeFileSync(pending, String(deadline), { mode: 0o600 });
  return deadline;
}

/** Synchronous so even a failure importing the candidate or an abrupt process exit can restore the launcher. */
export function rollback(root: string, candidate: string, fallback: string, reason: RollbackReason) {
  const folder = join(root, "installed", candidate);
  const launcher = join(root, "launch.mjs");
  if (existsSync(join(folder, "healthy")) || !existsSync(launcher)) return;
  const current = readFileSync(launcher, "utf8");
  if (!current.includes('const release = "' + candidate + '";') ||
      !current.includes('const previous = "' + fallback + '";')) return;

  const event = JSON.stringify({ event: "release_rollback", candidate, previous: fallback, reason, at: Date.now() });
  const temporary = launcher + "." + randomUUID() + ".tmp";
  writeFileSync(temporary, '#!/usr/bin/env node\nconst release = "' + fallback +
    '";\nawait import("./installed/" + release + "/dist/cli.js");\n', { flag: "wx", mode: 0o700 });
  renameSync(temporary, launcher);
  try {
    writeFileSync(join(folder, "rollback.json"), event, { mode: 0o600 });
  } catch { /* The candidate directory itself may be missing or unwritable. */ }
  try { writeSync(2, event + "\n"); } catch { /* A supervisor can close its log stream before exit. */ }
}

/** The service manager restarts launch.mjs. A hard crash leaves the start marker for the next invocation. */
export function watchCandidate(root: string, candidate: string, fallback: string) {
  const folder = join(root, "installed", candidate);
  const starts = join(folder, "starts");
  const fail = (reason: RollbackReason) => rollback(root, candidate, fallback, reason);
  // A service-file repair can deliberately restart the candidate while it is still starting.
  // Allow that clean shutdown to resume the same trial, without extending its deadline.
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      stopping = true;
      if (!process.listenerCount(signal)) process.exit(0); // Before the CLI installed its shutdown handler.
    });
  }
  process.once("exit", code => {
    if (stopping && !code) rmSync(starts, { force: true });
    else fail(code ? "startup_failed" : "interrupted");
  });
  if (existsSync(starts)) {
    fail("interrupted");
    process.exit(0);
  }
  writeFileSync(starts, "1", { mode: 0o600 });
  const deadline = verificationDeadline(folder);
  // Last resort if startup or a request never settles, even after the runner's abort signal.
  setTimeout(() => {
    if (existsSync(join(folder, "healthy"))) return;
    fail("verification_timeout");
    process.exit(0);
  }, Math.max(0, deadline - Date.now()) + 1000).unref();
}
