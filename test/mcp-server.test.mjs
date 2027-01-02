import assert from "node:assert/strict";
import { readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { exec, temporary } from "./helpers.mjs";
import { holdout } from "./fixtures/holdout.mjs";

const cli = join(process.cwd(), "dist/cli.js");

test("factory mcp negotiates stdio and dispatches all six tools without exposing local state", async t => {
  const cwd = await temporary(t);
  const sentinel = "private-fixture-string";
  await writeFile(join(cwd, "asc"), '#!/bin/sh\necho "asc 1.2.3 ' + sentinel + '"\n', { mode: 0o700 });
  const client = new Client({ name: "fixture", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [cli, "mcp"], cwd, stderr: "pipe",
    env: { PATH: cwd, FIXTURE_PRIVATE: sentinel, CONTEXT_RUNNER_HOME: join(cwd, sentinel) },
  });
  t.after(() => client.close());
  let stderr = "";
  transport.stderr.on("data", chunk => stderr += chunk);
  await client.connect(transport);
  assert.equal(client.getServerVersion().name, "factory");
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), ["factory_bakeoff_report", "factory_canary",
    "factory_init", "factory_probe_clis", "factory_scaffold_app", "factory_verify_manifest"]);
  for (const { inputSchema, description } of tools) {
    assert.ok(description);
    assert.equal(inputSchema.type, "object");
    assert.equal(inputSchema.additionalProperties, false);
    assert.doesNotMatch(JSON.stringify(inputSchema), /password|secret|token|command|cwd|private-fixture-string/i);
  }
  async function call(name, args = {}, error = false) {
    const result = await client.callTool({ name: "factory_" + name, arguments: args });
    assert.equal(!!result.isError, error, JSON.stringify(result));
    assert.ok(!JSON.stringify(result).includes(cwd));
    assert.ok(!JSON.stringify(result).includes(sentinel));
    if (!error) assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result.structuredContent;
  }
  assert.equal((await call("init")).addedVerification, true);
  await writeFile(join(cwd, "EXPECTATIONS.md"), sentinel);
  assert.equal((await call("init")).addedExpectations, false);
  assert.equal(await readFile(join(cwd, "EXPECTATIONS.md"), "utf8"), sentinel);
  const args = { kind: "mobile_app", name: "Directory", slug: "directory" };
  assert.equal((await call("scaffold_app", args)).created, true);
  const manifest = JSON.parse(await readFile(join(cwd, args.slug, "context-app.json"), "utf8"));
  assert.equal((await call("verify_manifest", { manifest })).valid, true);
  assert.deepEqual((await call("probe_clis")).installed, [{ name: "asc", version: "1.2.3" }]);
  const input = holdout();
  input.tasks[0].id = sentinel;
  assert.equal((await call("bakeoff_report", input)).promotion.promote, true);
  await call("init", { directory: "../" + sentinel }, true);
  await call("scaffold_app", { ...args, slug: "../" + sentinel }, true);
  await call("scaffold_app", args, true);
  await call("verify_manifest", { manifest: { ...manifest, secret: sentinel } }, true);
  await call("probe_clis", { path: sentinel }, true);
  await call("bakeoff_report", { tasks: [sentinel] }, true);
  await call(sentinel, {}, true);
  const canary = await call("canary");
  assert.equal(canary.ok, true, JSON.stringify(canary));
  assert.ok(!stderr.includes(sentinel));
});

test("init preserves existing scripts and refuses to edit through a symlink", async t => {
  const cwd = await temporary(t);
  const pkg = join(cwd, "package.json");
  const run = () => exec(process.execPath, [cli, "init"], { cwd });
  await writeFile(pkg, JSON.stringify({ name: "local", scripts: { test: "node --test" } }));
  await run();
  assert.deepEqual(JSON.parse(await readFile(pkg, "utf8")),
    { name: "local", scripts: { test: "node --test", "verify:task": "npm run test" } });
  const original = '{"scripts":{"verify:task":"custom"}}';
  await writeFile(pkg, original);
  await run();
  assert.equal(await readFile(pkg, "utf8"), original);
  const other = await temporary(t);
  await symlink(pkg, join(other, "package.json"));
  await assert.rejects(exec(process.execPath, [cli, "init"], { cwd: other }));
  assert.equal(await readFile(pkg, "utf8"), original);
});
