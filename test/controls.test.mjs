import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { chmod, copyFile, mkdir, stat, writeFile } from "node:fs/promises";
import { Journal, Runner } from "../dist/factory.js";
import { parseSync } from "../dist/protocol.js";
import { saveConfig, statePaths } from "../dist/state.js";
import { privateDirectory } from "../dist/secrets.js";
import { project } from "../dist/projects.js";
import { binaries, command, exec, readTape, temporary, until } from "./helpers.mjs";

const grant = { softwareTargetId: "app", softwareGrantRevision: 7, softwareGrantUserId: "user" };
async function setup(t) {
  const root = await temporary(t);
  const paths = statePaths(join(root, "state"));
  await privateDirectory(paths.spool, true);
  const work = join(root, "work");
  await mkdir(work);
  const target = await project(work);
  const { folder, path } = await binaries(root);
  await copyFile(new URL("./fixtures/session.mjs", import.meta.url), join(folder, "codex"));
  await chmod(join(folder, "codex"), 0o700);
  const config = {
    id: "0123456789abcdef0123",
    kind: "codex",
    name: "Fixture",
    path,
    projects: [target],
    fullAccess: false,
    harnesses: [
      { id: "codex", kind: "codex", adapter: "codex_app_server" },
      { id: "claude_code", kind: "claude_code", adapter: "cli" },
      { id: "gemini_acp", kind: "gemini_acp", adapter: "acp" },
      { id: "acp", kind: "acp", adapter: "acp", command: "third" },
      {
        id: "gateway_http",
        kind: "gateway_http",
        adapter: "gateway_http",
        family: "google",
        url: "https://example.invalid",
        budgetMicros: 1,
      },
    ],
  };
  await saveConfig(paths, config);
  const commands = [],
    reads = [],
    reports = [],
    responses = [],
    syncs = [],
    grants = [];
  const transport = {
    async sync(input) {
      syncs.push(input);
      return parseSync(
        {
          contractVersion: 1,
          connectionId: "test",
          disabledTargetIds: [],
          commands: commands.splice(0, input.claimLimit),
          readRequests: reads.splice(0),
          softwareGrants: grants,
        },
        input.claimLimit,
      );
    },
    async report(r) {
      reports.push(r);
    },
    async sendReadResult(r) {
      responses.push(r);
    },
  };
  let db = new Journal(paths.journal);
  let runner = new Runner(paths, db, transport, "0.3.5");
  t.after(async () => {
    await runner.stop("shutdown");
    db.close();
  });
  const tick = async (...items) => {
    commands.push(...items);
    await runner.tick(AbortSignal.timeout(20000));
  };
  const restart = async () => {
    await runner.stop("upgrade_drain");
    db.close();
    db = new Journal(paths.journal);
    runner = new Runner(paths, db, transport, "0.3.5");
    await runner.recover();
  };
  const make = (fields) => command(target.id, { ...grant, taskId: "task", ...fields });
  const finish = async () => {
    await until(() => !runner.running, 25000);
    await tick();
  };
  return {
    make,
    tick,
    finish,
    restart,
    get db() {
      return db;
    },
    work,
    paths,
    syncs,
    reads,
    reports,
    responses,
    grants,
  };
}

