import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Journal } from "../dist/journal.js";
import { authorize } from "../dist/oauth.js";
import { depths, executionProfile, verifyBuild } from "../dist/profile.js";
import { parseSync } from "../dist/protocol.js";
import { packageVersion } from "../dist/release.js";
import { Runner } from "../dist/runner.js";
import { privateDirectory } from "../dist/secrets.js";
import { saveConfig, statePaths } from "../dist/state.js";
import { probeToolkit, toolkit } from "../dist/toolkit.js";
import { binaries, command, exec, mock, readTape, temporary, until } from "./helpers.mjs";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const version = await packageVersion();

test("only provisioning or an explicit local opt-in grants full access", () => {
  assert.deepEqual(executionProfile(), { executionMode: "local_workspace", fullAccess: false, buildDepth: "quick_change" });
  assert.equal(executionProfile({ provisioned: "unknown" }).fullAccess, false);
  assert.equal(executionProfile({ fullAccess: true }).executionMode, "local_yolo");
  for (const provisioned of ["sandbox", "cloud_computer"]) {
    assert.deepEqual(executionProfile({ provisioned, depth: "verified_build" }),
      { executionMode: "sandbox_yolo", fullAccess: true, buildDepth: "verified_build" });
  }
  const parse = options => parseSync({ contractVersion: 1, connectionId: "test", disabledTargetIds: [],
    commands: [command("target", { options })] }, 1).commands[0];
  assert.match(parse({ buildDepth: "other" }).optionRefusal, /depth/);
  const options = parse({ executionMode: "local_yolo", buildDepth: "verified_build" }).options;
  assert.equal(options.executionMode, undefined);
  assert.equal(options.buildDepth, "verified_build");
});

test("depth limits and verification use actual family receipts, never aliases", () => {
  assert.deepEqual(depths.quick_change.checks, ["build", "typecheck", "render"]);
  assert.equal(depths.quick_change.renderChecks, 1);
  const quick = { build: true, typecheck: true, renders: 1, rounds: [], repairWaves: 0 };
  assert.equal(verifyBuild("quick_change", quick), true);
  assert.equal(verifyBuild("quick_change", { ...quick, renders: 0 }), false);
  assert.equal(verifyBuild("quick_change", { ...quick, typecheck: false }), false);
  const verification = (depth, reviews, repairWaves) => verifyBuild(depth, {
    build: true, typecheck: true, renders: 1, expectations: true, tests: true, rounds: [reviews], repairWaves,
  });
  assert.deepEqual(depths.verified_build.checks, ["build", "typecheck", "render", "EXPECTATIONS.md", "tests", "cross_family_review"]);
  assert.equal(depths.verified_build.verificationRounds, 1);
  const a = { alias: "default", actualModel: "a1", actualFamily: "one", passed: true };
  const b = { alias: "other", actualModel: "b2", actualFamily: "two", passed: true };
  assert.equal(verification("verified_build", [a, b], 1), true);
  assert.equal(verifyBuild("verified_build", { build: true, tests: true, rounds: [[a, b]], repairWaves: 0 }), false);
  assert.equal(verifyBuild("verified_build", {
    build: true, tests: true, expectations: true, rounds: [[a, b], [a, b]], repairWaves: 0,
  }), false);
  for (const bad of [{ ...b, actualFamily: " ONE " }, { ...b, actualModel: "a1" }, { ...b, passed: false },
    { ...b, actualFamily: "" }, { alias: "other", passed: true }]) {
    assert.equal(verification("verified_build", [a, bad], 0), false);
  }
  assert.equal(verification("verified_build", [a, b], 2), false);
  assert.equal(verification("verified_build", [a, b, a, b], 0), false);
  assert.equal(verification("verified_build", [a], 0), false);
});

test("the curated probe passes no login environment and emits only known names and numeric versions", async t => {
  const root = await temporary(t);
  assert.deepEqual(Object.keys(toolkit), ["gh", "asc", "wrangler", "vercel", "flyctl", "stripe", "supabase", "gcloud", "aws", "playwright"]);
  process.env.FIXTURE_PRIVATE = "do-not-emit";
  t.after(() => { delete process.env.FIXTURE_PRIVATE; });
  const fixture = (name, script) => writeFile(join(root, name),
    '#!/bin/sh\n[ -z "$FIXTURE_PRIVATE" ] || exit 1\n' + script, { mode: 0o700 });
  await fixture("gh", 'echo "gh version 2.3.4 (fixture)"; echo "private-data" >&2');
  await fixture("gcloud", 'echo "Google Cloud SDK 438.1.0"; echo "private-data"');
  await fixture("stripe", 'test "$1" = version && echo "stripe version 1.2.3-private-data"');
  await fixture("aws", 'echo "aws-cli/2.7.1 Python/3.1" >&2');
  await fixture("playwright", 'echo "Version 1.2.3"; echo "$FIXTURE_PRIVATE"');
  await fixture("asc", 'echo "secret=1.2.3"; echo "private-data" >&2');
  await fixture("supabase", 'echo "1.2.3"; exit 1');
  await fixture("unlisted", 'echo "0.0.1"');
  assert.deepEqual(await probeToolkit(root), [
    { name: "gh", version: "2.3.4" }, { name: "asc", version: null },
    { name: "stripe", version: "1.2.3" }, { name: "gcloud", version: "438.1.0" },
    { name: "aws", version: "2.7.1" }, { name: "playwright", version: "1.2.3" },
  ]);
});

