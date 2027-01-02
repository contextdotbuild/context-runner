import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { chmod, copyFile, stat } from "node:fs/promises";
import {
  AcpAdapter,
  CliAdapter,
  CodexAppServerAdapter,
  GatewayAdapter,
  gatewayEnv,
  Journal,
  checkAuthority,
  verifyBuild,
} from "../dist/factory.js";
import { parseSync } from "../dist/protocol.js";
import { defaults } from "../dist/harness.js";
import { binaries, command, readTape, temporary, until } from "./helpers.mjs";

const grant = { softwareTargetId: "software", softwareGrantRevision: 3, softwareGrantUserId: "owner" };
const policy = { ...grant, sensitive: true, expectedTurnId: "turn", excludedFamilies: ["anthropic", "other"] };
const parse = (value) =>
  parseSync({ contractVersion: 1, connectionId: "fixture", disabledTargetIds: [], commands: [value] }, 1).commands[0];

test("authority is complete, sticky on disk, revision-bound and checked on fallback and independent review", async (t) => {
  const path = join(await temporary(t), "journal");
  const start = parse(command("project", policy));
  assert.throws(() => parse({ ...start, softwareGrantUserId: undefined }));
  assert.throws(() => parse({ ...start, sensitive: "false" }));
  assert.throws(() => parse({ ...start, checkpoint: { constraints: { sensitive: false } } }));
  assert.throws(() => parse({ ...start, checkpoint: { completedOperations: ["forged"] } }));
  assert.throws(() => parse({ ...start, excludedFamilies: [""] }));
  let db = new Journal(path);
  db.rememberGrant(start);
  db.begin(start);
  db.close();
  db = new Journal(path);
  t.after(() => db.close());
  const [claim] = db.unfinished();
  for (const [k, v] of Object.entries(policy)) assert.deepEqual(claim[k], v);
  assert.throws(() => db.begin({ ...start, sensitive: false }), /different data/);
  assert.throws(() => checkAuthority(claim, "Anthropic", db.currentGrant(claim)), /excluded/);
  db.rememberGrant({ ...grant, revoked: true });
  db.rememberGrant(grant);
  assert.throws(() => checkAuthority(claim, "openai", db.currentGrant(claim)), /revoked/);
  db.rememberGrant({ ...grant, softwareGrantRevision: 4 });
  assert.throws(() => checkAuthority(claim, "openai", db.currentGrant(claim)), /stale/);
  assert.throws(
    () =>
      defaults(
        {
          harnesses: [
            { id: "a", kind: "codex", adapter: "cli" },
            { id: "b", kind: "claude_code", adapter: "cli" },
          ],
        },
        {
          priorityChain: [
            { providerFamily: "openai", modelFamily: "one" },
            { providerFamily: "anthropic", modelFamily: "two" },
          ],
        },
        policy,
      ),
    /excluded/,
  );
  const evidence = {
    build: true, typecheck: true, renders: 1,
    tests: true,
    expectations: true,
    repairWaves: 0,
    rounds: [["openai", "anthropic"].map((actualFamily) => ({ actualFamily, actualModel: actualFamily, passed: true }))],
  };
  assert.equal(verifyBuild("verified_build", evidence), true);
  assert.equal(verifyBuild("verified_build", { ...evidence, authority: policy, currentGrant: grant }), false);
});

async function fixture(t) {
  const root = await temporary(t);
  const binary = join(root, "session");
  await copyFile(new URL("./fixtures/session.mjs", import.meta.url), binary);
  await chmod(binary, 0o700);
  return {
    ...policy,
    kind: "codex",
    binary,
    fullAccess: true,
    cwd: root,
    stateRoot: root,
    spool: join(root, "out"),
    currentGrant: () => grant,
    path: process.env.PATH,
    prompt: "permission",
    signal: AbortSignal.timeout(20000),
    session: () => {},
  };
}
test("CLI preserves its private spool and refuses a sensitive substitution before spawning", async (t) => {
  const input = await fixture(t);
  const shim = await binaries(input.cwd);
  const cli = new CliAdapter();
  const result = await cli.run({ ...input, binary: join(shim.folder, "codex"), path: shim.path });
  assert.equal((await stat(input.spool)).mode & 0o777, 0o600);
  assert.equal(result.receipt.actualFamily, "openai");
  assert.equal(result.receipt.actualModel, "unknown");
  assert.equal(result.receipt.effectivePolicyDigest.length, 64);
  await assert.rejects(new CliAdapter().run({ ...input, kind: "claude_code" }), /excluded/);
  assert.equal((await readTape(shim.tape)).length, 1);
});
test("app server confirms the actual route, structured permission denial and explicit interrupt", async (t) => {
  const input = await fixture(t);
  const result = await new CodexAppServerAdapter().run({ ...input, permission: async () => false });
  assert.equal(result.summary, "decline");
  assert.equal(result.receipt.actualModel, "observed");
  const adapter = new CodexAppServerAdapter();
  const ready = Promise.withResolvers();
  const running = adapter.run({ ...input, sessionId: "thread", prompt: "hold", turn: ready.resolve });
  const failed = assert.rejects(running);
  await ready.promise;
  await assert.rejects(adapter.steer("bad", "old"), /changed/);
  await adapter.cancel();
  await failed;
  const tape = await readTape(join(input.cwd, "session.jsonl"));
  assert.ok(tape.some((r) => r.method === "thread/resume"));
  assert.ok(tape.some((r) => r.method === "turn/interrupt"));
  assert.deepEqual(tape[0].authority, policy);
});
for (const load of [true, false])
  test("ACP v1 " + (load ? "loads when resume is absent" : "prefers resume and interrupts before continuing"), async (t) => {
    const input = await fixture(t);
    const adapter = new AcpAdapter({
      id: "test",
      kind: "acp",
      adapter: "acp",
      command: input.binary,
      args: load ? ["load"] : [],
      family: "google",
    });
    const ready = Promise.withResolvers();
    const pending = adapter.run({
      ...input,
      sessionId: "thread",
      prompt: load ? "go" : "hold",
      turn: ready.resolve,
      permission: async () => true,
    });
    const turn = await ready.promise;
    if (!load) assert.equal((await adapter.steer("now", turn)).delivery, "interrupted");
    const result = await pending;
    assert.equal(result.summary, "permit");
    assert.equal(result.receipt.actualFamily, "google");
    const tape = await readTape(join(input.cwd, "session.jsonl"));
    assert.equal(tape[1].method, load ? "session/load" : "session/resume");
    assert.equal(tape.filter((r) => r.method === "session/prompt").length, load ? 1 : 2);
    await assert.rejects(new AcpAdapter({ kind: "gemini_acp" }).run({ ...input, readOnly: true }), /sandbox/);
  });

