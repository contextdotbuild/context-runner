import { z } from "zod";
import { workFacts, type WorkFacts } from "./checkpoint.js";
import { authorityOf, grant, type Authority, type Grant } from "./authority.js";
import { controls, settings, threadCommand, readRequest, type Interaction, type ReadRequest, type Settings } from "./controls.js";
import type { ExecutionReceipt } from "./session.js";
import type { BuildDepth } from "./profile.js";
export const version = 1;
export const targetLimit = 100;
export const threadLimit = 50;
/** The field Context uses to mark a command read-only: `readOnly: true` at the top of the command. Absent means read and write. */
export const readOnlyField = "readOnly";
/** The runner tells Context it takes read-only commands. Context sends `readOnly` only to a runner that says so. */
export const readOnlyCommands = true;
export type RunnerKind = "claude_code" | "codex";
export type Workspace = { id: string; name: string; description?: string };
export type OpenThread = {
  externalThreadId: string;
  title: string;
  targetId: string;
  targetName: string;
  status: "idle" | "running";
  updatedAt: number;
};
export type ReasoningLevel = "low" | "medium" | "high" | "xhigh";
export type StartOptions = { providerId?: string; serviceTier?: string; buildDepth?: BuildDepth; model?: string; reasoningLevel?: ReasoningLevel; baseBranch?: string };
export type Command = Authority & {
  outboxId: string;
  taskId: string;
  targetId: string;
  idempotencyKey: string;
  text: string;
  workUrl: string;
  authorName: string;
  /** Run with no file writes and no network, whatever the runner's access. */
  readOnly?: true;
  optionRefusal?: string;
  checkpoint?: WorkFacts;
} & (
  { kind: "start"; title?: string; options?: StartOptions } |
  { kind: "update_settings"; settings: Settings } |
  (z.infer<typeof threadCommand> & { externalThreadId: string; options?: StartOptions })
);
export type Report = {
  contractVersion: 1;
  outboxId: string;
  taskId?: string;
  reportId: string;
  externalThreadId?: string;
  turnId?: string;
  pendingInteraction?: Interaction;
  archived?: boolean;
  delivery?: "queued" | "injected" | "interrupted";
  receipt?: ExecutionReceipt;
  status: "queued" | "done" | "running" | "idle" | "waiting_for_input" | "pr_opened" | "failed" | "cancelled";
  resumable?: boolean;
  summary?: string;
  /** The whole report when the summary was cut. Context may not accept this field yet. */
  fullReport?: string;
  question?: string;
  prUrl?: string;
};
/** What a runner can enforce, as Context names it. */
export type Ability = "read_only" | "sandbox" | typeof controls[number];
export type Sync = {
  contractVersion: 1;
  runnerName: string;
  runnerKind: RunnerKind;
  runnerVersion?: string;
  abilities?: Ability[];
  workspaces: Workspace[];
  claimLimit: number;
  openThreads?: OpenThread[];
  runOptions?: { supportsProviderId?: boolean; profiles?: { id: string; name: string; kind: string }[]; supportsModel?: boolean; supportsReasoningLevel?: boolean; supportsBaseBranch?: boolean };
};
export type Synced = { connectionId: string; disabledTargetIds: string[]; commands: Command[]; readRequests?: ReadRequest[]; softwareGrants?: Grant[] };

import { RunnerError } from "./errors.js";
export { RunnerError };

export const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function bounded(value: unknown, limit = 256): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit && value.trim() === value;
}

export function httpsUrl(value: unknown): value is string {
  if (!bounded(value, 2048) || !value.startsWith("https://")) return false;
  const url = URL.parse(value);
  return Boolean(url && !url.username && !url.password);
}

const modelPattern = /^[A-Za-z0-9._:/@-]{1,120}$/u;
const branchPattern = /^(?!-)[A-Za-z0-9._/+\-]{1,256}$/u;

export function isReasoningLevel(value: unknown): value is ReasoningLevel {
  return value === "low" || value === "medium" || value === "high" || value === "xhigh";
}

class RunnerOptionInvalid extends RunnerError {}