async function fixture(t) {
  const root = await realpath(await temporary(t));
  const shim = await binaries(root);
  const paths = statePaths(join(root, "state"));
  await privateDirectory(paths.spool, true);
  const work = join(root, "project");
  await mkdir(work);
  const target = { name: "Test", id: "test", path: work, git: false };
  await writeFile(join(shim.folder, "gh"), "#!/bin/sh\necho 'gh version 2.7.6'\n", { mode: 0o700 });
  const config = { id: "1234567890abcdef0123", kind: "codex", name: "Test", path: shim.path,
    projects: [target], ...executionProfile({ provisioned: "sandbox" }) };
  await saveConfig(paths, config);
  const task = command(target.id, { text: "await release", options: { buildDepth: "verified_build" } });
  return { shim, paths, work, task, config };
}

test("upgrade drain leaves one detached worker, heartbeat, log and completion across a journal reopen", async t => {
  const { shim, paths, work, task } = await fixture(t);
  const queued = [task];
  const reports = [];
  const transport = {
    async sync({ claimLimit }) {
      return { connectionId: "test", disabledTargetIds: [], commands: queued.splice(0, claimLimit) };
    },
    async report(report) { reports.push(report); },
  };
  let journal = new Journal(paths.journal);
  let runner = new Runner(paths, journal, transport);
  t.after(async () => { await runner.stop("shutdown"); journal.close(); });
  const signal = AbortSignal.timeout(30000);
  await runner.tick(signal);
  await until(() => journal.reports().length);
  const [{ spoolId }] = journal.unfinished();
  const lane = journal.lane(spoolId);
  assert.equal(lane.taskId, task.taskId);
  assert.equal(lane.buildDepth, "verified_build");
  assert.equal(lane.executionMode, "sandbox_yolo");
  assert.equal(lane.laneId, spoolId);
  assert.equal(lane.workDir, work);
  assert.ok(lane.startedAt > 0);
  assert.ok(lane.pid > 1 && lane.pid !== process.pid);
  assert.match(await readFile(lane.logPath, "utf8"), /thread.started/);
  const [first] = await readTape(shim.tape);
  assert.equal(first.mode, "sandbox_yolo");
  assert.ok(first.args.includes("--dangerously-bypass-approvals-and-sandbox"));
  assert.equal(first.depth, "verified_build");
  assert.ok(first.tools.some(item => item.name === "gh" && item.version === "2.7.6"));
  queued.push(task);
  await runner.stop("upgrade_drain");
  await runner.tick(signal);
  assert.equal(queued.length, 1);
  journal.close();
  journal = new Journal(paths.journal);
  await until(() => journal.lane(spoolId).lastHeartbeatAt > lane.lastHeartbeatAt);
  runner = new Runner(paths, journal, transport);
  await runner.recover();
  assert.equal(runner.running, 1);
  assert.equal(journal.lane(spoolId).pid, lane.pid);
  await runner.tick(signal);
  assert.equal(queued.length, 0);
  await writeFile(join(work, "release"), "");
  await until(() => !runner.running);
  await runner.tick(signal);
  assert.equal(journal.lane(spoolId).status, "completed");
  assert.deepEqual(reports.map(item => item.status), ["running", "idle"]);
  assert.equal(reports[1].externalThreadId, first.id);
  assert.equal((await readTape(shim.tape)).length, 1);

  const followUp = command(task.targetId, { kind: "message", taskId: task.taskId, externalThreadId: first.id, text: "continue" });
  queued.push(followUp);
  await runner.tick(signal);
  await runner.stop("upgrade_drain");
  journal.close();
  await until(async () => (await readTape(shim.tape)).length === 2);
  journal = new Journal(paths.journal);
  await until(() => journal.unfinished().length === 0);
  const terminal = journal.reports().at(-1).report;
  runner = new Runner(paths, journal, transport);
  await runner.recover();
  await runner.tick(signal);
  assert.equal(reports.at(-1).reportId, terminal.reportId);
  assert.equal(reports.at(-1).outboxId, followUp.outboxId);
  assert.equal(reports.at(-1).status, "idle");
  assert.equal((await readTape(shim.tape))[1].depth, "verified_build");
});

