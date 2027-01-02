// Updates a real 0.1.0 and 0.1.1 install, built from their release tags, under a stand-in for systemctl.
// The proof on real launchd and systemd is test/update-proof.mjs, which CI runs on Linux on our own runner.
import assert from "node:assert/strict";
import { copyRuntime } from "../dist/runtime.js";
import { createHash } from "node:crypto";
import { chmod, copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { healthy, readLauncher } from "../dist/release.js";
import { statePaths } from "../dist/state.js";
import { binaries, command, exec, mock, until } from "./helpers.mjs";

const repository = fileURLToPath(new URL("..", import.meta.url));
const cli = join(repository, "dist", "cli.js");
const { version } = JSON.parse(await readFile(join(repository, "package.json"), "utf8"));
const builds = await mkdtemp(join(tmpdir(), "context-runner-releases-"));
after(() => rm(builds, { recursive: true, force: true }));

const built = new Map();
/** Builds the code of an older release tag with this checkout's TypeScript. */
function release(tag) {
  if (!built.has(tag)) built.set(tag, build(tag));
  return built.get(tag);
}

async function build(tag) {
  const folder = join(builds, tag);
  await mkdir(folder);
  await exec("sh", ["-c", `git -C "$1" archive --format=tar "$2" src tsconfig.json package.json | tar -x -C "$3"`,
    "sh", repository, tag, folder]);
  await symlink(join(repository, "node_modules"), join(folder, "node_modules"));
  await exec(process.execPath, [join(repository, "node_modules", "typescript", "bin", "tsc"), "-p", folder]);
  return join(folder, "dist", "cli.js");
}

/** A package copy that says it is a later version, to update a 0.3.0 service the way self-update does. */
async function later(next) {
  const folder = join(builds, "v" + next);
  await cp(join(repository, "dist"), join(folder, "dist"), { recursive: true });
  await cp(join(repository, "craft"), join(folder, "craft"), { recursive: true });
  await copyRuntime(folder);
  await writeFile(join(folder, "package.json"), JSON.stringify({ type: "module", version: next }));
  return join(folder, "dist", "cli.js");
}

const git = (cwd, ...args) => exec("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args]);
async function repo(path, remote) {
  await mkdir(path, { recursive: true });
  await git(path, "init", "-q", "-b", "main");
  await git(path, "commit", "-q", "--allow-empty", "-m", "fixture");
  if (remote) await git(path, "remote", "add", "origin", remote);
  return path;
}

async function machine(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "context-runner-")));
  const home = join(root, "home");
  const work = join(home, "Code", "work");
  const mobile = await repo(join(work, "sample-mobile"), "git@github.com:sample-lab/sample-mobile.git");
  const api = await repo(join(work, "sample-api"), "https://github.com/sample-lab/sample-api.git");
  await exec("git", ["clone", "-q", api, join(work, "sample-api-2")]);
  await git(join(work, "sample-api-2"), "remote", "set-url", "origin", "git@github.com:sample-lab/sample-api.git");
  await git(api, "worktree", "add", "-q", "--detach", join(work, "sample-api-fix"));
  const shim = await binaries(root);
  await copyFile(new URL("./fixtures/systemctl.mjs", import.meta.url), join(shim.folder, "systemctl"));
  await chmod(join(shim.folder, "systemctl"), 0o700);
  const { state, url } = await mock(t);
  const env = { ...process.env, HOME: home, PATH: shim.path, XDG_RUNTIME_DIR: join(root, "runtime") };
  delete env.CONTEXT_RUNNER_HOME;
  // One cleanup, in order: disconnect, stop any stand-in service still running, then remove the files.
  t.after(async () => {
    await exec(process.execPath, [cli, "disconnect"], { env, timeout: 60_000 }).catch(() => undefined);
    for (const file of await readdir(join(home, ".fake-systemd")).catch(() => [])) {
      if (!file.endsWith(".supervisor")) continue;
      const supervisor = Number(await readFile(join(home, ".fake-systemd", file), "utf8"));
      try { process.kill(supervisor, "SIGTERM"); } catch { /* Already stopped. */ }
    }
    await rm(root, { recursive: true, force: true });
  });
  const runner = join(home, ".context-runner");
  const invoke = (program, args, cwd = root) => exec(process.execPath, [program, ...args], { env, cwd, timeout: 60_000 });
  const health = async () => JSON.parse(await readFile(join(runner, "status.json"), "utf8").catch(() => "{}"));
  const config = async () => JSON.parse(await readFile(join(runner, "config.json"), "utf8"));
  const credentials = async () => createHash("sha256").update(await readFile(join(runner, "secrets", "credentials"))).digest("hex");
  const pid = async name => Number((await exec(join(shim.folder, "systemctl"), ["--user", "show", name], { env })).stdout);
  const wake = async name => exec(join(shim.folder, "systemctl"), ["--user", "kill", "--kill-whom=main", "--signal=HUP", name], { env });
  const shared = () => state.syncs.at(-1).workspaces;
  return { root, home, work, mobile, api, state, url, env, invoke, health, config, credentials, pid, wake, shared };
}

