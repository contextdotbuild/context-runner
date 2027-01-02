import { checkMasked, diagnostics, installFailure, messageFor, witnesses } from "./failure-cases.mjs";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { Journal, lock } from "../dist/journal.js";
import { liveRead } from "../dist/live-read.js";
import { McpClient } from "../dist/mcp.js";
import { authorize } from "../dist/oauth.js";
import { project, workingDirectory, writableGitDirectories } from "../dist/projects.js";
import { parseSync } from "../dist/protocol.js";
import { PollWake, Runner } from "../dist/runner.js";
import { privateDirectory } from "../dist/secrets.js";
import { saveConfig, statePaths } from "../dist/state.js";
import { binaries, command, exec, mock, readTape, temporary, until } from "./helpers.mjs";

const signal = () => AbortSignal.timeout(4000);

async function fixture(t, withBinary = true, withGit = false) {
  const root = await temporary(t);
  const paths = statePaths(join(root, "state"));
  const work = join(root, "project");
  await mkdir(work);
  if (withGit) {
    await exec("git", ["-C", work, "init", "-b", "main"]);
    await commit(work, "Initial main");
  }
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

async function commit(cwd, message) {
  await exec("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "commit", "--allow-empty", "-qm", message]);
  return (await exec("git", ["-C", cwd, "rev-parse", "HEAD"])).stdout.trim();
}

test("wire starts accept only bounded model, effort and safe branch values", () => {
  const start = command("target");
  const parse = options => parseSync({
    contractVersion: 1, connectionId: "fixture", disabledTargetIds: [], commands: [{ ...start, options }],
  }, 1).commands[0];

  assert.equal("options" in parse(undefined), false);
  for (const reasoningLevel of ["low", "medium", "high", "xhigh"]) {
    const options = { model: "provider/model@stable:1_2.9", reasoningLevel, baseBranch: "release/next-1.2" };
    assert.deepEqual(parse(options).options, options);
  }
  assert.equal(parse({ model: "m".repeat(120) }).options.model.length, 120);
  assert.equal(parse({ model: "-example" }).options.model, "-example");
  for (const options of [null, [], "model", 0]) assert.match(parse(options).optionRefusal, /invalid coding start options/);
  for (const model of ["", "x".repeat(121), " model", "model\n", "model;echo", null, 5]) {
    assert.match(parse({ model }).optionRefusal, /invalid coding model/);
  }
  for (const reasoningLevel of ["max", "High", "", null]) {
    assert.match(parse({ reasoningLevel }).optionRefusal, /unsupported coding reasoning level/);
  }
  for (const baseBranch of ["", "-main", "HEAD", "v1..v2", "/main", "main/", ".hidden", "foo/.hidden",
    "foo//bar", "foo.lock/bar", "main.", "foo bar", "foo\n", "foo;pwd", 'foo${bar}', "foo|bar",
    "foo&bar", "foo^", "foo~1", "foo@{1}", "foo\\bar", "x".repeat(257), null]) {
    assert.match(parse({ baseBranch }).optionRefusal, /invalid coding base branch/);
  }
});

test("worktrees use exact local and remote-tracking branches and refuse missing or non-Git bases", async t => {
  const { target, paths } = await fixture(t, true, true);
  const git = args => exec("git", ["-C", target.path, ...args]);
  const base = (await git(["rev-parse", "HEAD"])).stdout.trim();
  await git(["branch", "release/next"]);
  await git(["branch", "release+hotfix"]);
  await git(["update-ref", "refs/remotes/origin/remote-only", base]);
  await git(["tag", "tag-only"]);
  await git(["tag", "refs/heads/disguised"]);
  const main = await commit(target.path, "Main moves forward");
  const checkout = branch => workingDirectory(target, paths.worktrees, randomUUID(), signal(), branch);
  for (const [branch, expected] of [[undefined, main], ["release/next", base], ["release+hotfix", base], ["remote-only", base],
    ["refs/heads/release/next", base], ["refs/remotes/origin/remote-only", base], ["origin/remote-only", base]]) {
    const cwd = await checkout(branch);
    assert.notEqual(cwd, target.path);
    assert.equal((await exec("git", ["-C", cwd, "rev-parse", "HEAD"])).stdout.trim(), expected);
  }
  await assert.rejects(checkout("tag-only"), /does not exist/);
  await assert.rejects(checkout("disguised"), /does not exist/);
  await assert.rejects(checkout("missing"), /does not exist/);
  await assert.rejects(workingDirectory({ ...target, git: false }, paths.worktrees, randomUUID(), signal(), "main"),
    /Git checkout is required/);
  assert.equal((await git(["branch", "--show-current"])).stdout.trim(), "main");
});

test("sync advertises capabilities and runs the claimed options through the adapter and worktree", async t => {
  const { runner, journal, target, paths, state, shim } = await fixture(t, true, true);
  const setup = await exec("git", ["-C", target.path, "rev-parse", "HEAD"]);
  await exec("git", ["-C", target.path, "branch", "review/base"]);
  await commit(target.path, "New head");
  const task = command(target.id, { options: { model: "example/model", reasoningLevel: "xhigh", baseBranch: "review/base" } });
  const missing = command(target.id, { options: { baseBranch: "missing" } });
  const invalid = command(target.id, { options: { reasoningLevel: "unsupported" } });
  state.commands.push(invalid, task, missing);
  await runner.tick(signal());
  await until(() => journal.reports().some(item => item.report.outboxId === task.outboxId && item.report.status === "idle") &&
    journal.reports().some(item => item.report.outboxId === missing.outboxId && item.report.status === "failed"));
  await runner.tick(signal());
  for (const sync of state.syncs) {
    assert.deepEqual(sync.runOptions, { supportsModel: true, supportsReasoningLevel: true, supportsBaseBranch: true });
  }
  const tape = await readTape(shim.tape);
  assert.equal(tape.length, 1);
  const [invocation] = tape;
  assert.ok(invocation.cwd.startsWith(paths.worktrees + "/"));
  assert.equal((await exec("git", ["-C", invocation.cwd, "rev-parse", "HEAD"])).stdout, setup.stdout);
  assert.deepEqual(invocation.args.slice(invocation.args.indexOf("-m"), invocation.args.indexOf("-m") + 4),
    ["-m", "example/model", "-c", 'model_reasoning_effort="xhigh"']);
  const failure = state.reports.find(report => report.outboxId === missing.outboxId);
  assert.match(failure.summary, /Git base branch "missing" does not exist/);
  assert.equal(failure.externalThreadId, undefined);
  const invalidFailure = state.reports.find(report => report.outboxId === invalid.outboxId);
  assert.equal(invalidFailure.status, "failed");
  assert.match(invalidFailure.summary, /unsupported coding reasoning level/);
  assert.throws(() => journal.begin({ ...task, options: { ...task.options, model: "different" } }), /different data/);
});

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
  assert.equal(warning.status, "cancelled");
  assert.equal(warning.resumable, false);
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
  assert.equal(receipt.resumable, false);
  assert.equal(receipt.externalThreadId, invocation.id);
  assert.equal(journal.session(invocation.id).state, "blocked");
  assert.deepEqual(state.syncs.at(-1).openThreads, []);
  assert.ok(!state.reports.some(item => item.outboxId === task.outboxId && item.status === "idle"));
});

