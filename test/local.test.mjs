import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { readFile, writeFile, mkdir, symlink, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { calibrate, verifyBuild, resolveConfig, tokenCount } from "../dist/factory.js";
import { checkAttribution } from "../dist/depth.js";
import { exec, temporary } from "./helpers.mjs";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const hygiene = fileURLToPath(new URL("../scripts/check-public-hygiene.mjs", import.meta.url));
async function checkout(t) {
  const cwd = await temporary(t);
  const git = (...args) => exec("git", ["-c", "user.email=dev@example.org", "-c", "user.name=Developer", ...args], { cwd });
  await git("init", "-q");
  const run = async (...args) => (await exec(process.execPath, [cli, ...args], { cwd })).stdout;
  const write = (path, value) => writeFile(join(cwd, path), value);
  const read = path => readFile(join(cwd, path), "utf8");
  return { cwd, git, run, write, read };
}

test("pack budgets, per-file sizes and tier bindings match the published files", async () => {
  const root = new URL("../craft/", import.meta.url);
  const m = JSON.parse(await readFile(new URL("manifest.json", root)));
  assert.equal(m.version, 1);
  assert.equal(m.rules.length, 7);
  let total = 0;
  for (const rule of m.rules) {
    const text = await readFile(new URL(rule.file, root), "utf8");
    assert.ok(text.trimEnd().split("\n").length <= 60);
    assert.equal(Buffer.byteLength(text), rule.bytes);
    assert.equal(tokenCount([text]), rule.tokens);
    if (["instant","standard"].includes(rule.tier)) total += rule.tokens;
  }
  assert.equal(total, m.alwaysOnTokens);
  assert.ok(total <= 3000);
  assert.equal(m.indexTokens, tokenCount([m.rules.map(r => "- factory craft show " + r.id + " | " + r.summary).join("\n")]));
  assert.ok(m.indexTokens <= 2500);
});

test("risk matches syntax, raises only, and stronger checks retain every quick prerequisite", () => {
  const at = path => calibrate([{ path, lines: 5 }]).depth;
  for (const name of ["README.md", "src/theme.css", "copy/en.json"]) assert.equal(at(name), "instant");
  assert.equal(at("src/ui.ts"), "standard");
  for (const name of ["src/routes/new.ts", "schema.sql", "package-lock.json"]) assert.equal(at(name), "verified");
  for (const name of ["migrations/01.sql", "src/updater.ts", "scripts/self-update.sh", "src/auth/check.ts", "billing/amount.ts"]) assert.equal(at(name), "critical");
  assert.equal(calibrate([{ path: "apps/one/a", lines: 1 }, { path: "apps/two/a", lines: 1 }]).depth, "critical");
  assert.equal(calibrate([], [], "standard", "verified").depth, "verified");
  assert.equal(calibrate([{ path: "private/a", lines: 1 }], ["private/**"], "instant").depth, "critical");
  const evidence = { build: true, typecheck: true, tests: true, renders: 1, expectations: true, repairWaves: 0,
    rounds: [[1,2].map(i => ({ actualFamily: "f" + i, actualModel: "m" + i, passed: true }))] };
  for (const tier of ["verified_build", "verified", "critical"]) {
    assert.ok(verifyBuild(tier, evidence));
    for (const key of ["typecheck", "renders", "build"]) assert.equal(verifyBuild(tier, { ...evidence, [key]: undefined }), false);
  }
});

test("a task cannot erase locked rules, security, a depth floor or protected paths", () => {
  const org = { rules: { "front-door": true }, depth: "verified", criticalPaths: ["money"] };
  const project = { criticalPaths: ["data"], rules: { "real-walk": false } };
  const resolved = resolveConfig(org, project, { depth: "instant", rules: { "real-walk": true } });
  assert.deepEqual(resolved.criticalPaths, ["money", "data"]);
  assert.equal(resolved.depth, "verified");
  assert.equal(resolved.rules["real-walk"], true);
  assert.throws(() => resolveConfig(org, { rules: { "front-door": false } }));
  assert.throws(() => resolveConfig({}, {}, { rules: { "clean-cutover": false } }));
  assert.throws(() => resolveConfig({ locked: ["missing"] }));
});

test("init, sync, scope comparison and scoped mutation run from the project front door", async t => {
  const { cwd, git, run, write, read } = await checkout(t);
  await write("EXPECTATIONS.md", "Keep this");
  await write(".gitignore", "existing");
  await write("package.json", JSON.stringify({ scripts: { "verify:task": "echo checked" } }));
  await run("init");
  await run("init");
  assert.equal(await read(".gitignore"), "existing\n.factory/\n");
  assert.equal(await read("EXPECTATIONS.md"), "Keep this");
  assert.equal(existsSync(join(cwd, "AGENTS.md")), false);
  await write("AGENTS.md", "before\r\n<!-- factory:craft -->obsolete<!-- /factory:craft -->\r\nafter");
  await run("craft", "sync");
  const once = await read("AGENTS.md");
  await run("craft", "sync");
  assert.equal(await read("AGENTS.md"), once);
  assert.ok(once.startsWith("before\r\n<!-- factory:craft -->") && once.endsWith("<!-- /factory:craft -->\r\nafter"));
  assert.match(await run("craft", "list"), /real-walk.*tokens/);
  assert.match(await run("craft", "show", "reality-probes"), /no_way_out/);
  await write("factory.json", JSON.stringify({ criticalPaths: ["ledger/**"], commands: { mutation: 'echo "$FACTORY_CRITICAL_PATHS"' } }));
  const scopes = read => JSON.stringify({ scopes: { read } });
  await write("context-app.json", scopes(["team"]));
  await git("add", ".");
  await git("commit", "-qm", "baseline");
  await write("context-app.json", scopes(["team", "clients"]));
  assert.equal(JSON.parse(await run("depth", "--depth", "instant")).depth, "critical");
  await write("context-app.json", scopes([]));
  assert.equal(JSON.parse(await run("depth")).depth, "verified");
  await mkdir(join(cwd, "ledger"));
  await write("ledger/a", "change");
  const output = await run("verify");
  assert.match(output, /checked/);
  assert.match(output, /^\["ledger\/a"\]$/m);
  await write("factory.json", JSON.stringify({ commands: { mutation: 'echo "$FACTORY_CRITICAL_PATHS"' } }));
  assert.equal(JSON.parse(await run("depth", "--depth", "instant")).depth, "critical");
  assert.throws(() => checkAttribution(["Co", "Authored", "By"].join("-") + ": sample"), /attribution/);
});

test("public hygiene rejects structural leaks and symlinks without printing matched content", async t => {
  const root = await temporary(t);
  const path = join(root, "note");
  for (const sample of ["a." + "ts.net", "192." + "168.1.1", "/Users" + "/sample/project", "ghp_" + "a".repeat(36),
    "file:" + "///tmp/data", "javascript" + ":alert(1)"]) {
    await writeFile(path, sample);
    await assert.rejects(exec(process.execPath, [hygiene, path]), err => !err.stderr.includes(sample));
  }
  await writeFile(path, "http://127.0.0.1:3000");
  await exec(process.execPath, [hygiene, path]);
  await symlink(path, join(root, "alias"));
  await assert.rejects(exec(process.execPath, [hygiene, root]), /Unsafe file/);
});

test("real isolated ACP processes see different files and return a single-family receipt", {
  skip: process.platform === "linux" && !existsSync("/usr/bin/bwrap") && "Bubblewrap unavailable",
}, async t => {
  const { cwd, git, run, write, read } = await checkout(t);
  const tool = join(await temporary(t), "reviewer");
  await write("EXPECTATIONS.md", "Choose two dates.");
  await write("private.txt", "unavailable to use-test");
  await git("add", ".");
  await git("commit", "-qm", "starter");
  await writeFile(tool, `#!/usr/bin/env node
import {createInterface} from "node:readline";
import {readFileSync} from "node:fs";
const send = frame => console.log(JSON.stringify({jsonrpc:"2.0", ...frame}));
for await (const line of createInterface({input:process.stdin})) {
  const {id, method, params} = JSON.parse(line);
  if (method === "initialize") send({id,result:{protocolVersion:1}});
  if (method === "session/new") send({id,result:{sessionId:"fresh"}});
  if (method === "session/prompt") {
    const input = params.prompt[0].text;
    const code = input.startsWith("Review this checkout");
    try {
      readFileSync(${JSON.stringify(join(cwd, "private.txt"))});
      if (!code) process.exit(2);
    } catch (error) {
      if (code || !["EPERM", "EACCES", "ENOENT"].includes(error.code)) process.exit(2);
    }
    if (!code && (input.includes(${JSON.stringify(cwd)}) || !input.includes("Choose two dates.") || process.env.INIT_CWD)) process.exit(3);
    const text = JSON.stringify({walked:code,findings:[]});
    send({method:"session/update",params:{sessionId:"fresh",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});
    send({id,result:{stopReason:"end_turn",_meta:{actualFamily:"sample",actualModel:"one"}}});
  }
}`, { mode: 0o700 });
  const result = JSON.parse(await run("review", "--provider", "acp:" + tool));
  assert.equal(result.distinctFamilies, 1);
  assert.equal(result.singleFamilyWarning, true);
  assert.equal(result.previewWalked, false);
  assert.deepEqual(result.sessions.map(s => s.lens), ["code","use-test"]);
  const [receipt] = await readdir(join(cwd, ".factory/receipts"));
  assert.equal(receipt, result.sha + ".json");
  assert.equal(JSON.parse(await read(".factory/receipts/" + receipt)).singleFamilyWarning, true);
  const other = join(await temporary(t), "second");
  const script = (await readFile(tool, "utf8")).replace('actualFamily:"sample",actualModel:"one"',
    'actualFamily:"another",actualModel:"two"');
  await writeFile(other, script, { mode: 0o700 });
  const pair = JSON.parse(await run("review", "--provider", "acp:" + tool, "--provider", "acp:" + other));
  assert.equal(pair.distinctFamilies, 2);
  assert.equal(pair.singleFamilyWarning, false);
});