for (const tag of ["v0.1.0", "v0.1.1"]) {
  test(`update from a ${tag} install keeps the connection, waits for a running task and shares the repositories beside it`,
    { skip: process.platform !== "linux", timeout: 120_000 }, async t => {
      const legacy = await release(tag);
      const m = await machine(t);
      const setup = await m.invoke(legacy, ["connect", "claude", "--name", "Update proof", "--url", m.url], m.mobile);
      assert.match(setup.stdout, /background service checked in with Context/);
      const { id, projects: [mobile] } = await m.config();
      const name = `context-runner-${id}.service`;
      const grant = await m.credentials();
      const registrations = m.state.clients.size;
      const oldPid = await m.pid(name);
      assert.equal((await m.health()).version, undefined, "an old service does not report a version");

      // A task is running when the person pastes the update line.
      const task = command(mobile.id, { text: "sleep 4", title: "Read the rules" });
      m.state.commands.push(task);
      await m.wake(name);
      await until(() => m.state.reports.find(report => report.outboxId === task.outboxId && report.status === "running"));
      const updated = await m.invoke(cli, ["update"]);
      assert.match(updated.stdout, new RegExp(`A coding task is running\\. The runner moves to version ${version.replaceAll(".", "\\.")} when it finishes`));
      assert.match(updated.stdout, /GitHub repository sample-lab\/sample-api/);
      assert.match(updated.stdout, /remove-project <folder>/);
      assert.doesNotMatch(updated.stdout, /\u2014/);

      const finished = await until(() => m.state.reports.find(report => report.outboxId === task.outboxId && report.summary), 20_000);
      assert.equal(finished.status, "idle");
      assert.equal(finished.summary, "Claude replied: sleep 4");
      const health = await until(async () => { const value = await m.health(); return value.version === version && value.checkedAt && value; }, 30_000);
      assert.notEqual(await m.pid(name), oldPid);
      assert.equal(health.connectionId, "fixture-connection");
      assert.equal((await m.config()).id, id);
      assert.equal(await m.credentials(), grant, "the stored sign-in is unchanged");
      assert.equal(m.state.clients.size, registrations, "no new authorization");

      // One entry per repository, named by GitHub, after the new release checks in.
      await until(() => m.shared().length === 2 && m.shared().every(item => item.description));
      assert.deepEqual(m.shared().map(item => [item.name, item.description]).sort(), [
        ["sample-api", "GitHub repository sample-lab/sample-api"],
        ["sample-mobile", "GitHub repository sample-lab/sample-mobile"],
      ]);
      assert.deepEqual(Object.keys(m.shared()[0]).sort(), ["description", "id", "name"]);

      // A removed project stays removed, and another copy of it is not shared in its place.
      await m.invoke(cli, ["remove-project", m.api]);
      const again = await m.invoke(cli, ["update"]);
      assert.match(again.stdout, /checked in with Context/);
      await until(() => m.shared().length === 1);
      await m.wake(name);
      await until(() => m.state.syncs.length > 3 && m.shared().length === 1);
      assert.equal(m.shared()[0].name, "sample-mobile");
      assert.equal(m.state.clients.size, registrations);
    });
}

test("connect on a connected machine updates it in place, and the replacement inherits a running task",
  { skip: process.platform !== "linux", timeout: 120_000 }, async t => {
    const m = await machine(t);
    await m.invoke(await release("v0.1.1"), ["connect", "claude", "--url", m.url], m.mobile);
    const { id } = await m.config();
    const name = `context-runner-${id}.service`;
    const grant = await m.credentials();
    const registrations = m.state.clients.size;

    // Running connect again from a project keeps the sign-in, updates and shares that project.
    const outside = await repo(join(m.root, "elsewhere", "billing"), "git@github.com:sample-lab/billing.git");
    const reconnected = await m.invoke(cli, ["connect", "claude", "--url", m.url], outside);
    assert.match(reconnected.stdout, /checked in with Context/);
    assert.equal(m.state.clients.size, registrations);
    assert.equal(await m.credentials(), grant);
    assert.equal((await m.config()).id, id);
    await until(() => m.shared().some(item => item.name === "billing"));
    await assert.rejects(m.invoke(cli, ["connect", "codex", "--url", m.url], outside), /connected with Claude Code/);

    // The service now running can detach workers during the next release.
    const { projects: [mobile] } = await m.config();
    const task = command(mobile.id, { text: "sleep 3" });
    m.state.commands.push(task);
    await m.wake(name);
    await until(() => m.state.reports.find(report => report.outboxId === task.outboxId && report.status === "running"));
    const before = await m.pid(name);
    const next = await m.invoke(await later("9.9.9"), ["update"]);
    assert.match(next.stdout, /keep running while the service moves to version 9\.9\.9/);
    const finished = await until(() => m.state.reports.find(report => report.outboxId === task.outboxId && report.summary), 20_000);
    assert.equal(finished.summary, "Claude replied: sleep 3");
    await until(async () => (await m.health()).version === "9.9.9" && (await m.health()).checkedAt, 30_000);
    assert.notEqual(await m.pid(name), before);
    assert.equal(await m.credentials(), grant);

    // Never back to an older version.
    await assert.rejects(m.invoke(cli, ["update"]), /already has version 9\.9\.9, which is newer than/);
    const status = await m.invoke(cli, ["status"]);
    assert.match(status.stdout, /version 9\.9\.9\.\nAutomatic updates on\./);
    await m.invoke(cli, ["auto-update", "off"]);
    assert.equal((await m.config()).autoUpdate, false);
    assert.match((await m.invoke(cli, ["status"])).stdout, /Automatic updates off\./);
  });