for (const [mode, kind] of [
  ["stderr", "codex"], ["stdout", "codex"], ["structured", "codex"], ["structured", "claude_code"],
]) {
  test(kind + " " + mode + " masks split credentials in SQLite and HTTP reports", async t => {
    const { journal, target, runner, state, paths, config } = await fixture(t);
    await saveConfig(paths, { ...config, kind });
    state.commands.push(command(target.id, { text: "split " + mode }));
    await runner.tick(signal());
    const { report } = await until(() => journal.reports().find(item => item.report.status === "failed"));
    assert.equal(state.attempts.length, 0);
    const structured = mode === "structured";
    const expected = ["Not logged in · Please run /login", "[redacted]", "[redacted]", "[redacted]",
      "Error: sandbox required but unavailable: socat not installed"].join(structured ? "\n" : " ");
    if (structured) {
      assert.ok(report.summary.startsWith(expected + "\n"));
      assert.ok(report.summary.endsWith("\n[redacted]"));
      assert.equal(report.fullReport, expected + "\n" + "details ".repeat(1000) + "\n[redacted]");
    } else {
      assert.equal(report.summary, expected);
      assert.equal(report.fullReport, undefined);
    }
    assert.doesNotMatch(JSON.stringify(journal.reports()), /fixture(?:Flag|Session|Cookie|Auth)/);
    await runner.tick(signal());
    const { receipt, ...wire } = report;
    assert.deepEqual(state.reports.find(item => item.status === "failed"), wire);
    assert.deepEqual(journal.reports(), []);
  });
}

