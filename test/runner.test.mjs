import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { Journal, lock } from "../dist/journal.js";
import { McpClient } from "../dist/mcp.js";
import { authorize } from "../dist/oauth.js";
import { project } from "../dist/projects.js";
import { PollWake, Runner } from "../dist/runner.js";
import { privateDirectory } from "../dist/secrets.js";
import { saveConfig, statePaths } from "../dist/state.js";
import { binaries, command, mock, readTape, temporary, until } from "./helpers.mjs";

const signal = () => AbortSignal.timeout(4000);

async function fixture(t, withBinary = true) {
  const root = await temporary(t);
  const paths = statePaths(join(root, "state"));
  const work = join(root, "project");
  await mkdir(work);
  await privateDirectory(paths.spool, true);
  const target = await project(work);
  const shim = withBinary ? await binaries(root) : { path: root };
  const config = { id: "428516cfcb2f178407af", name: "Fixture Runner", kind: "codex",
    path: shim.path, fullAccess: false, projects: [target] };
  await saveConfig(paths, config);
  const { url, state } = await mock(t);
  const connection = await authorize(fetch, url, config.name, uri => { void fetch(uri).catch(() => {}); }, signal());
  const client = new McpClient(fetch, connection, async () => assert.fail());
  const journal = new Journal(paths.journal);
  const runner = new Runner(paths, journal, client);
  t.after(async () => { await runner.stop("shutdown"); journal.close(); });
  return { runner, client, journal, target, paths, state, shim, config };
}

