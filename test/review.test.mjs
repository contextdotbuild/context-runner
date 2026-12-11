// Findings from the slice review of 11 December 2026 (lens 2: F3, F6, F7).
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runTurn } from "../dist/adapters.js";
import { Journal } from "../dist/journal.js";
import { McpClient } from "../dist/mcp.js";
import { authorize } from "../dist/oauth.js";
import { project } from "../dist/projects.js";
import { Runner } from "../dist/runner.js";
import { privateDirectory } from "../dist/secrets.js";
import { saveConfig, statePaths } from "../dist/state.js";
import { npxInstall } from "../dist/updater.js";
import { binaries, command, exec, mock, readTape, temporary } from "./helpers.mjs";

const signal = () => AbortSignal.timeout(8000);
const codex = await exec("codex", ["--version"]).then(() => exec("sh", ["-c", "command -v codex"]).then(result => result.stdout.trim()), () => undefined);

test("F3: a read-only Codex run starts none of the person's MCP servers", { skip: !codex && "Codex is not installed here.", timeout: 120_000 }, async t => {
  const root = await realpath(await temporary(t));
  const home = join(root, "codex-home");
  const work = join(root, "work");
  const state = join(root, "state");
  await mkdir(home);
  await mkdir(work);
  await privateDirectory(state, true);
  // One server named plainly and one whose name holds a dot; each leaves a mark when it starts.
  // The model address refuses connections, so no model is called.
  await writeFile(join(home, "config.toml"), [
    'model_provider = "dead"', 'model = "fake-model"',
    "[model_providers.dead]", 'name = "dead"', 'base_url = "http://127.0.0.1:9/v1"', 'wire_api = "responses"',
    "[mcp_servers.github]", 'command = "sh"', `args = ["-c", "touch '${join(root, "github-started")}'; sleep 30"]`,
    '[mcp_servers."db.prod"]', 'command = "sh"', `args = ["-c", "touch '${join(root, "db-started")}'; sleep 30"]`,
  ].join("\n"));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
  await runTurn({
    kind: "codex", cwd: work, binary: codex, prompt: "Say hi.", fullAccess: false, readOnly: true, stateRoot: state,
    path: process.env.PATH, spool: join(root, "spool.jsonl"), signal: AbortSignal.timeout(60_000), timeoutMs: 25_000,
    session() {}, result() {},
  }).catch(() => undefined);
  assert.equal(existsSync(join(root, "github-started")), false, "the github server started");
  assert.equal(existsSync(join(root, "db-started")), false, "the db.prod server started");
  // Codex took the settings and went on to call the (unreachable) model, so the override did not break the run.
  const spool = await readFile(join(root, "spool.jsonl"), "utf8");
  assert.match(spool, /thread\.started|Reconnecting/u);
  assert.doesNotMatch(spool, /Error loading config/u);
});

test("F3: the runner switches off every server Codex lists, and does not run the question when it cannot list them", async t => {
  const root = await realpath(await temporary(t));
  const shim = await binaries(root);
  const state = join(root, "state");
  await privateDirectory(state, true);
  const turn = (spool, prompt) => runTurn({
    kind: "codex", cwd: root, binary: join(shim.folder, "codex"), prompt, fullAccess: true, readOnly: true, stateRoot: state,
    path: shim.path, spool: join(root, spool), signal: AbortSignal.timeout(8000), session() {}, result() {},
  });
  process.env.FIXTURE_MCP_SERVERS = "github,db.prod";
  t.after(() => { delete process.env.FIXTURE_MCP_SERVERS; delete process.env.FIXTURE_MCP_FAIL; });
  await turn("one.jsonl", "read only");
  const [run] = await readTape(shim.tape);
  assert.ok(run.args.includes('mcp_servers={"github"={enabled=false},"db.prod"={enabled=false}}'));
  assert.equal(run.args.includes("--dangerously-bypass-approvals-and-sandbox"), false);
  process.env.FIXTURE_MCP_FAIL = "1";
  await assert.rejects(turn("two.jsonl", "read only again"), /MCP servers could not be checked, so this read-only question did not run/);
  assert.equal((await readTape(shim.tape)).length, 1, "the question did not run");
});

test("F6: a report Context refuses as too large is sent again without the whole report, and says so", async t => {
  const { url, state } = await mock(t);
  const connection = await authorize(fetch, url, "Fixture", uri => { void fetch(uri).catch(() => {}); }, signal());
  const client = new McpClient(fetch, connection, async () => assert.fail());
  state.tooLarge = true;
  const report = { contractVersion: 1, outboxId: "o1", taskId: "t1", reportId: "r1", externalThreadId: "s1", status: "idle",
    summary: "s".repeat(7_500), fullReport: "f".repeat(200_000) };
  await client.report(report, signal());
  assert.equal(state.reports.length, 1);
  const sent = state.reports[0];
  assert.equal("fullReport" in sent, false);
  assert.ok(sent.summary.length <= 7_500);
  assert.ok(sent.summary.endsWith("The full report was too large to attach."));
  assert.ok(sent.summary.startsWith("sss"));

  // Only a refusal of the summary as well clears the report.
  state.tooLarge = "always";
  await assert.rejects(client.report({ ...report, reportId: "r2", outboxId: "o2", taskId: "t2" }, signal()), error => error.definitive === true);
});

test("F7: self-update finds npx beside the Node.js that runs the service, even when the saved PATH has none", async t => {
  const root = await realpath(await temporary(t));
  const nodeBin = join(root, "node", "bin");
  await mkdir(nodeBin, { recursive: true });
  await writeFile(join(nodeBin, "npx"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(root, "args")}"\n`);
  await chmod(join(nodeBin, "npx"), 0o700);
  const previous = process.env.PATH;
  // A saved PATH from a Node.js that has since been removed.
  process.env.PATH = join(root, "gone", "bin") + ":/usr/bin:/bin";
  t.after(() => { process.env.PATH = previous; });
  const paths = statePaths(join(root, "state"));
  assert.equal(await npxInstall("0.3.3", paths, AbortSignal.timeout(8000), join(nodeBin, "node")), true);
  assert.ok(existsSync(join(root, "args")));
});

test("F7: a runner waiting to restart for an update claims no new commands", async t => {
  const root = await temporary(t);
  const paths = statePaths(join(root, "state"));
  const work = join(root, "project");
  await mkdir(work);
  await privateDirectory(paths.spool, true);
  const target = await project(work);
  const shim = await binaries(root);
  await saveConfig(paths, { id: "428516cfcb2f178407af", name: "Fixture Runner", kind: "codex", path: shim.path, fullAccess: false, projects: [target] });
  const { url, state } = await mock(t);
  const connection = await authorize(fetch, url, "Fixture Runner", uri => { void fetch(uri).catch(() => {}); }, signal());
  const journal = new Journal(paths.journal);
  const runner = new Runner(paths, journal, new McpClient(fetch, connection, async () => assert.fail()));
  t.after(async () => { await runner.stop("shutdown"); journal.close(); });
  runner.draining = true;
  const start = command(target.id);
  state.commands.push(start);
  await runner.tick(signal());
  assert.deepEqual(state.commands.map(item => item.outboxId), [start.outboxId], "the command stays with Context for the restarted runner");
  assert.ok(state.syncs.every(sync => sync.claimLimit === 0));
});
