export const version = 1;
export const targetLimit = 100;
export const threadLimit = 50;
export type RunnerKind = "claude_code" | "codex";
export type Workspace = { id: string; name: string };
export type OpenThread = {
  externalThreadId: string;
  title: string;
  targetId: string;
  targetName: string;
  status: "idle" | "running";
  updatedAt: number;
};
export type Command = {
  outboxId: string;
  taskId: string;
  targetId: string;
  idempotencyKey: string;
  text: string;
  workUrl: string;
  authorName: string;
} & (
  { kind: "start"; title?: string } |
  { kind: "message" | "cancel"; externalThreadId: string }
);
export type Report = {
  contractVersion: 1;
  outboxId: string;
  taskId: string;
  reportId: string;
  externalThreadId?: string;
  status: "running" | "idle" | "waiting_for_input" | "pr_opened" | "failed" | "cancelled";
  summary?: string;
  question?: string;
  prUrl?: string;
};
export type Sync = {
  contractVersion: 1;
  runnerName: string;
  runnerKind: RunnerKind;
  workspaces: Workspace[];
  claimLimit: number;
  openThreads?: OpenThread[];
};
export type Synced = { connectionId: string; disabledTargetIds: string[]; commands: Command[] };

export class RunnerError extends Error {
  constructor(message: string, readonly definitive = false, readonly retryAfterMs?: number) {
    super(message);
  }
}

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

function parseCommand(value: unknown): Command {
  const item = record(value);
  const { kind, outboxId, taskId, targetId, idempotencyKey, title, externalThreadId, text, workUrl, authorName } = item;
  if (!bounded(outboxId) || !bounded(taskId) || !bounded(targetId) || !bounded(idempotencyKey) ||
    !bounded(authorName) || !httpsUrl(workUrl) || typeof text !== "string" || text.length > 8000) {
    throw new RunnerError("Context returned an invalid coding command.");
  }
  const fields = { outboxId, taskId, targetId, idempotencyKey, text, workUrl, authorName };
  if (kind === "start" && externalThreadId === undefined && (title === undefined || bounded(title))) {
    return { ...fields, kind, title };
  }
  if ((kind === "message" || kind === "cancel") && bounded(externalThreadId)) {
    return { ...fields, kind, externalThreadId };
  }
  throw new RunnerError("Context returned an invalid coding command.");
}

export function parseSync(value: unknown, limit: number): Synced {
  const { contractVersion, connectionId, disabledTargetIds, commands } = record(value);
  if (contractVersion !== version || !bounded(connectionId) ||
    !Array.isArray(commands) || commands.length > limit) {
    throw new RunnerError("Context returned an incompatible runner sync response.");
  }
  // An older Context deployment cannot tell the runner which projects are private.
  if (!Array.isArray(disabledTargetIds) || !disabledTargetIds.every(id => bounded(id))) {
    throw new RunnerError("Context does not support runner project privacy on this endpoint yet.");
  }
  return { connectionId, disabledTargetIds, commands: commands.map(parseCommand) };
}
