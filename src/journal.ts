import { authorityOf, type Authority } from "./authority.js";
import { SessionStore } from "./session-store.js";
import { chmodSync } from "node:fs";
import { redactFailure } from "./adapters.js";
import { redactContent } from "./diagnostics.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { BuildDepth, ExecutionMode } from "./profile.js";
import { RunnerError, version, type Command, type Report } from "./protocol.js";

export type StopReason = "shutdown" | "cancel" | "withdrawn";
export type Lane = {
  buildDepth: BuildDepth; executionMode: ExecutionMode;
  laneId: string; taskId: string; pid: number; scopeUnit: string | null; workDir: string;
  status: "running" | "completed" | "failed" | "cancelled"; startedAt: number;
  lastHeartbeatAt: number; logPath: string; stopReason: StopReason | null; sessionId: string | null;
};

type Phase = "queued" | "preparing" | "invoked" | "finished";
export type Session = {
  id: string;
  targetId: string;
  cwd: string;
  title: string;
  updatedAt: number;
  state: "running" | "idle" | "blocked";
};
export type Claim = Authority & {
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
type Outcome = Pick<Report, "status" | "resumable" | "summary" | "fullReport" | "prUrl" | "question" | "receipt" | "delivery" | "turnId" | "pendingInteraction" | "archived">;

export class Journal extends SessionStore {

  constructor(path: string) {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const db = new DatabaseSync(path);
    if (path !== ":memory:") chmodSync(path, 0o600);
    db.exec("PRAGMA busy_timeout = 5000");
    super(db);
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

  transaction<T>(fn: () => T): T {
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
    const thread = command.kind === "start" ? command.title : command.kind === "update_settings" ? undefined : command.externalThreadId;
    const options = command.kind === "start" ? command.options : undefined;
    const policy = authorityOf(command);
    const { kind, outboxId, taskId, targetId, idempotencyKey, text, workUrl, authorName, optionRefusal, readOnly,
      title: _title, externalThreadId: _thread, options: _options, ...extensions } = command as Command & {
      title?: string; externalThreadId?: string; options?: unknown };
    const digest = createHash("sha256").update(JSON.stringify([
      command.kind, command.taskId, command.targetId, command.text, command.workUrl, command.authorName, thread,
      ...(options?.model || options?.reasoningLevel || options?.baseBranch
        ? [options.model, options.reasoningLevel, options.baseBranch] : []),
      ...(options?.buildDepth ? [options.buildDepth] : []),
      ...(command.optionRefusal ? [command.optionRefusal] : []),
      ...(Object.keys(extensions).length ? [extensions] : []),
      ...(options?.providerId || options?.serviceTier ? [options.providerId,options.serviceTier] : []),
      ...(command.kind === "message" && command.options ? [command.options] : []),
      ...(command.readOnly ? ["read-only"] : []),
    ])).digest("hex");
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM claims WHERE outboxId = ? OR operation = ?")
        .all(command.outboxId, command.idempotencyKey) as unknown as Claim[];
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
      this.set("claim",spoolId,policy);
      return { ...policy, outboxId: command.outboxId, taskId: command.taskId, targetId: command.targetId,
        operation: command.idempotencyKey, digest, phase: "preparing", cwd: null, sessionId: null, title, spoolId };
    });
  }

  recordCorrection(id: string, text: string) {
    this.transaction(() => {
      const cp = this.get("checkpoint",id);
      if (cp) this.set("checkpoint",id,{ ...cp,corrections:[...cp.corrections,text].slice(-6) });
    });
  }

  defer(claim: Claim, session: string, command: Command, due: number) {
    this.transaction(() => {
      this.editQueue(claim.outboxId,session,command,due);
      this.db.prepare("UPDATE claims SET phase='queued', sessionId=? WHERE outboxId=?").run(session,claim.outboxId);
      this.enqueue(claim,session,{ status: "queued",delivery: "queued" });
    });
  }

  takeQueued(id: string, session: string) {
    return this.transaction(() => {
      const row = this.db.prepare("UPDATE claims SET phase='preparing' WHERE outboxId=? AND sessionId=? AND phase='queued' RETURNING *")
        .get(id,session) as Claim | undefined;
      if (row) this.editQueue(id,session);
      return row && { ...row,...this.get("claim",row.spoolId) };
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

  latestExecution(sessionId: string) {
    return this.db.prepare(`SELECT buildDepth, status, outboxId FROM lanes JOIN claims ON spoolId = laneId
      WHERE sessionId = ? ORDER BY startedAt DESC, lanes.rowid DESC LIMIT 1`).get(sessionId);
  }

  sessionDepth(sessionId: string) {
    return this.latestExecution(sessionId)?.buildDepth as BuildDepth | undefined;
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

  sessions(includeFailed = false) {
    return this.db.prepare("SELECT * FROM sessions WHERE ? OR state != 'blocked' ORDER BY updatedAt DESC, id").all(Number(includeFailed)) as Session[];
  }

  rename(id: string, title: string) {
    this.db.prepare("UPDATE sessions SET title=?,updatedAt=? WHERE id=?").run(title,Date.now(),id);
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
          .run(outcome?.resumable === false ? "blocked" : state, Date.now(), sessionId);
      }
      if (outcome) this.enqueue(claim, sessionId, outcome);
    });
  }

  progress(claim: Claim, sessionId: string, outcome: Outcome) {
    // A supervisor observing the timeline must also see the corresponding report.
    this.transaction(() => this.enqueue(claim,sessionId,outcome));
  }

  private enqueue(claim: Claim, sessionId: string | undefined, outcome: Outcome) {
    // Both the supervisor and detached workers write reports here.
    outcome = redactFailure(outcome);
    if (outcome.receipt) this.set("execution",claim.spoolId,outcome.receipt);
    if (sessionId && this.session(sessionId)?.targetId === claim.targetId) {
      this.event(sessionId,{ ...outcome,summary: outcome.summary && redactContent(outcome.summary) });
    }
    const report: Report = {
      contractVersion: version, reportId: randomUUID(), taskId: claim.taskId || undefined, outboxId: claim.outboxId,
      externalThreadId: sessionId, ...outcome,
    };
    this.db.prepare("INSERT INTO reports (targetId, payload) VALUES (?, ?)").run(claim.targetId, JSON.stringify(report));
  }

  unfinished() {
    return (this.db.prepare("SELECT * FROM claims WHERE phase IN ('preparing','invoked')").all() as unknown as Claim[])
      .map(c => ({ ...c, ...this.get("claim",c.spoolId) }));
  }

  reports() {
    const rows = this.db.prepare("SELECT * FROM reports ORDER BY seq").all() as {
      seq: number; targetId: string; payload: string;
    }[];
    return rows.map(({ seq, targetId, payload }) => ({ seq, targetId, report: JSON.parse(payload) as Report }));
  }

  // A detached worker from an older version may still finish a turn after upgrade.
  pendingReports() {
    const rows = this.reports();
    for (const row of rows) {
      const { report, seq } = row;
      if (report.status !== "failed" || report.resumable !== undefined) continue;
      const id = report.externalThreadId;
      this.transaction(() => {
        const latest = id && this.latestExecution(id);
        const matches = latest && latest.status === "failed" && latest.outboxId === report.outboxId;
        // Recovered CLI output has no receipt. Refusals before execution must not block a session.
        if (report.receipt ? report.receipt.actualAdapter !== "cli" : !matches) return;
        row.report = redactFailure({ ...report, resumable: false });
        this.db.prepare("UPDATE reports SET payload = ? WHERE seq = ?").run(JSON.stringify(row.report), seq);
        if (id && matches) {
          this.db.prepare("UPDATE sessions SET state = 'blocked' WHERE id = ? AND state = 'idle'").run(id);
        }
      });
    }
    return rows;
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