test("HTTP gateway sends only allowed data, requires a settled receipt, and stops at the durable budget", async (t) => {
  const input = await fixture(t);
  assert.deepEqual(gatewayEnv({ PATH: "no", HOME: "no", PRIVATE: "no", FACTORY_GATEWAY_TOKEN: "fixture" }), {
    FACTORY_GATEWAY_TOKEN: "fixture",
  });
  const calls = [];
  let family = "google";
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push(JSON.parse(body));
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({ output: "part", done: false, receipt: { actualFamily: family, actualModel: "pinned", costMicros: 5 } }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const route = {
    kind: "gateway_http",
    id: "paid",
    adapter: "gateway_http",
    url: "http://127.0.0.1:" + server.address().port,
    family: "google",
    model: "pinned",
    budgetMicros: 10,
  };
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const run = (key) => new GatewayAdapter(route, journal.budget(key), {}).run(input);
  await assert.rejects(new GatewayAdapter(route, journal.budget("offline"), {}, () => false).run(input), /online/);
  assert.equal(calls.length, 0);
  const result = await run("task");
  assert.equal(result.status, "failed");
  assert.equal(result.receipt.costMicros, 10);
  assert.equal(result.receipt.actualFamily, "google");
  assert.deepEqual(
    calls.map((c) => c.metadata.maxCostMicros),
    [10, 5],
  );
  await assert.rejects(run("task"), /budget/);
  assert.equal(calls.length, 2);
  family = "anthropic";
  await assert.rejects(run("other"), /excluded/);
  family = undefined;
  await assert.rejects(run("missing"), /receipt/);
});

test("gateway chat completions use settled routing metadata, including fractional microdollars", async (t) => {
  const input = await fixture(t);
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) {
      /* drain */
    }
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: "complete",
              provider_metadata: {
                gateway: {
                  cost: "0.000002",
                  gatewayCost: "0.0000045",
                  routing: { finalProvider: "google", canonicalSlug: "google/observed" },
                },
              },
            },
          },
        ],
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const result = await new GatewayAdapter(
    {
      kind: "gateway_http",
      id: "paid",
      adapter: "gateway_http",
      url: "http://127.0.0.1:" + server.address().port,
      family: "google",
      model: "google/observed",
      budgetMicros: 10,
    },
    undefined,
    {},
  ).run(input);
  assert.equal(result.summary, "complete");
  assert.equal(result.receipt.costMicros, 5);
  assert.equal(result.receipt.actualModel, "google/observed");
});

test("WebSocket ACP negotiates a new session and reports queued steering without interrupt support", async (t) => {
  const input = await fixture(t);
  const frames = [];
  const original = globalThis.WebSocket;
  let socket;
  globalThis.WebSocket = class {
    constructor() {
      socket = this;
      queueMicrotask(() => this.onopen());
    }
    close() {}
    send(line) {
      const frame = JSON.parse(line);
      frames.push(frame);
      if (frame.method === "initialize") this.reply(frame, { protocolVersion: 1, agentCapabilities: {} });
      if (frame.method === "session/new") this.reply(frame, { sessionId: "remote" });
    }
    reply(frame, result) {
      this.onmessage({ data: JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) });
    }
  };
  t.after(() => {
    globalThis.WebSocket = original;
  });
  const h = {
    id: "remote",
    kind: "acp",
    adapter: "acp",
    url: "wss://example.invalid/rpc",
    family: "google",
    appendSystemPrompt: true,
  };
  const adapter = new AcpAdapter(h);
  const pending = adapter.run({ ...input, systemPrompt: "rules" });
  const frame = await until(() => frames.find((f) => f.method === "session/prompt"));
  assert.equal((await adapter.steer("later")).delivery, "queued");
  assert.equal(frames[1].params._meta.systemPromptAppend, "rules");
  assert.deepEqual(frames[1].params._meta["context.build/executionAuthority"], policy);
  assert.equal(frames.length, 3);
  socket.reply(frame, { stopReason: "end_turn" });
  assert.equal((await pending).status, "idle");
});
