import { instructionContext, type InstructionScope } from "./instructions.js";
import { harnessSchema, type Harness } from "./session.js";
import { isDepth, type BuildDepth, type ExecutionMode } from "./profile.js";
import { homedir } from "node:os";
import { resolve, join } from "node:path";
import { bounded, record, RunnerError, type RunnerKind } from "./protocol.js";
import { privateDirectory, readPrivate, Secrets, writeAtomic } from "./secrets.js";
import type { Project, Repository } from "./projects.js";

export type Config = {
  id: string;
  kind: RunnerKind;
  harnesses?: Harness[];
  instructions?: { bundle: string; trustFile: string; context: Pick<InstructionScope, "firmId" | "audienceId" | "role"> };
  name: string;
  path: string;
  fullAccess: boolean;
  executionMode?: ExecutionMode;
  buildDepth?: BuildDepth;
  projects: Project[];
  /** Projects the person stopped sharing. Discovery and updates never share them again. */
  removed?: Repository[];
  /** Absent means on. */
  autoUpdate?: boolean;
  disconnecting?: true;
};

export function statePaths(root = resolve(process.env.CONTEXT_RUNNER_HOME ?? join(homedir(), ".context-runner"))) {
  return {
    root, config: join(root, "config.json"), status: join(root, "status.json"), updates: join(root, "updates.json"),
    managementLock: join(root, "management.lock"), serviceLock: join(root, "service.lock"),
    journal: join(root, "journal.sqlite"), launcher: join(root, "launch.mjs"),
    spool: join(root, "spool"), installed: join(root, "installed"),
    worktrees: root + "-worktrees", logs: join(root, "runner.log"),
    secrets: new Secrets(join(root, "secrets")),
  };
}
export type Paths = ReturnType<typeof statePaths>;

export async function readConfig(paths: Paths): Promise<Config | undefined> {
  if (!await privateDirectory(paths.root, false)) return undefined;
  const raw = await readPrivate(paths.config);
  if (!raw) return undefined;
  const config = record(JSON.parse(raw));
  if (typeof config.id !== "string" || !/^[0-9a-f]{20}$/.test(config.id) ||
      (config.kind !== "codex" && config.kind !== "claude_code") ||
      (config.harnesses !== undefined && !harnessSchema.array().min(1).max(32).safeParse(config.harnesses).success) ||
      (config.instructions !== undefined && (!instructionContext.safeParse(record(config.instructions).context).success ||
        !bounded(record(config.instructions).bundle,4096) || !bounded(record(config.instructions).trustFile,4096))) ||
      !bounded(config.name) || typeof config.path !== "string" || typeof config.fullAccess !== "boolean" ||
      (config.buildDepth !== undefined && !isDepth(config.buildDepth)) ||
      (config.executionMode !== undefined && !(config.fullAccess
        ? config.executionMode === "local_yolo" || config.executionMode === "sandbox_yolo"
        : config.executionMode === "local_workspace")) ||
      !Array.isArray(config.projects) || config.projects.some(project => !bounded(project?.id) ||
        !bounded(project?.name) || typeof project?.path !== "string" || typeof project.git !== "boolean") ||
      (config.removed !== undefined && (!Array.isArray(config.removed) ||
        config.removed.some(item => typeof item?.path !== "string"))) ||
      (config.autoUpdate !== undefined && typeof config.autoUpdate !== "boolean")) {
    throw new RunnerError("The local runner configuration is invalid.");
  }
  return config as Config;
}

export function saveConfig(paths: Paths, config: Config) {
  return writeAtomic(paths.config, JSON.stringify(config));
}

export type Health = {
  id: string; pid: number; mode: "service" | "foreground"; version?: string;
  detachedLanes?: true; checkedAt?: number; connectionId?: string; error?: string;
};

export async function readHealth(paths: Paths): Promise<Health | undefined> {
  const raw = await readPrivate(paths.status);
  return raw ? JSON.parse(raw) as Health : undefined;
}
