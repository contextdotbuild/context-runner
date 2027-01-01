import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { BuildDepth, ExecutionMode } from "./profile.js";
import { RunnerError, version, type Command, type Report } from "./protocol.js";

export type StopReason = "shutdown" | "cancel" | "withdrawn";
export type Lane = {
  buildDepth: BuildDepth; executionMode: ExecutionMode;
  laneId: string; taskId: string; pid: number; scopeUnit: string | null; workDir: string;
  status: "running" | "completed" | "failed" | "cancelled"; startedAt: number;
  lastHeartbeatAt: number; logPath: string; stopReason: StopReason | null; sessionId: string | null;
};

type Phase = "preparing" | "invoked" | "finished";
export type Session = {
  id: string;
  targetId: string;
  cwd: string;
  title: string;
  updatedAt: number;
  state: "running" | "idle" | "blocked";
};
export type Claim = {
  outboxId: string;
  taskId: string;
  targetId: string;
  operation: string;
  digest: string;
  phase: Phase;
  cwd: string | null;
  sessionId: string | null;
  title: string;
  spoolId: string;
};
type Outcome = Pick<Report, "status" | "resumable" | "summary" | "fullReport" | "prUrl" | "question">;

export class Journal {
  private db: DatabaseSync;

  constructor(path: string) {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS claims (
        outboxId TEXT PRIMARY KEY, taskId TEXT NOT NULL, targetId TEXT NOT NULL,
        operation TEXT NOT NULL UNIQUE, digest TEXT NOT NULL, phase TEXT NOT NULL,
        cwd TEXT, sessionId TEXT, title TEXT NOT NULL, spoolId TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS lanes (
        laneId TEXT PRIMARY KEY, taskId TEXT NOT NULL, pid INTEGER NOT NULL, scopeUnit TEXT, workDir TEXT NOT NULL,
        status TEXT NOT NULL, startedAt INTEGER NOT NULL, lastHeartbeatAt INTEGER NOT NULL, logPath TEXT NOT NULL,
        stopReason TEXT, buildDepth TEXT NOT NULL, executionMode TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS claim_lane ON claims(spoolId);
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, targetId TEXT NOT NULL, cwd TEXT NOT NULL,
        title TEXT NOT NULL, updatedAt INTEGER NOT NULL, state TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reports (
        seq INTEGER PRIMARY KEY, targetId TEXT NOT NULL, payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS scope (connectionId TEXT PRIMARY KEY);
    `);
  }

  close() { this.db.close(); }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  bind(connectionId: string) {
    const existing = this.db.prepare("SELECT connectionId FROM scope").get();
    if (existing && existing.connectionId !== connectionId) {
      throw new RunnerError("Context changed this runner's connection. Disconnect and reconnect.", true);
    }
    if (!existing) this.db.prepare("INSERT INTO scope VALUES (?)").run(connectionId);
  }

  /** Exercise the write path even when bind found an existing connection. */
  checkWritable() {
    this.transaction(() => this.db.exec("UPDATE scope SET connectionId = connectionId"));
  }

  begin(command: Command): Claim | undefined {
    const thread = command.kind === "start" ? command.title : command.externalThreadId;
    const options = command.kind === "start" ? command.options : undefined;
    const digest = createHash("sha256").update(JSON.stringify([
      command.kind, command.taskId, command.targetId, command.text, command.workUrl, command.authorName, thread,
      ...(options?.model || options?.reasoningLevel || options?.baseBranch
        ? [options.model, options.reasoningLevel, options.baseBranch] : []),
      ...(options?.buildDepth ? [options.buildDepth] : []),
      ...(command.optionRefusal ? [command.optionRefusal] : []),
      ...(command.readOnly ? ["read-only"] : []),
    ])).digest("hex");
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM claims WHERE outboxId = ? OR operation = ?")
        .all(command.outboxId, command.idempotencyKey) as Claim[];
      if (existing.length) {
        const [first] = existing;
        if (existing.length !== 1 || first.digest !== digest ||
            first.outboxId !== command.outboxId || first.operation !== command.idempotencyKey) {
          throw new RunnerError("Context reused a command identity with different data.");
        }
        return;
      }
      const title = command.kind === "start" ? command.title ?? "Coding task" : "";
      const spoolId = randomUUID();
      this.db.prepare("INSERT INTO claims VALUES (?, ?, ?, ?, ?, 'preparing', NULL, NULL, ?, ?)")
        .run(command.outboxId, command.taskId, command.targetId, command.idempotencyKey, digest, title, spoolId);
      return { outboxId: command.outboxId, taskId: command.taskId, targetId: command.targetId,
        operation: command.idempotencyKey, digest, phase: "preparing", cwd: null, sessionId: null, title, spoolId };
    });
  }

  invoke(claim: Claim, cwd: string, existing?: string) {
    // Commit the execution boundary before spawning. Never replay a turn after this write.
    this.db.prepare("UPDATE claims SET phase = 'invoked', cwd = ?, sessionId = ? WHERE outboxId = ?").run(cwd, existing ?? null, claim.outboxId);
  }

  // A late or duplicate launcher must never start an already recovered claim.
  register(claim: Claim, logPath: string, depth: BuildDepth, mode: ExecutionMode, scopeUnit?: string) {
    const now = Date.now();
    return this.db.prepare(`
      INSERT OR IGNORE INTO lanes
      SELECT spoolId, taskId, ?, ?, cwd, 'running', ?, ?, ?, NULL, ?, ? FROM claims
      WHERE spoolId = ? AND phase = 'invoked'
    `).run(process.pid, scopeUnit ?? null, now, now, logPath, depth, mode, claim.spoolId).changes === 1;
  }

  lane(id: string) {
    return this.db.prepare(`SELECT lanes.*, claims.sessionId FROM lanes JOIN claims ON spoolId = laneId
      WHERE laneId = ?`).get(id) as Lane | undefined;
  }

  sessionDepth(sessionId: string) {
    const lane = this.db.prepare(`SELECT buildDepth FROM lanes JOIN claims ON spoolId = laneId
      WHERE sessionId = ? ORDER BY startedAt DESC LIMIT 1`).get(sessionId);
    return lane?.buildDepth as BuildDepth | undefined;
  }

  heartbeat(id: string) {
    this.db.prepare("UPDATE lanes SET lastHeartbeatAt = ? WHERE laneId = ? AND status = 'running'").run(Date.now(), id);
  }

  requestStop(id: string, reason: StopReason) {
    this.db.prepare("UPDATE lanes SET stopReason = ? WHERE laneId = ? AND status = 'running' AND stopReason IS NULL")
      .run(reason, id);
  }

  session(id: string) {
    return this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as Session | undefined;
  }

  sessions() {
    return this.db.prepare("SELECT * FROM sessions WHERE state != 'blocked' ORDER BY updatedAt DESC, id").all() as Session[];
  }

  attach(claim: Claim, id: string, cwd: string, title: string, advertiseRunning: boolean) {
    this.transaction(() => {
      const session = this.session(id);
      if (session && (session.targetId !== claim.targetId || session.cwd !== cwd)) {
        throw new RunnerError("The native session was already bound to a different workspace.");
      }
      this.db.prepare("UPDATE claims SET sessionId = ? WHERE outboxId = ?").run(id, claim.outboxId);
      this.db.prepare(`
        INSERT INTO sessions VALUES (?, ?, ?, ?, ?, 'running')
        ON CONFLICT (id) DO UPDATE SET state = 'running', updatedAt = excluded.updatedAt
      `).run(id, claim.targetId, cwd, title, Date.now());
      if (advertiseRunning) this.enqueue(claim, id, { status: "running" });
    });
  }

  finish(claim: Claim, sessionId: string | undefined, outcome: Outcome | undefined, state?: "idle" | "blocked") {
    this.transaction(() => {
      const updated = this.db.prepare("UPDATE claims SET phase = 'finished' WHERE outboxId = ? AND phase != 'finished'")
        .run(claim.outboxId);
      if (!updated.changes) return;
      const status = !outcome || outcome.status === "cancelled" ? "cancelled" :
        outcome.status === "failed" ? "failed" : "completed";
      this.db.prepare("UPDATE lanes SET status = ?, lastHeartbeatAt = ? WHERE laneId = ?")
        .run(status, Date.now(), claim.spoolId);
      if (sessionId && state) {
        this.db.prepare("UPDATE sessions SET state = ?, updatedAt = ? WHERE id = ?")
          .run(state, Date.now(), sessionId);
      }
      if (outcome) this.enqueue(claim, sessionId, outcome);
    });
  }

  private enqueue(claim: Claim, sessionId: string | undefined, outcome: Outcome) {
    const report: Report = {
      contractVersion: version, reportId: randomUUID(), taskId: claim.taskId, outboxId: claim.outboxId,
      externalThreadId: sessionId, ...outcome,
    };
    this.db.prepare("INSERT INTO reports (targetId, payload) VALUES (?, ?)").run(claim.targetId, JSON.stringify(report));
  }

  unfinished() {
    return this.db.prepare("SELECT * FROM claims WHERE phase != 'finished'").all() as Claim[];
  }

  reports() {
    const rows = this.db.prepare("SELECT * FROM reports ORDER BY seq").all() as {
      seq: number; targetId: string; payload: string;
    }[];
    return rows.map(({ seq, targetId, payload }) => ({ seq, targetId, report: JSON.parse(payload) as Report }));
  }

  clear(seq: number) { this.db.prepare("DELETE FROM reports WHERE seq = ?").run(seq); }

  hasReportFor(id: string) {
    return Boolean(this.db.prepare("SELECT 1 FROM reports WHERE json_extract(payload, '$.externalThreadId') = ? LIMIT 1").get(id));
  }
}

export function lock(path: string) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) return undefined;
    throw error;
  }
  return () => db.close();
}

/** True while a claimed turn has not finished. Read beside a running service, including one from release 0.1.x. */
export function busy(path: string) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  if (!existsSync(path)) return false;
  let db: InstanceType<typeof DatabaseSync>;
  try { db = new DatabaseSync(path, { readOnly: true }); } catch { return true; }
  try {
    return Boolean(db.prepare("SELECT 1 FROM claims WHERE phase != 'finished' LIMIT 1").get());
  } catch {
    return true;
  } finally {
    db.close();
  }
}