test("the live candidate accepts only its challenged canary before enable, then hands off across process exit", async t => {
  const { paths, work, task, shim, config } = await fixture(t);
  const { url, state } = await mock(t);
  const connection = await authorize(fetch, url, config.name, uri => { void fetch(uri); }, AbortSignal.timeout(8000));
  await paths.secrets.write(JSON.stringify(connection));
  const env = { ...process.env, CONTEXT_RUNNER_HOME: paths.root, XDG_RUNTIME_DIR: join(paths.root, "absent"),
    DBUS_SESSION_BUS_ADDRESS: "unix:path=" + join(paths.root, "absent") };
  const invoke = (...args) => exec(process.execPath, [cli, ...args], { env, timeout: 30000 });
  const start = async mode => {
    const child = spawn(process.execPath, [cli, "run", "--foreground", mode], { env, stdio: ["ignore", "pipe", "inherit"] });
    const done = once(child, "exit");
    const stop = async signal => {
      if (child.exitCode !== null || child.signalCode) return;
      const info = await exec("ps", ["-o", "pid,ppid,args", "-p", String(child.pid)]);
      assert.ok(info.stdout.includes(cli));
      child.kill(signal);
      assert.deepEqual(await done, [0, null]);
    };
    t.after(() => stop("SIGTERM"));
    const [ready] = await Promise.race([once(child.stdout, "data"), done.then(() => assert.fail("early exit"))]);
    assert.equal(JSON.parse(String(ready).split("\n")[0]).pid, child.pid);
    return { pid: String(child.pid), stop };
  };
  state.commands.push(task);
  const candidate = await start("--probation");
  await assert.rejects(invoke("enable", version, candidate.pid));
  await assert.rejects(invoke("canary", version, "2", "wrong-instance"));
  const receipt = JSON.parse((await invoke("canary", version, candidate.pid, "unique-challenge")).stdout);
  assert.deepEqual(receipt, { version, challenge: "unique-challenge", pid: Number(candidate.pid), ok: true,
    claim: true, followUp: true, cancel: true, unauthorizedRefused: true });
  assert.equal(state.syncs.length, 0);
  await invoke("enable", version, candidate.pid);
  await until(() => state.reports.some(item => item.status === "running"));
  const db = new Journal(paths.journal);
  t.after(() => db.close());
  const [{ spoolId }] = db.unfinished();
  const lane = db.lane(spoolId);
  assert.equal(lane.scopeUnit, null);
  await candidate.stop("SIGUSR2");
  await until(() => db.lane(spoolId).lastHeartbeatAt > lane.lastHeartbeatAt);
  const replacement = await start("--live");
  await until(() => state.syncs.at(-1).openThreads?.some(row => row.externalThreadId === lane.sessionId));
  assert.equal(db.lane(spoolId).pid, lane.pid);
  await writeFile(join(work, "release"), "");
  await until(() => state.reports.some(item => item.status === "idle"));
  assert.equal((await readTape(shim.tape)).length, 1);
  await replacement.stop("SIGTERM");
});

test("standalone canary emits a single successful JSON receipt", async () => {
  const { stdout } = await exec(process.execPath, [cli, "canary"]);
  const receipt = JSON.parse(stdout);
  assert.equal(receipt.version, version);
  for (const key of ["claim", "followUp", "cancel", "unauthorizedRefused", "ok"]) assert.equal(receipt[key], true);
});

for (const check of ["claim", "followUp", "cancel", "unauthorizedRefused"]) {
  test("canary exits nonzero on a broken " + check, async t => {
    // Corrupt the real transport in this candidate process only.
    const root = await temporary(t);
    const preload = join(root, "broken.mjs");
    await writeFile(preload, `
      import { McpClient } from "${new URL("../dist/mcp.js", import.meta.url)}";
      const send = McpClient.prototype.report;
      McpClient.prototype.report = function (report, signal) {
        const corrupt = {
          claim: report.summary?.startsWith("claimed "),
          followUp: report.summary?.startsWith("continued "),
          cancel: report.status === "cancelled",
          unauthorizedRefused: report.status === "failed"
        };
        if (corrupt["${check}"]) report = { ...report, status: "idle", summary: "wrong", resumable: true };
        return send.call(this, report, signal);
      };
    `);
    await assert.rejects(exec(process.execPath, ["--import", preload, cli, "canary"], { timeout: 35000 }), error => {
      const receipt = JSON.parse(error.stdout);
      assert.equal(error.code, 1);
      assert.equal(receipt.failedCheck, check);
      assert.equal(receipt[check], false);
      assert.equal(receipt.ok, false);
      assert.ok(receipt.detail);
      return true;
    });
  });
}
