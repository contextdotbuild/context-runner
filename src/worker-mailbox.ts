import type { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import type { Answer } from "./controls.js";
import { RunnerError } from "./protocol.js";
import type { Delivery, FactorySession } from "./session.js";

type Mail = { expectedTurnId?: string } & (
  | { kind: "steer"; text: string }
  | { kind: "answer"; interactionId: string; response: Answer }
  | { kind: "cancel" }
);

/** The per-user journal is the mailbox. Never transfer a pipe, PID, or a bearer token. */
export class WorkerMailbox {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS mailbox (
      id TEXT PRIMARY KEY, lane TEXT NOT NULL, payload TEXT, state TEXT NOT NULL, expires INTEGER NOT NULL, reply TEXT
    )`);
  }
  async send(lane: string, id: string, mail: Mail): Promise<Delivery | undefined> {
    const expires = Date.now() + 10000;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO mailbox SELECT ?, laneId, ?, 'pending', ?, NULL
      FROM lanes WHERE laneId=? AND status='running'`,
      )
      .run(id, JSON.stringify(mail), expires, lane);
    while (Date.now() < expires) {
      const row = this.db.prepare("SELECT state,reply FROM mailbox WHERE id=? AND lane=?").get(id, lane);
      if (!row || row.state === "failed") break;
      if (row.state === "done") return row.reply ? JSON.parse(String(row.reply)) : undefined;
      await wait(30);
    }
    this.db.prepare("UPDATE mailbox SET state='failed', payload=NULL WHERE id=? AND state='pending'").run(id);
    throw new RunnerError("The active worker did not confirm this control.");
  }

  async receive(lane: string, provider: FactorySession, turnId: string | undefined, check: () => void) {
    const row = this.db
      .prepare(
        `UPDATE mailbox SET state='taken' WHERE id=(
      SELECT id FROM mailbox WHERE lane=? AND state='pending' AND expires>? ORDER BY rowid LIMIT 1
    ) RETURNING id,payload`,
      )
      .get(lane, Date.now());
    if (!row) return;
    let reply: Delivery | undefined;
    let state = "failed";
    try {
      const mail = JSON.parse(String(row.payload)) as Mail;
      if (mail.expectedTurnId && turnId !== mail.expectedTurnId) return;
      check();
      if (mail.kind === "steer") reply = await provider.steer(mail.text, mail.expectedTurnId);
      if (mail.kind === "answer") provider.answer(mail.interactionId, mail.response);
      if (mail.kind === "cancel") await provider.cancel();
      state = "done";
    } finally {
      this.db
        .prepare("UPDATE mailbox SET payload=NULL,state=?,reply=? WHERE id=?")
        .run(state, reply ? JSON.stringify(reply) : null, row.id);
    }
  }
}
