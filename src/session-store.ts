import type { DatabaseSync } from "node:sqlite";
import { authorityOf, type Authority, type Grant } from "./authority.js";
import type { Checkpoint } from "./checkpoint.js";
import type { Interaction, Settings } from "./controls.js";
import { RunnerError, type Command, type Report, type StartOptions } from "./protocol.js";
import type { ExecutionReceipt } from "./session.js";
import type { Budget } from "./session-gateway.js";
import { WorkerMailbox } from "./worker-mailbox.js";

export type ThreadState = {
  nativeId?: string | null;
  harness?: string;
  family?: string;
  instructionDigest?: string;
  taskId?: string;
  turnId?: string;
  authority?: Authority;
  reload?: boolean;
  archived?: boolean;
  pinned?: boolean;
  compact?: boolean;
  options?: StartOptions;
  interaction?: Interaction;
  output?: string;
  outputKind?: "content" | "diagnostic";
  receipt?: ExecutionReceipt;
  readOnly?: boolean;
};
export type Queued = { id: string; session: string; command: Command; due: number; createdAt: number };
type Entry = {
  online: number;
  task: Authority;
  claim: Authority;
  thread: ThreadState;
  checkpoint: Checkpoint;
  settings: Settings;
  execution: ExecutionReceipt;
};