test("an update that must repair the service file waits for the running task, then repairs it and restarts",
  { skip: process.platform !== "linux", timeout: 120_000 }, async t => {
    const m = await machine(t);
    await m.invoke(cli, ["connect", "claude", "--url", m.url], m.mobile);
    const { id, projects: [mobile] } = await m.config();
    const name = `context-runner-${id}.service`;
    const unit = join(m.home, ".config", "systemd", "user", name);
    // The service starts Node.js through a path that later disappears, like a Homebrew Cellar folder after an upgrade.
    const old = join(m.root, "Cellar", "node", "23.1.0", "bin");
    await mkdir(old, { recursive: true });
    await writeFile(join(old, "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
    await chmod(join(old, "node"), 0o700);
    const text = await readFile(unit, "utf8");
    await writeFile(unit, text.replace(JSON.stringify(process.execPath), JSON.stringify(join(old, "node"))));
    const before = await m.pid(name);
    await exec(join(m.root, "fixture bin", "systemctl"), ["--user", "restart", name], { env: m.env });
    await until(async () => { const value = await m.health(); return value.pid !== undefined && value.pid !== before && value.checkedAt; }, 30_000);

    const task = command(mobile.id, { text: "sleep 6" });
    m.state.commands.push(task);
    await m.wake(name);
    await until(() => m.state.reports.find(report => report.outboxId === task.outboxId && report.status === "running"));
    await rm(join(m.root, "Cellar"), { recursive: true });
    const updated = await m.invoke(await later("9.9.9"), ["update"]);
    assert.match(updated.stdout, /A coding task is running/);
    assert.match(await readFile(unit, "utf8"), /Cellar\/node\/23\.1\.0/, "the service file is not touched while the task runs");

    const finished = await until(() => m.state.reports.find(report => report.outboxId === task.outboxId && report.summary), 30_000);
    assert.equal(finished.summary, "Claude replied: sleep 6", "the task was not cut off");
    await until(async () => (await m.health()).version === "9.9.9" && (await m.health()).checkedAt, 60_000);
    const repaired = await readFile(unit, "utf8");
    assert.doesNotMatch(repaired, /Cellar/);
    assert.match(repaired, new RegExp(`ExecStart=${JSON.stringify(process.execPath).replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`));
  });

test("a failed service update restarts the checked-in release on the same connection",
  { skip: process.platform !== "linux", timeout: 120_000 }, async t => {
    const m = await machine(t);
    await m.invoke(cli, ["connect", "claude", "--url", m.url], m.mobile);
    const before = await m.health();
    const { id } = await m.config();
    const name = `context-runner-${id}.service`;
    const paths = statePaths(join(m.home, ".context-runner"));
    const previous = await readLauncher(paths);
    const next = await later("9.8.7");
    await m.invoke(next, ["update", "--from-service", "9.8.7"]);
    const candidate = await readLauncher(paths);
    assert.equal(candidate.previous, previous.release);
    const folder = join(paths.installed, candidate.release);
    await writeFile(join(folder, "dist", "cli.js"), 'throw new Error("broken release");');
    await m.wake(name);
    const after = await until(async () => {
      const health = await m.health();
      return health.pid !== before.pid && health.version === before.version && health.checkedAt > before.checkedAt && health;
    }, 30_000);
    assert.equal(after.connectionId, before.connectionId);
    assert.deepEqual(await readLauncher(paths), previous);
    assert.equal(await healthy(paths, previous.release), true);
    assert.equal(await healthy(paths, candidate.release), false);
    assert.equal(JSON.parse(await readFile(join(folder, "rollback.json"), "utf8")).reason, "startup_failed");
  });