test("a replacement supervisor reads, steers and answers the same live pipe with exact turn binding", async (t) => {
  const f = await setup(t);
  const start = f.make({ text: "ask", sensitive: true });
  await f.tick(start);
  const waiting = await until(() => f.db.reports().find((r) => r.report.pendingInteraction)?.report, 20000);
  const { externalThreadId: id, turnId, pendingInteraction } = waiting;
  const lane = f.db.unfinished()[0];
  const pid = f.db.lane(lane.spoolId).pid;
  assert.equal((await stat(f.paths.journal)).mode & 0o777, 0o600);
  assert.deepEqual(f.syncs[0].abilities.slice(-6), [
    "live_read",
    "steer",
    "interactions",
    "lifecycle",
    "queue_control",
    "settings_update",
  ]);
  assert.equal(f.syncs[0].runOptions.profiles.length, 5);
  await f.restart();
  assert.equal(f.db.lane(lane.spoolId).pid, pid);
  const next = (fields) => f.make({ externalThreadId: id, expectedTurnId: turnId, ...fields });
  f.reads.push(
    { requestId: "inspect", kind: "inspect", externalThreadId: id, sections: ["timeline", "output", "diff", "interactions"] },
    { requestId: "denied", kind: "inspect", externalThreadId: id, targetId: "unrelated" },
  );
  await f.tick(next({ kind: "cancel", expectedTurnId: "stale" }));
  assert.equal(f.responses[0].result.output.text, "Working");
  assert.ok(f.responses[0].result.timeline.items.length);
  assert.equal(f.responses[0].result.interactions[0].interactionId, pendingInteraction.interactionId);
  assert.equal(f.responses[1].ok, false);
  assert.equal(f.db.session(id).state, "running");
  await f.tick(next({ kind: "message", text: "correction", delivery: "steer" }));
  assert.equal(f.db.reports().at(-1).report.delivery, "injected");
  const answer = next({
    kind: "answer_interaction",
    interactionId: pendingInteraction.interactionId,
    interactionResponse: { kind: "user_question", answers: [{ questionId: "one", text: "choice" }] },
  });
  await f.tick(answer);
  await f.finish();
  assert.equal(f.reports.find((r) => r.status === "idle").summary, "choice");
  assert.equal(f.db.get("checkpoint", id).corrections[0], "correction");
  await f.tick(answer, start);
  await f.finish();
  const tape = await readTape(join(f.work, "session.jsonl"));
  assert.equal(tape.filter((r) => r.method === "turn/start").length, 1);
  assert.equal(tape.filter((r) => r.method === "turn/steer").length, 1);
  assert.equal(tape[0].authority.softwareGrantRevision, 7);
  assert.deepEqual(tape[0].authority.excludedFamilies, ["anthropic"]);
});