test("a failed report bypassing the decoder is masked at the journal boundary", async t => {
  const { journal, target, runner, state, paths } = await fixture(t);
  const claim = journal.begin(command(target.id));
  const raw = { status: "failed", summary: "Failed: --pass\x1b[31mword\x1b[0m \\\n fixtureFlag",
    fullReport: "Cookie:\nsession=fixtureSession\n--token \\\r\n  fixtureToken\nPlease run /login" };
  journal.finish(claim, undefined, raw);
  const [{ report, seq }] = journal.reports();
  assert.equal(report.summary, "Failed: [redacted]");
  assert.equal(report.fullReport, "[redacted]\n[redacted]\nPlease run /login");

  // Simulate a pending report written before the upgrade.
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(paths.journal);
  try {
    const legacy = { ...report, ...raw, summary: raw.summary.replaceAll("\x1b", ""),
      fullReport: "[redacted]\n[redacted]\\\n  'fixtureToken extra'\nPlease run /login" };
    db.prepare("UPDATE reports SET payload = ? WHERE seq = ?").run(JSON.stringify(legacy), seq);
  } finally { db.close(); }
  state.blockedReports = true;
  await assert.rejects(runner.tick(signal()), /HTTP 503/);
  state.blockedReports = false;
  await runner.tick(signal());
  assert.deepEqual(state.attempts, [report, report]);
  assert.deepEqual(state.reports, [report]);
  assert.deepEqual(journal.reports(), []);
});

for (const stream of ["stderr", "stdout"]) {
  test("startup credentials on " + stream + " are masked in SQLite before delivery", async t => {
    const { journal, target, runner, state } = await fixture(t);
    const task = command(target.id, { text: "credentials " + stream });
    state.commands.push(task);
    await runner.tick(signal());
    const pending = await until(() => journal.reports().find(item => item.report.status === "failed"));
    assert.equal(state.attempts.length, 0);
    assert.equal(pending.report.summary, "Startup failed: " + "[redacted] ".repeat(5) +
      "https://[redacted]@example.com/repo http://[redacted]@example.com " + "[redacted] ".repeat(4) + "Check configuration.");
    assert.equal(pending.report.fullReport, undefined);
    await runner.tick(signal());
    assert.deepEqual(state.reports, [pending.report]);
    assert.deepEqual(journal.reports(), []);
  });
}

for (const [text, summary] of [
  ["login failure", "Not logged in · Please run /login"],
  ["sandbox failure", "Error: sandbox required but unavailable: sandbox is enabled but dependencies are missing: socat not installed · install missing tools (e.g. apt install bubblewrap socat)"],
]) {
  test("startup after session attach reports failed and blocks the session: " + text, async t => {
    const { journal, target, runner, state, paths, config } = await fixture(t);
    await saveConfig(paths, { ...config, kind: "claude_code" });
    const task = command(target.id, { text });
    state.commands.push(task);
    await runner.tick(signal());
    await until(() => journal.reports().length === 2);
    assert.equal(journal.reports()[1].report.summary, summary);
    await runner.tick(signal());
    const [started, receipt] = state.reports;
    assert.equal(started.status, "running");
    assert.equal(receipt.outboxId, task.outboxId);
    assert.equal(receipt.externalThreadId, started.externalThreadId);
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.resumable, false);
    assert.equal(receipt.summary, summary);
    assert.equal(journal.session(receipt.externalThreadId).state, "blocked");
  });
}