test("SQLite keeps exact claim correlation and stable reports across a restart", async t => {
  const root = await temporary(t);
  const path = join(root, "journal.sqlite");
  const start = command("target");
  const resume = command("target", { kind: "message", externalThreadId: randomUUID() });
  const first = new Journal(path);
  first.bind("connection-a");
  const claim = first.begin(start);
  first.invoke(claim, root);
  const started = resume.externalThreadId;
  first.attach(claim, started, root, "Test Task", true);
  first.finish(claim, started, { status: "idle", summary: "First reply" }, "idle");
  const receipts = first.reports();
  first.close();

  const second = new Journal(path);
  try {
    assert.throws(() => second.bind("connection-b"), /changed this runner's connection/);
    assert.equal(second.begin(start), undefined);
    assert.throws(() => second.begin({ ...start, text: "different" }), /different data/);
    assert.throws(() => second.begin({ ...start, outboxId: "different" }), /different data/);
    assert.deepEqual(second.reports(), receipts);
    assert.equal(second.session(started).cwd, root);
    const continued = second.begin(resume);
    second.invoke(continued, root, started);
    second.attach(continued, started, root, "Test Task", true);
    second.finish(continued, started, { status: "idle", summary: "Reply to the follow-up" }, "idle");
    const [progress, result] = second.reports().slice(2).map(item => item.report);
    assert.equal(progress.outboxId, resume.outboxId);
    assert.equal(result.outboxId, resume.outboxId);
    assert.equal(result.taskId, resume.taskId);
    assert.notEqual(result.reportId, progress.reportId);
    assert.equal(result.externalThreadId, started);
  } finally { second.close(); }
});

test("SQLite admits one runner per state directory and releases the lock on close", async t => {
  const path = join(await temporary(t), "service.lock");
  const unlock = lock(path);
  assert.equal(typeof unlock, "function");
  assert.equal(lock(path), undefined);
  unlock();
  const recovered = lock(path);
  assert.equal(typeof recovered, "function");
  recovered();
});

test("recovery replays a completed local result and fails closed on partial execution", async t => {
  const { paths, journal, runner, target } = await fixture(t);
  const complete = command(target.id);
  const completedClaim = journal.begin(complete);
  journal.invoke(completedClaim, target.path);
  const native = randomUUID();
  await writeFile(join(paths.spool, completedClaim.spoolId), [
    JSON.stringify({ type: "thread.started", thread_id: native }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Persisted reply" } }),
    JSON.stringify({ type: "turn.completed" }), "",
  ].join("\n"));
  const ambiguous = command(target.id, { text: "Ambiguous" });
  const ambiguousClaim = journal.begin(ambiguous);
  journal.invoke(ambiguousClaim, target.path);
  const unverified = randomUUID();
  await writeFile(join(paths.spool, ambiguousClaim.spoolId), JSON.stringify({ type: "thread.started", thread_id: unverified }) + "\n");

  await runner.recover();
  const reports = journal.reports().map(item => item.report);
  assert.equal(reports.find(item => item.outboxId === complete.outboxId).summary, "Persisted reply");
  assert.equal(journal.session(native).state, "idle");
  const warning = reports.find(item => item.outboxId === ambiguous.outboxId);
  assert.equal(warning.status, "waiting_for_input");
  assert.equal(warning.externalThreadId, unverified);
  assert.equal(journal.session(unverified).state, "blocked");
  assert.equal(journal.begin(ambiguous), undefined);
});

test("title-free preflight prevents both disabled titles and queued reports from reaching Context", async t => {
  const { journal, target, runner, state } = await fixture(t);
  const task = command(target.id);
  const claim = journal.begin(task);
  journal.invoke(claim, target.path);
  const id = randomUUID();
  journal.attach(claim, id, target.path, "Private title", true);
  journal.finish(claim, id, { status: "idle", summary: "Private reply" }, "idle");
  state.disabled.push(target.id);

  await runner.tick(signal());
  assert.equal(state.syncs[0].claimLimit, 0);
  assert.equal("openThreads" in state.syncs[0], false);
  assert.deepEqual(state.syncs[1].openThreads, []);
  assert.deepEqual(state.attempts, []);
  assert.deepEqual(journal.reports(), []);
  assert.ok(!JSON.stringify(state.syncs).includes("Private title"));
});

test("a terminal report does not block later reports from the same native session", async t => {
  const { journal, target, runner, state } = await fixture(t);
  const start = command(target.id);
  const claim = journal.begin(start);
  journal.invoke(claim, target.path);
  const id = randomUUID();
  journal.attach(claim, id, target.path, "Test coding task", false);
  journal.finish(claim, id, { status: "idle", summary: "Report no longer accepted" }, "idle");
  state.terminal.set(start.outboxId, "runner_report_unavailable");
  const followup = command(target.id, { kind: "message", externalThreadId: id });
  const continuation = journal.begin(followup);
  journal.invoke(continuation, target.path, id);
  journal.finish(continuation, id, { status: "idle", summary: "Reply still delivered" }, "idle");
  await runner.tick(signal());
  await runner.tick(signal());
  assert.equal(state.attempts.filter(item => item.outboxId === start.outboxId).length, 1);
  assert.ok(state.reports.some(item => item.outboxId === followup.outboxId && item.summary === "Reply still delivered"));
  assert.deepEqual(journal.reports(), []);
  assert.equal(state.syncs[1].openThreads[0].status, "idle");
  assert.equal(state.syncs[1].openThreads[0].targetId, target.id);
});

test("missing native CLI produces a pre-thread failed report with the claimed outbox ID", async t => {
  const originalPath = process.env.PATH;
  t.after(() => { process.env.PATH = originalPath; });
  const { journal, target, runner, state } = await fixture(t, false);
  const task = command(target.id);
  state.commands.push(task);
  await runner.tick(signal());
  await until(() => journal.reports().at(0));
  await runner.tick(signal());
  assert.equal(state.reports.length, 1);
  const [receipt] = state.reports;
  assert.equal(receipt.outboxId, task.outboxId);
  assert.equal(receipt.status, "failed");
  assert.match(receipt.summary, /Install Codex/);
  assert.equal("externalThreadId" in receipt, false);
});

test("a lost HTTP acknowledgement retries the same durable report without re-running the command", async t => {
  const { journal, target, runner, state, shim } = await fixture(t);
  const task = command(target.id);
  state.commands.push(task);
  await runner.tick(signal());
  await until(() => journal.reports().length === 2);
  state.blockedReports = true;
  await assert.rejects(runner.tick(signal()), /HTTP 503/);
  const [attempt] = state.attempts;
  state.commands.push(task);
  state.blockedReports = false;
  await runner.tick(signal());
  assert.equal(state.attempts[1].reportId, attempt.reportId);
  assert.equal((await readTape(shim.tape)).length, 1);
  assert.deepEqual(journal.reports(), []);
});

test("approved cancel stops the exact running native session and correlates the cancellation report", async t => {
  const { journal, target, runner, state, shim } = await fixture(t);
  const task = command(target.id, { text: "hang" });
  state.commands.push(task);
  await runner.tick(signal());
  const [invocation] = await until(async () => {
    const tape = await readTape(shim.tape);
    return journal.reports().length && tape;
  });
  const stop = command(target.id, { kind: "cancel", externalThreadId: invocation.id, text: "", taskId: task.taskId });
  state.commands.push(stop);
  await runner.tick(signal());
  await runner.tick(signal());
  const receipt = state.reports.find(item => item.outboxId === stop.outboxId);
  assert.equal(receipt.status, "cancelled");
  assert.equal(receipt.externalThreadId, invocation.id);
  assert.equal(journal.session(invocation.id).state, "blocked");
  assert.ok(!state.reports.some(item => item.outboxId === task.outboxId && item.status === "idle"));
});

test("poll wakes immediately on a signal and still respects an explicit server wait", { concurrency: false }, async () => {
  const pulse = new PollWake();
  const clock = new AbortController();
  pulse.request();
  await Promise.race([
    pulse.wait(10_000, clock.signal, true),
    new Promise((_, reject) => { setTimeout(() => reject(new Error("missed wake")), 300).unref(); }),
  ]);
  pulse.request();
  const begin = performance.now();
  await pulse.wait(80, clock.signal, false);
  assert.ok(performance.now() - begin >= 50);
});

test("poll rechecks after a simulated suspend and resume before its planned interval", async () => {
  const pulse = new PollWake();
  const controller = new AbortController();
  const now = Date.now;
  try {
    const pending = pulse.wait(12_000, controller.signal, true);
    Date.now = () => now() + 60_000;
    await Promise.race([
      pending,
      new Promise((_, reject) => setTimeout(() => reject(new Error("resume was missed")), 4000).unref()),
    ]);
  } finally {
    Date.now = now;
    controller.abort();
  }
});
