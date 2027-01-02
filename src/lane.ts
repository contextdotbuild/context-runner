import { gatewayEnv } from "./session-gateway.js";
import type { Harness } from "./session.js";
import type { Config } from "./state.js";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import type { BuildDepth, ExecutionMode } from "./profile.js";
import type { TurnOptions } from "./adapters.js";
import { lock, type Claim, type Journal } from "./journal.js";
import { RunnerError } from "./protocol.js";

export type Job = {
  claim: Claim;
  title: string;
  harness?: Harness;
  instructions?: Config["instructions"];
  externalId?: string;
  compact?: boolean;
  checkpoint?: import("./checkpoint.js").WorkFacts;
  options: Omit<TurnOptions, "signal" | "session" | "result"> & { buildDepth: BuildDepth; executionMode: ExecutionMode };
};

// The worker owns this lock from registration through the final commit. PIDs
// are diagnostic only. A recycled PID must never receive a cancellation.
export function workerPresent(spool: string) {
  const release = lock(spool + ".lock");
  release?.();
  return !release;
}

async function launch(job: Job, journal: Journal, scopeUnit?: string) {
  const program = [process.execPath, fileURLToPath(new URL("./worker.js", import.meta.url))];
  const [binary, ...args] = scopeUnit
    ? ["/usr/bin/systemd-run", "--user", "--scope", "--quiet", "--unit=" + scopeUnit, "--", ...program]
    : program;
  const env = job.harness?.adapter === "gateway_http" ? gatewayEnv(process.env) : { ...process.env };
  if (job.harness?.adapter !== "gateway_http") delete env.FACTORY_GATEWAY_TOKEN;
  const child = spawn(binary, args, { env, detached: true, stdio: ["pipe", "ignore", "ignore"] });
  let exited = false;
  child.once("error", () => { exited = true; });
  child.once("exit", () => { exited = true; });
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify({ ...job, scopeUnit }));
  child.unref();
  // The only hand-off is stdin. Do not release the supervisor lock until the
  // worker has taken ownership, including during a concurrent upgrade.
  const deadline = Date.now() + 15_000;
  while (!exited && Date.now() < deadline && !journal.lane(job.claim.spoolId)) await wait(25);
  if (journal.lane(job.claim.spoolId)) return true;
  if (!exited) throw new RunnerError("The detached worker did not register in time.");
  return false;
}

export async function launchLane(job: Job, journal: Journal) {
  if (job.harness?.adapter !== "gateway_http" && process.platform === "linux" && existsSync("/usr/bin/systemd-run") &&
      await launch(job, journal, "context-lane-" + job.claim.spoolId + ".scope")) return;
  if (!await launch(job, journal)) throw new RunnerError("Could not start the detached worker.");
}