test("shutdown after native session attach reports cancelled with resumable false and blocks the session", async t => {
  const { journal, target, runner, state, shim } = await fixture(t);
  const task = command(target.id, { text: "hang" });
  state.commands.push(task);
  await runner.tick(signal());
  const [invocation] = await until(async () => {
    const tape = await readTape(shim.tape);
    return journal.reports().length && tape;
  });
  await runner.stop("shutdown");
  await runner.tick(signal());
  const receipt = state.reports.find(item => item.outboxId === task.outboxId && item.status !== "running");
  assert.equal(receipt.status, "cancelled");
  assert.equal(receipt.resumable, false);
  assert.equal(receipt.externalThreadId, invocation.id);
  assert.equal(journal.session(invocation.id).state, "blocked");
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

test("a worktree is allowed to write the main repository git directory, not the runner state", async t => {
  const root = await temporary(t);
  const work = join(root, "project");
  await mkdir(work);
  await exec("git", ["-C", work, "init", "-b", "main"]);
  await commit(work, "Initial main");
  const target = await project(work);
  const paths = statePaths(join(root, "state"));
  const cwd = await workingDirectory(target, paths.worktrees, randomUUID(), signal());
  const dirs = await writableGitDirectories(cwd, paths.root);
  const common = (await exec("git", ["-C", work, "rev-parse", "--path-format=absolute", "--git-common-dir"])).stdout.trim();
  assert.ok(dirs.includes(common));
  assert.ok(dirs.every(dir => dir !== paths.root && !dir.startsWith(paths.root + "/")));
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

test("the supervisor wakes when a worker reports progress after session attach", async t => {
  const { runner, journal, paths, target } = await fixture(t);
  const claim = journal.begin(command(target.id));
  const spool = join(paths.spool, claim.spoolId);
  const release = lock(spool + ".lock");
  try {
    journal.invoke(claim, target.path);
    journal.register(claim, spool, "quick_change", "local_workspace");
    await runner.recover();
    const session = randomUUID();
    const wake = async () => {
      const timeout = AbortSignal.timeout(3000);
      await runner.pulse.wait(12_000, timeout, true);
      timeout.throwIfAborted();
    };
    journal.attach(claim, session, target.path, "Fixture", false);
    await wake();
    assert.equal(journal.reports().length, 0);
    journal.progress(claim, session, { status: "running", turnId: "new" });
    await wake();
    assert.equal(journal.reports()[0].report.turnId, "new");
    journal.progress(claim, session, { status: "waiting_for_input", turnId: "new" });
    await wake();
    assert.equal(journal.reports()[1].report.status, "waiting_for_input");
  } finally {
    journal.finish(claim, undefined, undefined);
    release();
  }
});

for (const kind of ["codex", "claude_code"]) {
  for (const [label, sample, stream = "structured"] of [
    ...witnesses, ...["structured", "stdout", "stderr"].map(pipe => [pipe, diagnostics.join("\n"), pipe]),
  ]) {
    test(kind + " masks " + label + " before SQLite, HTTP delivery and retry", async t => {
      const { journal, target, runner, state, shim, paths, config } = await fixture(t);
      await saveConfig(paths, { ...config, kind });
      await installFailure(shim.folder, kind, stream, messageFor(sample, stream === "structured"));
      state.commands.push(command(target.id));
      await runner.tick(signal());
      const { report } = await until(() => journal.reports().find(item => item.report.status === "failed"), 15000);
      assert.equal(state.attempts.length, 0);
      assert.equal(report.resumable, false);
      checkMasked(report.summary);
      if (stream === "structured") checkMasked(report.fullReport);
      assert.doesNotMatch(JSON.stringify(journal.reports()), /FixtureMarker/i);
      if (report.externalThreadId) {
        const id = report.externalThreadId;
        assert.equal(journal.session(id).state, "blocked");
        assert.doesNotMatch(JSON.stringify([journal.timeline(id), journal.thread(id)]), /FixtureMarker/i);
        if (stream === "structured") {
          assert.equal(journal.thread(id).outputKind, "diagnostic");
          checkMasked(journal.thread(id).output);
        }
      }

      state.blockedReports = report.reportId;
      await assert.rejects(runner.tick(signal()), /HTTP 503/);
      assert.equal(state.attempts.at(-1).reportId, report.reportId);
      assert.doesNotMatch(JSON.stringify(state.attempts), /FixtureMarker/i);
      state.blockedReports = false;
      await runner.tick(signal());
      const { receipt, ...wire } = report;
      assert.deepEqual(state.attempts.filter(item => item.reportId === report.reportId), [wire, wire]);
      assert.deepEqual(state.reports.find(item => item.status === "failed"), wire);
      assert.deepEqual(journal.reports(), []);
    });
  }
}

test("recovered failures and legacy session reads mask credentials before returning text", async t => {
  const { journal, runner, target, paths } = await fixture(t);
  const claim = journal.begin(command(target.id));
  journal.invoke(claim, target.path);
  const id = randomUUID();
  const message = messageFor(diagnostics.join("\n"));
  await writeFile(join(paths.spool, claim.spoolId), [
    JSON.stringify({ type: "thread.started", thread_id: id }),
    JSON.stringify({ type: "turn.failed", error: { message } }),
  ].join("\n"));
  await runner.recover();
  const [{ report }] = journal.reports();
  assert.equal(report.status, "failed");
  assert.equal(report.resumable, false);
  assert.equal(journal.session(id).state, "blocked");
  checkMasked(report.summary);
  checkMasked(journal.timeline(id).at(-1).summary);

  const legacy = message.replaceAll("\x1b", "") + "\n[redacted]\\\n  FixtureMarker\n[redacted] FixtureMarker'[0m\n[redacted] FixtureMarker [redacted]'[0m" +
    "\n[redacted] first\u2028FixtureMarker'[0m\n[redacted] first\u2029FixtureMarker'[0m" +
    "\n[redacted] [1m'inner'[22m FixtureMarker\"[0m";
  journal.patch(id, { output: legacy });
  const db = new (process.getBuiltinModule("node:sqlite").DatabaseSync)(paths.journal);
  try {
    db.prepare("UPDATE timeline SET summary = ? WHERE session = ?").run(legacy, id);
  } finally { db.close(); }
  journal.progress(claim, id, { status: "idle", archived: true });
  const { result } = await liveRead({
    kind: "inspect", requestId: "read", externalThreadId: id, sections: ["timeline", "output", "outline"],
  }, journal, new Map([[target.id, target]]), paths.worktrees, signal());
  checkMasked(result.output.text);
  checkMasked(result.timeline.items.at(-2).summary);
  checkMasked(result.outline.at(-2).summary);
});

test("successful session output and timeline keep shell commands on their original lines", async t => {
  const { journal, target, paths } = await fixture(t);
  const claim = journal.begin(command(target.id));
  const id = randomUUID();
  const summary = "first \\\n  second\nthird-\nfourth\n" + "a".repeat(18) + "\\\n" + "b".repeat(18);
  journal.attach(claim, id, target.path, "Test", false);
  journal.patch(id, { output: summary, outputKind: "content" });
  journal.finish(claim, id, { status: "idle", summary }, "idle");
  const { result } = await liveRead({
    kind: "inspect", requestId: "read", externalThreadId: id, sections: ["timeline", "output", "outline"],
  }, journal, new Map([[target.id, target]]), paths.worktrees, signal());
  assert.equal(result.output.text, summary);
  assert.equal(result.timeline.items.at(-1).summary, summary);
  assert.equal(result.outline.at(-1).summary, summary);
});

test("pending failures from old workers block only the matching execution and retry safely", async t => {
  const { journal, target, runner, state, paths } = await fixture(t);
  const start = id => {
    const claim = journal.begin(command(target.id));
    journal.invoke(claim, target.path);
    assert.ok(journal.register(claim, join(paths.spool, claim.spoolId), "quick_change", "local_workspace"));
    journal.attach(claim, id, target.path, "Test", false);
    return claim;
  };
  const failed = randomUUID();
  const completed = randomUUID();
  for (const id of [failed, completed]) {
    // Recovery from a spool has no execution receipt. A detached worker includes one.
    const receipt = id === failed ? undefined : { actualAdapter: "cli" };
    journal.finish(start(id), id, { status: "failed", receipt }, "idle");
  }
  const summary = "first \\\n  second";
  journal.patch(completed, { output: summary });
  journal.finish(start(completed), completed, { status: "idle", summary }, "idle");
  const db = new (process.getBuiltinModule("node:sqlite").DatabaseSync)(paths.journal);
  try {
    for (const { report, seq } of journal.reports()) {
      if (report.status !== "failed") continue;
      db.prepare("UPDATE reports SET payload = ? WHERE seq = ?")
        .run(JSON.stringify({ ...report, summary: messageFor("[redacted]\\\n  FixtureMarker") }), seq);
    }
  } finally { db.close(); }
  state.blockedReports = true;
  await assert.rejects(runner.tick(signal()), /HTTP 503/);
  assert.equal(journal.session(failed).state, "blocked");
  assert.equal(journal.session(completed).state, "idle");
  assert.doesNotMatch(JSON.stringify(journal.reports()), /FixtureMarker/);
  state.blockedReports = false;
  await runner.tick(signal());
  const failures = state.attempts.filter(item => item.status === "failed");
  assert.equal(failures.length, 3);
  for (const report of failures) {
    assert.equal(report.resumable, false);
    checkMasked(report.summary);
  }
  const { result } = await liveRead({
    kind: "inspect", requestId: "read", externalThreadId: completed, sections: ["output"],
  }, journal, new Map([[target.id, target]]), paths.worktrees, signal());
  assert.equal(result.output.text, summary);
});