/** Additional tables keep the legacy claims and lane formats readable across a rolling update. */
export class SessionStore {
  readonly mailbox: WorkerMailbox;
  constructor(protected db: DatabaseSync) {
    this.mailbox = new WorkerMailbox(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS facts (kind TEXT, id TEXT, value TEXT NOT NULL, PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS grants (target TEXT,user TEXT,revision INTEGER,revoked INTEGER, PRIMARY KEY(target,user));
      CREATE TABLE IF NOT EXISTS queue (id TEXT PRIMARY KEY, session TEXT, command TEXT, due INTEGER, createdAt INTEGER);
      CREATE TABLE IF NOT EXISTS timeline (seq INTEGER PRIMARY KEY, session TEXT, status TEXT, summary TEXT, at INTEGER);
      CREATE INDEX IF NOT EXISTS timeline_session ON timeline(session,seq);
      CREATE TABLE IF NOT EXISTS budgets (id TEXT PRIMARY KEY, spent INTEGER);
      CREATE TABLE IF NOT EXISTS generations (scope TEXT PRIMARY KEY, generation INTEGER, digest TEXT);
    `);
  }
  get<K extends keyof Entry>(kind: K, id: string): Entry[K] | undefined {
    const row = this.db.prepare("SELECT value FROM facts WHERE kind=? AND id=?").get(kind, id);
    return row && JSON.parse(String(row.value));
  }
  set<K extends keyof Entry>(kind: K, id: string, value: Entry[K]) {
    const data = JSON.stringify(value);
    if (kind === "checkpoint" && Buffer.byteLength(data) > 131072) throw new RunnerError("Checkpoint exceeds storage limit.");
    this.db.prepare("INSERT OR REPLACE INTO facts VALUES(?,?,?)").run(kind, id, data);
  }
  thread(id: string) {
    return this.get("thread", id) ?? {};
  }
  patch(id: string, patch: ThreadState) {
    // Update only supplied fields so live output cannot overwrite a concurrent settings change.
    this.db
      .prepare(
        `INSERT INTO facts VALUES ('thread',?,json_patch('{}',?))
      ON CONFLICT(kind,id) DO UPDATE SET value=json_patch(value,?)`,
      )
      .run(id, JSON.stringify(patch), JSON.stringify(patch));
  }
  clearContext(id: string) {
    this.db.prepare("DELETE FROM facts WHERE kind='checkpoint' AND id=?").run(id);
    this.db.prepare("DELETE FROM timeline WHERE session=?").run(id);
    this.patch(id, { nativeId: "", output: "", compact: false, reload: false, turnId: "" });
  }
  clearInteraction(id: string) {
    this.db.prepare("UPDATE facts SET value=json_remove(value, '$.interaction') WHERE kind='thread' AND id=?").run(id);
  }
  rememberGrant(a: Authority & { revoked?: boolean }) {
    const { softwareTargetId: target, softwareGrantUserId: user, softwareGrantRevision: revision } = authorityOf(a);
    if (!target) return;
    this.db
      .prepare(
        `INSERT INTO grants VALUES(?,?,?,?) ON CONFLICT(target,user)
      DO UPDATE SET revision=excluded.revision,revoked=excluded.revoked
      WHERE excluded.revision>revision OR (excluded.revision=revision AND excluded.revoked=1)`,
      )
      .run(target, user!, revision!, Number(!!a.revoked));
  }
  currentGrant(a: Authority): Grant | undefined {
    if (!a.softwareTargetId || !a.softwareGrantUserId) return;
    const row = this.db.prepare("SELECT * FROM grants WHERE target=? AND user=?").get(a.softwareTargetId, a.softwareGrantUserId);
    if (row)
      return {
        softwareTargetId: a.softwareTargetId,
        softwareGrantUserId: a.softwareGrantUserId,
        softwareGrantRevision: Number(row.revision),
        revoked: Boolean(row.revoked),
      };
  }
  acceptGeneration(scope: string, generation: number, digest: string) {
    if (
      !this.db
        .prepare(
          `INSERT INTO generations VALUES(?,?,?) ON CONFLICT(scope)
      DO UPDATE SET generation=excluded.generation,digest=excluded.digest
      WHERE excluded.generation>generation OR (excluded.generation=generation AND excluded.digest=digest)`,
        )
        .run(scope, generation, digest).changes
    )
      throw new RunnerError("Stale or conflicting instruction generation.");
  }
  budget(id: string): Budget {
    this.db.prepare("INSERT OR IGNORE INTO budgets VALUES (?,0)").run(id);
    return {
      reserve: (limit) => {
        const row = this.db.prepare("SELECT spent FROM budgets WHERE id=?").get(id)!;
        const spent = Number(row.spent);
        if (spent >= limit) return 0;
        return this.db.prepare("UPDATE budgets SET spent=? WHERE id=? AND spent=?").run(limit, id, spent).changes
          ? limit - spent
          : 0;
      },
      settle: (reserved, spent) => {
        this.db.prepare("UPDATE budgets SET spent=spent-? WHERE id=?").run(reserved - spent, id);
      },
    };
  }
  queued(session?: string): Queued[] {
    const rows = this.db
      .prepare("SELECT * FROM queue WHERE (? IS NULL OR session=?) ORDER BY due, rowid")
      .all(session ?? null, session ?? null);
    return rows.map((r) => ({ ...r, command: JSON.parse(String(r.command)) }) as Queued);
  }
  editQueue(id: string, session: string, command?: Command, due = 0) {
    if (!command) this.db.prepare("DELETE FROM queue WHERE id=? AND session=?").run(id, session);
    else
      this.db
        .prepare(
          `INSERT INTO queue VALUES(?,?,?,?,?) ON CONFLICT(id)
      DO UPDATE SET command=excluded.command, due=excluded.due WHERE session=excluded.session`,
        )
        .run(id, session, JSON.stringify(command), due, Date.now());
  }
  latestEvent(session: string) {
    return Number(this.db.prepare("SELECT max(seq) AS latest FROM timeline WHERE session=?").get(session)?.latest ?? 0);
  }
  timeline(session: string) {
    return this.db
      .prepare("SELECT seq,status,summary,at FROM timeline WHERE session=? ORDER BY seq DESC LIMIT 100")
      .all(session)
      .reverse();
  }
  protected event(session: string, outcome: Partial<Report>) {
    this.db
      .prepare("INSERT INTO timeline(session,status,summary,at) VALUES(?,?,?,?)")
      .run(session, outcome.status!, outcome.summary?.slice(0, 2000) ?? null, Date.now());
  }
}
