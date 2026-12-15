import assert from "node:assert/strict";
import { access, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { launchArgs } from "../dist/adapters.js";
import { Journal } from "../dist/journal.js";
import { McpClient } from "../dist/mcp.js";
import { authorize } from "../dist/oauth.js";
import { project } from "../dist/projects.js";
import { parseSync, readOnlyCommands, readOnlyField } from "../dist/protocol.js";
import { abilities, Runner } from "../dist/runner.js";
import { privateDirectory } from "../dist/secrets.js";
import { saveConfig, statePaths } from "../dist/state.js";
import { binaries, command, exec, mock, readTape, temporary, until } from "./helpers.mjs";

const signal = () => AbortSignal.timeout(8000);
const git = (cwd, ...args) => exec("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args]);

async function fixture(t, { fullAccess = false, version = "0.3.1", kind = "codex" } = {}) {
  const root = await realpath(await temporary(t));
  const paths = statePaths(join(root, "state"));
  const origin = join(root, "origin.git");
  const work = join(root, "project");
  await git(root, "init", "-q", "--bare", "-b", "main", origin);
  await exec("git", ["clone", "-q", origin, work]);
  await git(work, "commit", "-q", "--allow-empty", "-m", "first");
  await git(work, "push", "-q", "origin", "HEAD:main");
  await privateDirectory(paths.spool, true);
  const target = await project(work);
  const shim = await binaries(root);
  await saveConfig(paths, { id: "428516cfcb2f178407af", name: "Fixture Runner", kind, path: shim.path, fullAccess, projects: [target] });
  const { url, state } = await mock(t);
  const connection = await authorize(fetch, url, "Fixture Runner", uri => { void fetch(uri).catch(() => {}); }, signal());
  const journal = new Journal(paths.journal);
  const runner = new Runner(paths, journal, new McpClient(fetch, connection, async () => assert.fail()), version);
  t.after(async () => { await runner.stop("shutdown"); journal.close(); });
  return { root, paths, origin, work, target, shim, state, runner, journal };
}

test("check-in sends the runner's version and the sandbox it enforces, and keeps checking in when Context refuses them", async t => {
  const { runner, state } = await fixture(t);
  await runner.tick(signal());
  assert.equal(state.syncs.at(-1).runnerVersion, "0.3.1");
  assert.deepEqual(state.syncs.at(-1).abilities, ["read_only", "sandbox"]);
  // Both check-ins of a tick carry them, so Context never clears them between the two.
  assert.ok(state.syncs.every(sync => sync.runnerVersion === "0.3.1"));

  state.rejectIdentity = true;
  const before = state.syncs.length;
  assert.equal(await runner.tick(signal()), "fixture-connection");
  const after = state.syncs.slice(before);
  assert.ok(after.some(sync => !("runnerVersion" in sync) && !("abilities" in sync)), "the runner checked in without them");
  // It does not offer them again on every check-in.
  const count = state.syncs.length;
  await runner.tick(signal());
  assert.ok(state.syncs.slice(count).every(sync => !("runnerVersion" in sync)));
});

test("a runner with full access does not claim a sandbox", async t => {
  assert.deepEqual(abilities(true), ["read_only"]);
  const { runner, state } = await fixture(t, { fullAccess: true });
  await runner.tick(signal());
  assert.equal(state.syncs.at(-1).abilities.includes("sandbox"), false);
});

test("the runner reads `readOnly: true` on starts and follow-ups, and says it takes read-only commands", () => {
  const start = command("target");
  const parse = fields => parseSync({ contractVersion: 1, connectionId: "c", disabledTargetIds: [], commands: [{ ...start, ...fields }] }, 1).commands[0];
  assert.equal(parse({ [readOnlyField]: true }).readOnly, true);
  assert.equal("readOnly" in parse({ [readOnlyField]: false }), false);
  assert.equal("readOnly" in parse({}), false);
  assert.throws(() => parse({ [readOnlyField]: "yes" }), /invalid coding command/);
  assert.equal(parse({ kind: "message", externalThreadId: "thread-1", title: undefined, readOnly: true }).readOnly, true);
  assert.equal(readOnlyField, "readOnly");
  assert.equal(readOnlyCommands, true);
});

test("a read-only Claude Code run has only tools that read, and no shell, edits, web or extra folders, even with full access", () => {
  for (const fullAccess of [false, true]) {
    const { args } = launchArgs("claude_code", "/work tree", undefined, fullAccess, "/runner", {}, ["/repo/.git"], true, [], "darwin");
    assert.equal(args[args.indexOf("--tools") + 1], "Read,Glob,Grep");
    for (const flag of ["--dangerously-skip-permissions", "--add-dir", "--allowedTools"]) assert.equal(args.includes(flag), false, flag);
    assert.ok(args.includes("--strict-mcp-config"));
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
    assert.deepEqual(settings.sandbox.network.allowedDomains, []);
    assert.equal("enableWeakerNetworkIsolation" in settings.sandbox, false);
    assert.equal(settings.sandbox.filesystem.allowWrite, undefined);
    assert.ok(settings.sandbox.filesystem.denyRead.includes("/runner/secrets"));
    assert.ok(settings.permissions.deny.includes("Read(//runner/secrets/**)"));
    assert.equal(settings.permissions.allow, undefined);
  }
});

test("a read-only Codex run uses a profile with no writable folder and no network, even with full access", () => {
  for (const fullAccess of [false, true]) {
    const { args } = launchArgs("codex", "/work tree", undefined, fullAccess, "/runner", {}, ["/repo/.git"], true);
    assert.deepEqual(args.slice(0, 2), ["-a", "never"]);
    assert.ok(args.includes('default_permissions="context_runner_read"'));
    assert.ok(args.some(arg => arg.startsWith('permissions.context_runner_read={extends=":read-only"') && arg.includes('"/runner/secrets"="deny"')));
    for (const flag of ["--dangerously-bypass-approvals-and-sandbox", "--add-dir"]) assert.equal(args.includes(flag), false, flag);
    assert.equal(args.some(arg => arg.includes("network={enabled=true}")), false);
  }
});

// The real Codex sandbox, with the exact profile the runner passes. No model is called.
const codex = await exec("codex", ["--version"]).then(() => true, () => false);
test("Codex's sandbox refuses a read-only run's file write, secret read and network, and lets it read the project", { skip: !codex || process.platform !== "linux" }, async t => {
  const root = await realpath(await temporary(t));
  const state = join(root, "state");
  await mkdir(join(state, "secrets"), { recursive: true });
  await exec("sh", ["-c", `echo fixture > "${state}/secrets/credentials"; echo code > "${root}/readme.txt"`]);
  const { args } = launchArgs("codex", root, undefined, true, state, {}, [], true);
  const config = args.slice(args.indexOf("-c"), args.indexOf("--skip-git-repo-check"));
  const script = [
    `echo hi > "${root}/written.txt"; echo "write=$?"`,
    `cat "${state}/secrets/credentials" > /dev/null 2>&1; echo "secret=$?"`,
    `cat "${root}/readme.txt" > /dev/null; echo "read=$?"`,
    `curl -sS -m 5 -o /dev/null https://github.com > /dev/null 2>&1; echo "network=$?"`,
  ].join("; ");
  const { stdout } = await exec("codex", ["sandbox", ...config, "--", "sh", "-c", script], { cwd: root, timeout: 60_000 });
  const result = Object.fromEntries(stdout.trim().split("\n").filter(line => line.includes("=")).map(line => line.split("=")).map(([key, value]) => [key, Number(value)]));
  assert.notEqual(result.write, 0);
  assert.notEqual(result.secret, 0);
  assert.equal(result.read, 0);
  assert.notEqual(result.network, 0);
  await assert.rejects(access(join(root, "written.txt")));
});

test("a read-only start fetches the remote first and reads the current code in a worktree", async t => {
  const { root, origin, work, target, shim, state, runner, journal, paths } = await fixture(t);
  // Someone else pushed after the local copy was made.
  const other = join(root, "other");
  await exec("git", ["clone", "-q", origin, other]);
  await git(other, "commit", "-q", "--allow-empty", "-m", "pushed later");
  await git(other, "push", "-q", "origin", "HEAD:main");
  const latest = (await git(other, "rev-parse", "HEAD")).stdout.trim();
  const local = (await git(work, "rev-parse", "HEAD")).stdout.trim();
  assert.notEqual(latest, local);

  const read = command(target.id, { [readOnlyField]: true, text: "Read the rules", options: { baseBranch: "main" } });
  const write = command(target.id, { text: "Fix it" });
  state.commands.push(read, write);
  await runner.tick(signal());
  await until(() => [read, write].every(item => journal.reports().some(row => row.report.outboxId === item.outboxId && row.report.summary)));
  const [readRun, writeRun] = ["Read the rules", "Fix it"].map(text => readTape(shim.tape).then(tape => tape.find(item => item.input === text)));
  const readInvocation = await readRun;
  assert.ok(readInvocation.cwd.startsWith(paths.worktrees + "/"));
  assert.equal((await git(readInvocation.cwd, "rev-parse", "HEAD")).stdout.trim(), latest);
  assert.ok(readInvocation.args.includes('default_permissions="context_runner_read"'));
  assert.equal(readInvocation.args.includes("--add-dir"), false);
  // An ordinary run keeps workspace access.
  assert.ok((await writeRun).args.includes('default_permissions="context_runner"'));
  // The person's own checkout is not moved.
  assert.equal((await git(work, "rev-parse", "HEAD")).stdout.trim(), local);
});

test("a read-only follow-up to a session started for writing runs that turn read-only", async t => {
  const { target, shim, state, runner, journal } = await fixture(t);
  const write = command(target.id, { text: "Fix it" });
  state.commands.push(write);
  await runner.tick(signal());
  const first = await until(() => journal.reports().find(row => row.report.outboxId === write.outboxId && row.report.summary)?.report);
  const read = command(target.id, { kind: "message", externalThreadId: first.externalThreadId, title: undefined, readOnly: true, text: "What changed?" });
  state.commands.push(read);
  await runner.tick(signal());
  await until(() => journal.reports().some(row => row.report.outboxId === read.outboxId && row.report.summary));
  const tape = await readTape(shim.tape);
  const [started, followed] = ["Fix it", "What changed?"].map(text => tape.find(item => item.input === text));
  assert.ok(started.args.includes('default_permissions="context_runner"'));
  assert.equal(followed.resume, true);
  assert.equal(followed.cwd, started.cwd);
  assert.ok(followed.args.includes('default_permissions="context_runner_read"'));
  assert.equal(followed.args.includes("--add-dir"), false);
});