test("durable queue edit, delete, send now, settings, compaction, clear and grant revocation", async (t) => {
  const f = await setup(t);
  await f.tick(f.make({ kind: "update_settings", settings: { model: "selected" } }));
  const facts = {
    lockedDecisions: ["keep"],
    documentRevisions: [{ id: "spec", revision: "v2" }],
    reviewed: [{ repository: "repo", commit: "abc" }],
    outstanding: ["verify"],
    openApprovals: ["publish"],
  };
  const start = f.make({ text: "original", sensitive: true, checkpoint: facts });
  await f.tick(start);
  await f.finish();
  const id = f.reports.find((r) => r.status === "idle").externalThreadId;
  const next = (fields) => f.make({ externalThreadId: id, ...fields });
  const control = (action, controlParams) => next({ kind: "control", action, controlParams });
  const queued = (text) => next({ kind: "message", text, delivery: "queue", sendAt: Date.now() + 600000 });
  const edit = queued("before"),
    drop = queued("drop");
  await f.tick(edit, drop);
  await f.restart();
  await f.tick(
    control("queue_edit", { queuedMessageId: edit.outboxId, newText: "edited" }),
    control("queue_delete", { queuedMessageId: drop.outboxId }),
    control("compact"),
  );
  assert.equal(f.db.queued(id).length, 1);
  const cp = f.db.get("checkpoint", id);
  for (const [key, value] of Object.entries(facts)) assert.deepEqual(cp[key], value);
  assert.equal(cp.originalRequest, "original");
  assert.equal(cp.constraints.sensitive, true);
  assert.deepEqual(cp.completedOperations, [start.idempotencyKey]);
  await f.tick(control("queue_send_now", { queuedMessageId: edit.outboxId }));
  await f.tick();
  await f.finish();
  const tape = await readTape(join(f.work, "session.jsonl"));
  assert.equal(tape.find((r) => r.method === "thread/start").p.model, "selected");
  const prompts = tape.filter((r) => r.method === "turn/start").map((r) => r.p.input[0].text);
  assert.equal(prompts.length, 2);
  assert.equal(tape.filter((r) => r.method === "thread/start").length, 2);
  assert.match(prompts[1], /keep.*abc.*publish/s);
  assert.match(prompts[1], /edited$/);
  assert.doesNotMatch(prompts[1], /drop/);
  assert.equal(f.db.queued(id).length, 0);
  await f.tick(control("clear_context"));
  assert.equal(f.db.get("checkpoint", id), undefined);
  await f.tick(next({ kind: "message", text: "fresh" }));
  await f.finish();
  assert.equal((await readTape(join(f.work, "session.jsonl"))).filter((r) => r.method === "thread/start").length, 3);
  await f.tick(control("update", { providerId: "claude_code" }));
  assert.match(f.db.reports().at(-1).report.summary, /excluded/);
  f.grants.push({ ...grant, revoked: true });
  await f.tick(control("retry"));
  assert.match(f.db.reports().at(-1).report.summary, /revoked/);
  await f.tick(next({ kind: "message", softwareGrantRevision: 6 }));
  assert.match(f.db.reports().at(-1).report.summary, /stale/);
});
test("active stop and explicit resume use native interruption and checkpoint without replaying a start", async (t) => {
  const f = await setup(t);
  await f.tick(f.make({ text: "hold" }));
  const { externalThreadId, turnId } = await until(() => f.db.reports()[0]?.report, 20000);
  await f.tick(f.make({ kind: "cancel", externalThreadId, expectedTurnId: turnId }));
  assert.equal(f.db.session(externalThreadId).state, "idle");
  await f.tick(f.make({ kind: "control", action: "retry", externalThreadId }));
  await f.finish();
  const tape = await readTape(join(f.work, "session.jsonl"));
  assert.equal(tape.filter((r) => r.method === "turn/interrupt").length, 1);
  assert.equal(tape.filter((r) => r.method === "thread/start").length, 1);
  assert.equal(tape.filter((r) => r.method === "thread/resume").length, 1);
});
test("diff reads are scoped to the recorded Git worktree and literal tracked files", async (t) => {
  const f = await setup(t);
  await exec("git", ["init", "-q", f.work]);
  await writeFile(join(f.work, "file"), "one\n");
  await exec("git", ["-C", f.work, "add", "file"]);
  await exec("git", ["-C", f.work, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "initial"]);
  const target = await project(f.work);
  const { liveRead } = await import("../dist/live-read.js");
  const { workingDirectory } = await import("../dist/projects.js");
  const signal = AbortSignal.timeout(10000);
  const cwd = await workingDirectory(target, f.paths.worktrees, "fixture", signal);
  const claim = f.db.begin(command(target.id));
  f.db.invoke(claim, cwd);
  f.db.attach(claim, "thread", cwd, "Title", false);
  await writeFile(join(cwd, "file"), "changed\n");
  const read = (diffPath) =>
    liveRead(
      { kind: "inspect", requestId: "inspect", externalThreadId: "thread", sections: ["diff"], diffPath },
      f.db,
      new Map([[target.id, target]]),
      f.paths.worktrees,
      signal,
    );
  assert.match((await read("file")).result.diff.patch.content, /changed/);
  assert.equal((await read("../file")).ok, false);
});

test("live read stays within the encoded Context byte budget and retains the latest output", async (t) => {
  const f = await setup(t);
  await f.tick(f.make({ text: "first" }));
  await f.finish();
  const id = f.reports.find((r) => r.status === "idle").externalThreadId;
  f.db.patch(id, { output: '🐈"'.repeat(6000) + "latest" });
  for (const maxBytes of [undefined, 1024]) {
    f.reads.push({ requestId: "budget", kind: "inspect", externalThreadId: id, sections: ["output"], maxBytes });
    await f.tick();
    const { result } = f.responses.at(-1);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= (maxBytes ?? 32768));
    assert.equal(result.output.truncated, true);
    assert.match(result.output.text, /latest$/);
    assert.ok(result.output.text.isWellFormed());
  }
});

test("a revoked grant stops the detached worker before it can accept another correction", async (t) => {
  const f = await setup(t);
  await f.tick(f.make({ text: "hold" }));
  const { externalThreadId, turnId } = await until(() => f.db.reports()[0]?.report, 20000);
  await f.restart();
  f.grants.push({ ...grant, revoked: true });
  await f.tick(f.make({ kind: "message", delivery: "steer", externalThreadId, expectedTurnId: turnId, text: "later" }));
  await f.finish();
  assert.equal(f.db.session(externalThreadId).state, "blocked");
  assert.ok(f.reports.some((r) => r.status === "failed" && r.summary.includes("revoked")));
  assert.equal((await readTape(join(f.work, "session.jsonl"))).some((r) => r.method === "turn/steer"), false);
});
