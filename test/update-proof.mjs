// The proof for real launchd and systemd. CI runs it on Linux on our own runner (the macOS leg needs a Mac runner of ours), never on a person's computer:
// install the runner from an old release tag, start a task, run the update a person pastes, and check that
// the background service runs the new version on the same connection without cutting the task off.
//   PROOF_FROM=github:contextdotbuild/context-runner#v0.1.0 PROOF_TO=github:contextdotbuild/context-runner#<branch> node --test test/update-proof.mjs
// npm cannot run a GitHub package pinned to a bare commit, so PROOF_TO names a branch or tag, as people and self-update do.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { binaries, command, exec, mock, until } from "./helpers.mjs";

const from = process.env.PROOF_FROM;
const to = process.env.PROOF_TO;
const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const git = (cwd, ...args) => exec("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args]);

async function repo(path, remote) {
  await mkdir(path, { recursive: true });
  await git(path, "init", "-q", "-b", "main");
  await git(path, "commit", "-q", "--allow-empty", "-m", "fixture");
  await git(path, "remote", "add", "origin", remote);
  return path;
}

/** Runs npx like a person in a terminal, opening the authorization link the way a browser would. */
function npx(spec, args, env, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn("npx", ["--yes", spec, ...args], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let opened = false;
    const read = data => {
      output += data;
      const link = /^(http:\/\/127\.0\.0\.1:\d+\/authorize\?\S+)$/m.exec(output)?.[1];
      if (link && !opened) {
        opened = true;
        fetch(link).then(response => response.text()).catch(() => undefined);
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve(output) : reject(new Error(`npx ${args[0]} exited ${code}:\n${output}`)));
  });
}

test("the background service moves from an old release to this one on the same connection", { skip: !from || !to, timeout: 900_000 }, async t => {
  // Disconnect first, while the stand-in Context still answers, then remove the files.
  const root = await realpath(await mkdtemp(join(tmpdir(), "context-runner-proof-")));
  let env = process.env;
  t.after(async () => {
    await npx(to, ["disconnect"], env, tmpdir()).catch(error => t.diagnostic(String(error)));
    await rm(root, { recursive: true, force: true });
  });
  const work = join(root, "Code", "work");
  const mobile = await repo(join(work, "accrue-mobile"), "git@github.com:rockets-hq/accrue-mobile.git");
  await repo(join(work, "accrue-api"), "https://github.com/rockets-hq/accrue-api.git");
  const shim = await binaries(root);
  const { state, url } = await mock(t);
  env = { ...process.env, PATH: shim.path };
  const runner = process.env.CONTEXT_RUNNER_HOME ?? join(homedir(), ".context-runner");
  const health = async () => JSON.parse(await readFile(join(runner, "status.json"), "utf8").catch(() => "{}"));
  const config = async () => JSON.parse(await readFile(join(runner, "config.json"), "utf8"));
  const grant = async () => createHash("sha256").update(await readFile(join(runner, "secrets", "credentials"))).digest("hex");
  const uid = process.getuid();
  let label;
  const running = async () => process.platform === "darwin"
    ? /state = running/.test((await exec("/bin/launchctl", ["print", `gui/${uid}/${label}`]).catch(() => ({ stdout: "" }))).stdout)
    : await exec("systemctl", ["--user", "is-active", label]).then(() => true, () => false);
  const wake = () => process.platform === "darwin"
    ? exec("/bin/launchctl", ["kill", "SIGHUP", `gui/${uid}/${label}`])
    : exec("systemctl", ["--user", "kill", "--kill-whom=main", "--signal=HUP", label]);

  const connected = await npx(from, ["connect", "claude", "--name", "Update proof", "--url", url], env, mobile);
  assert.match(connected, /background service checked in with Context/);
  const { id, projects: [project] } = await config();
  label = process.platform === "darwin" ? `build.context.runner.${id}` : `context-runner-${id}.service`;
  assert.equal(await running(), true);
  const before = await health();
  assert.equal(before.version, undefined, "the old release does not report a version");
  const sign = await grant();
  const registrations = state.clients.size;

  // Fetch and build the new version first, so the update itself lands while the task runs.
  await npx(to, ["--help"], env, root);
  const task = command(project.id, { text: "sleep 30", title: "Long task during the update" });
  state.commands.push(task);
  await wake();
  await until(() => state.reports.find(report => report.outboxId === task.outboxId && report.status === "running"), 30_000);

  const updated = await npx(to, ["update"], env, root);
  t.diagnostic(updated.replace(/\/\S+\/Code\/work\//g, ".../"));
  const finished = await until(() => state.reports.find(report => report.outboxId === task.outboxId && report.summary), 90_000);
  assert.equal(finished.summary, "Claude replied: sleep 30", "the task was not cut off");
  assert.equal(finished.status, "idle");
  assert.match(updated, /A coding task is running/);

  const after = await until(async () => { const value = await health(); return value.version === version && value.checkedAt && value; }, 60_000);
  assert.notEqual(after.pid, before.pid);
  assert.equal(after.connectionId, before.connectionId);
  assert.equal(await running(), true);
  assert.equal((await config()).id, id);
  assert.equal(await grant(), sign, "the stored sign-in is the same");
  assert.equal(state.clients.size, registrations, "no new authorization");
  const command_line = process.platform === "darwin"
    ? (await exec("/bin/launchctl", ["print", `gui/${uid}/${label}`])).stdout
    : (await exec("ps", ["-o", "args=", "-p", String(after.pid)])).stdout;
  assert.match(command_line, /launch\.mjs/);
  await until(() => state.syncs.at(-1).workspaces.some(item => item.description === "GitHub repository rockets-hq/accrue-api"), 30_000);

  await npx(to, ["disconnect"], env, root);
  const file = process.platform === "darwin" ? join(homedir(), "Library/LaunchAgents", label + ".plist")
    : join(homedir(), ".config/systemd/user", label);
  await assert.rejects(lstat(file), { code: "ENOENT" });
  t.diagnostic(JSON.stringify({ platform: process.platform, from, to, service: label, before: before.pid, after: after.pid,
    version: after.version, sameConnection: true, sameSignIn: true, taskFinished: finished.summary }));
});