function parseStartOptions(value: unknown): StartOptions {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RunnerOptionInvalid("Context returned invalid coding start options.");
  }
  const { model, reasoningLevel, baseBranch, buildDepth, providerId, profile, serviceTier } = record(value);
  if ([providerId, profile, serviceTier].some(v => v !== undefined && (!bounded(v) || !modelPattern.test(v))) ||
      (providerId && profile && providerId !== profile) ||
      Object.keys(value).some(k => !["executionMode","providerId","profile","model","serviceTier","reasoningLevel","baseBranch","buildDepth"].includes(k))) {
    throw new RunnerOptionInvalid("Unsupported coding execution options.");
  }
  if (buildDepth !== undefined && buildDepth !== "quick_change" && buildDepth !== "verified_build") {
    throw new RunnerOptionInvalid("Context returned an unsupported build depth.");
  }
  if (model !== undefined && (typeof model !== "string" || !modelPattern.test(model))) {
    throw new RunnerOptionInvalid("Context returned an invalid coding model.");
  }
  if (reasoningLevel !== undefined && !isReasoningLevel(reasoningLevel)) {
    throw new RunnerOptionInvalid("Context returned an unsupported coding reasoning level. Use low, medium, high or xhigh.");
  }
  if (baseBranch !== undefined && (typeof baseBranch !== "string" || !branchPattern.test(baseBranch) ||
      baseBranch === "HEAD" || baseBranch.includes("..") || baseBranch.endsWith(".") ||
      baseBranch.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".lock")))) {
    throw new RunnerOptionInvalid("Context returned an invalid coding base branch.");
  }
  return { model, reasoningLevel, baseBranch, ...(providerId || profile ? { providerId: (providerId ?? profile) as string } : {}), ...(serviceTier ? { serviceTier: serviceTier as string } : {}), ...(buildDepth ? { buildDepth } : {}) };
}

function parseCommand(value: unknown): Command {
  const item = record(value);
  const { kind, outboxId, taskId, targetId, idempotencyKey, title, externalThreadId, text, workUrl, authorName } = item;
  if (kind === "update_settings" && bounded(outboxId) && bounded(idempotencyKey) && bounded(authorName) &&
      httpsUrl(workUrl) && typeof text === "string" && text.length <= 8000) {
    const parsed = settings.safeParse(item.settings);
    if (!parsed.success) throw new RunnerError("Invalid runner settings.");
    return { kind, settings: parsed.data, outboxId, taskId: "", targetId: "", idempotencyKey, text, workUrl, authorName };
  }
  if (!bounded(outboxId) || !bounded(taskId) || !bounded(targetId) || !bounded(idempotencyKey) ||
    !bounded(authorName) || !httpsUrl(workUrl) || typeof text !== "string" || text.length > 8000) {
    throw new RunnerError("Context returned an invalid coding command.");
  }
  const marker = item[readOnlyField];
  if (marker !== undefined && typeof marker !== "boolean") throw new RunnerError("Context returned an invalid coding command.");
  const facts = item.checkpoint === undefined ? undefined : workFacts.safeParse(item.checkpoint);
  if (facts && (!facts.success || (kind !== "start" && kind !== "message"))) throw new RunnerError("Invalid task checkpoint.");
  const fields = { ...authorityOf(item), ...(facts && { checkpoint: facts.data }), outboxId, taskId, targetId, idempotencyKey, text, workUrl, authorName, ...(marker ? { readOnly: true as const } : {}) };
  if (kind === "start" && externalThreadId === undefined && (title === undefined || bounded(title))) {
    const start = { ...fields, kind: "start" as const, title };
    if (item.options === undefined) return start;
    try {
      return { ...start, options: parseStartOptions(item.options) };
    } catch (error) {
      if (!(error instanceof RunnerOptionInvalid)) throw error;
      return { ...start, optionRefusal: error.message };
    }
  }
  const thread = threadCommand.safeParse(item);
  if (thread.success && bounded(externalThreadId)) {
    const result = { ...fields, ...thread.data, externalThreadId };
    if (item.options === undefined) return result;
    if (kind === "message") {
      try {
        const options = parseStartOptions(item.options);
        if (!options.baseBranch && !options.buildDepth) return { ...result, options };
      } catch (error) {
        if (!(error instanceof RunnerOptionInvalid)) throw error;
        return { ...result, optionRefusal: error.message };
      }
    }
    return { ...result, optionRefusal: "Run options apply only to coding starts." };
  }
  throw new RunnerError("Context returned an invalid coding command.");
}

export function parseSync(value: unknown, limit: number): Synced {
  const { contractVersion, connectionId, disabledTargetIds, commands, readRequests, softwareGrants } = record(value);
  if (contractVersion !== version || !bounded(connectionId) ||
    !Array.isArray(commands) || commands.length > limit) {
    throw new RunnerError("Context returned an incompatible runner sync response.");
  }
  // An older Context deployment cannot tell the runner which projects are private.
  if (!Array.isArray(disabledTargetIds) || !disabledTargetIds.every(id => bounded(id))) {
    throw new RunnerError("Context does not support runner project privacy on this endpoint yet.");
  }
  return { connectionId, disabledTargetIds, commands: commands.map(parseCommand),
    ...(readRequests !== undefined && { readRequests: z.array(readRequest).max(5).parse(readRequests) }),
    ...(softwareGrants !== undefined && { softwareGrants: z.array(grant.extend({ revoked: z.boolean().optional() })).parse(softwareGrants) }) };
}
