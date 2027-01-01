import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Journal } from "../dist/journal.js";
import { project } from "../dist/projects.js";
import { binaries, command, exec, mock, readTape, temporary, until } from "./helpers.mjs";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const controlEnv = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.()}` };
const systemctl = (...args) => exec("systemctl", ["--user", ...args], { env: controlEnv });

async function exited(path) {
  return lstat(path).then(() => false, error => {
    if (error.code !== "ENOENT") throw error;
    return true;
  });
}

for (const engine of ["claude", "codex"]) {
  test(`real systemd user service survives the setup shell and recovers for ${engine}`, { timeout: 70_000 }, async t => {
    assert.equal(process.platform, "linux");
    await systemctl("show", "--property=Version");
    const root = await temporary(t);
    const runnerHome = await realpath(root).then(path => join(path, "runner state %$"));
    const workspace = join(root, "git project");
    const extra = join(root, "second workspace");
    await mkdir(workspace);
    await mkdir(extra);
    await exec("git", ["init", "-q", workspace]);
    await exec("git", ["-C", workspace, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "commit", "-q", "--allow-empty", "-m", "fixture"]);
    const target = await project(workspace);
    const secondTarget = await project(extra);
    const { state, url } = await mock(t);
    const shim = await binaries(root);
    const env = { ...controlEnv, CONTEXT_RUNNER_HOME: runnerHome, PATH: shim.path };
    const invoke = (...args) => exec(process.execPath, [cli, ...args], { env, timeout: 20_000 });
    let name;
    let systemdPID;
    let restartedPID;
    const pid = async () => Number((await systemctl("show", "-p", "MainPID", "--value", name)).stdout);
    const summary = id => state.reports.find(report => report.outboxId === id && report.summary);
    try {
      // Use a disposable pseudo-terminal and package tree to exercise what survives npx.
      const setupPackage = join(root, "temporary package");
      await mkdir(setupPackage);
      await cp(new URL("../dist", import.meta.url), join(setupPackage, "dist"), { recursive: true });
      await writeFile(join(setupPackage, "package.json"), '{"type":"module","version":"0.1.0"}');
      const commandLine = [process.execPath, join(setupPackage, "dist/cli.js"), "connect", engine,
        "--name", "Disposable proof", "--project", workspace, "--url", url].map(shellQuote).join(" ");
      const setup = spawn("script", ["--quiet", "--return", "--command", commandLine, "/dev/null"], {
        cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      setup.stdout.on("data", data => { output += data; });
      setup.stderr.on("data", data => { output += data; });
      const code = await new Promise(resolve => setup.once("close", resolve));
      assert.equal(code, 0, output.replace(/http:\/\/127\.0\.0\.1:[^\s]+/g, "[mock authorization URL]"));
      assert.match(output, /background service checked in with Context/);
      assert.equal(state.pkce, true);
      await rm(setupPackage, { recursive: true });
      const config = JSON.parse(await readFile(join(runnerHome, "config.json"), "utf8"));
      name = `context-runner-${config.id}.service`;
      systemdPID = await pid();
      assert.ok(systemdPID > 0 && systemdPID !== setup.pid);
      const status = await invoke("status");
      assert.match(status.stdout, /Background service running/);
      const whileIdle = state.syncs.length;
      await until(() => state.syncs.length >= whileIdle + 2, 20_000);
      assert.equal((await readTape(shim.tape)).length, 0);
      assert.equal(state.syncs[0].claimLimit, 0);
      assert.equal("openThreads" in state.syncs[0], false);
      assert.ok(state.syncs.every(item => item.runnerKind === (engine === "claude" ? "claude_code" : "codex")));

      const start = command(target.id, { text: "start after shell exit" });
      state.commands.push(start);
      await systemctl("kill", "--kill-whom=main", "--signal=HUP", name);
      const first = await until(() => summary(start.outboxId), 20_000);
      assert.equal(first.status, "idle");
      assert.ok(first.externalThreadId);
      const followup = command(target.id, { kind: "message", externalThreadId: first.externalThreadId, text: "first follow-up" });
      state.commands.push(followup);
      // Adding a project wakes the installed process and updates the same connection.
      await invoke("add", extra);
      const second = await until(() => summary(followup.outboxId));
      assert.equal(second.externalThreadId, first.externalThreadId);
      assert.notEqual(second.reportId, first.reportId);
      const [original, continued] = await readTape(shim.tape);
      assert.equal(original.id, continued.id);
      assert.equal(continued.resume, true);
      assert.equal(continued.cwd, original.cwd);
      assert.ok(original.cwd.startsWith(runnerHome + "-worktrees/"));
      await until(() => state.syncs.some(item => item.workspaces.length === 2 &&
        item.workspaces.some(workspace => workspace.id === secondTarget.id)));

      const interrupted = command(secondTarget.id, { text: "hang", title: "Interrupted task" });
      state.commands.push(interrupted);
      await systemctl("kill", "--kill-whom=main", "--signal=HUP", name);
      const hung = await until(() => state.reports.find(report =>
        report.outboxId === interrupted.outboxId && report.status === "running"));
      await until(async () => (await readTape(shim.tape)).some(item => item.input === "hang" && item.id === hung.externalThreadId));
      assert.equal(await pid(), systemdPID);
      const journal = new Journal(join(runnerHome, "journal.sqlite"));
      const [{ spoolId }] = journal.unfinished();
      const worker = journal.lane(spoolId);
      assert.match(worker.scopeUnit, /^context-lane-.*\.scope$/);
      assert.ok((await readFile("/proc/" + worker.pid + "/cgroup", "utf8")).includes(worker.scopeUnit));
      const processInfo = await exec("ps", ["-o", "pid,ppid,args", "-p", String(systemdPID)]);
      assert.ok(processInfo.stdout.includes(runnerHome) && processInfo.stdout.includes(config.id));
      await systemctl("kill", "--kill-whom=main", "--signal=KILL", name);
      restartedPID = await until(async () => {
        const next = await pid();
        return next > 0 && next !== systemdPID && next;
      }, 15_000);
      // A redelivered lease must never submit the interrupted native turn again.
      state.commands.push(interrupted);
      await until(() => state.syncs.at(-1).openThreads?.some(thread => thread.externalThreadId === hung.externalThreadId &&
        thread.status === "running") && journal.lane(spoolId).lastHeartbeatAt > worker.lastHeartbeatAt);
      assert.equal(journal.lane(spoolId).pid, worker.pid);
      assert.equal(journal.lane(spoolId).status, "running");
      assert.equal(summary(interrupted.outboxId), undefined);
      const stop = command(secondTarget.id, { kind: "cancel", externalThreadId: hung.externalThreadId,
        text: "", taskId: interrupted.taskId });
      state.commands.push(stop);
      await systemctl("kill", "--kill-whom=main", "--signal=HUP", name);
      const recovered = await until(() => summary(stop.outboxId));
      assert.equal(journal.lane(spoolId).status, "cancelled");
      journal.close();
      assert.equal(recovered.status, "cancelled");
      assert.equal(recovered.resumable, false);
      assert.equal(recovered.externalThreadId, hung.externalThreadId);
      assert.match(recovered.summary, /cancelled/);

      const afterCrash = command(target.id, { kind: "message", externalThreadId: first.externalThreadId, text: "follow-up after restart" });
      state.commands.push(afterCrash);
      await invoke("remove-project", extra);
      const fourth = await until(() => summary(afterCrash.outboxId));
      assert.equal(fourth.externalThreadId, first.externalThreadId);
      assert.equal(fourth.taskId, afterCrash.taskId);
      await until(() => state.syncs.at(-1).workspaces.every(workspace => workspace.id !== secondTarget.id));
      assert.equal(state.commands.length, 0);
      const tape = await readTape(shim.tape);
      assert.equal(tape.length, 4);
      assert.equal(tape.filter(item => item.input === "hang").length, 1);
      assert.equal(tape.at(-1).id, first.externalThreadId);

      await invoke("disconnect");
      assert.equal(state.revoked, true);
      const unit = join(homedir(), ".config/systemd/user", name);
      assert.equal(await exited(unit), true);
      assert.equal(await exited(join(homedir(), ".config/systemd/user/default.target.wants", name)), true);
      assert.equal(await exited(runnerHome), true, (await readdir(runnerHome).catch(() => [])).join(", "));
      assert.equal(await exited(runnerHome + "-worktrees"), true,
        (await readdir(runnerHome + "-worktrees").catch(() => [])).join(", "));
      assert.equal(await pid(), 0);
      await assert.rejects(systemctl("is-enabled", name));
      await assert.rejects(systemctl("is-active", name));
      assert.match((await invoke("status")).stdout, /No runner connected/);
      assert.match((await exec("git", ["-C", workspace, "worktree", "list", "--porcelain"])).stdout,
        new RegExp("^worktree [^\\n]+\\nHEAD [^\\n]+\\nbranch [^\\n]+\\n\\n$"));
      t.diagnostic(JSON.stringify({
        engine, service: name, setupTerminal: setup.pid, systemdPID, restartedPID,
        initialCommand: first.outboxId, followUp: second.outboxId, afterRestart: fourth.outboxId,
        nativeSession: first.externalThreadId, interruptedCommand: interrupted.outboxId, interruptedExecutions: 1,
        checkInAfterTerminalExit: true, survivesPackageRemoval: true, idleModelInvocations: 0, revoked: true,
        unitRemoved: true, enablementRemoved: true, localStateRemoved: true,
        detachedWorktreesRemoved: true,
      }));
    } finally {
      await invoke("disconnect").catch(() => undefined);
    }
  });
}
