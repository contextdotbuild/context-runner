import assert from "node:assert/strict";
import { test } from "node:test";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { join } from "node:path";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { digest, manifestBytes, instructionChunks, tokenCount, readBundle, repositoryTokens, materializeInstructions, verifyInstructions, Journal } from "../dist/factory.js";
import { privateDirectory, writeAtomic } from "../dist/secrets.js";
import { exec, temporary } from "./helpers.mjs";

const scope = { firmId: "firm", audienceId: "team", softwareTargetId: "repo", userId: "reader", role: "developer" };
const trust = { ...scope, minimumGeneration: 2, algorithm: "hmac-sha256", key: "fixture" };
function bundle(content = "One rule.", overrides = {}) {
  const manifest = {
    ...scope,
    generation: 3,
    sources: ["page"],
    measuredBytes: Buffer.byteLength(content),
    estimatedTokens: tokenCount(instructionChunks(content)),
    contentDigest: digest(content),
    ...overrides,
  };
  return { manifest, content, signature: createHmac("sha256", trust.key).update(manifestBytes(manifest)).digest("base64") };
}

test("signatures cover identity, generation, source manifest, bytes and the combined token ceiling", () => {
  const db = new Journal(":memory:");
  try {
    const good = bundle();
    assert.deepEqual(verifyInstructions(good, trust, db), good);
    for (const bad of [
      { ...good, content: "changed" },
      { ...good, manifest: { ...good.manifest, sources: ["replacement"] } },
      bundle(undefined, { firmId: "other" }),
      bundle(undefined, { audienceId: "other" }),
      bundle(undefined, { softwareTargetId: "other" }),
      bundle(undefined, { generation: 1 }),
      bundle(undefined, { generation: 2 }),
      bundle("different"),
      bundle(undefined, { estimatedTokens: 20001 }),
      bundle("x".repeat(80001), { estimatedTokens: 1 }),
      bundle(undefined, { measuredBytes: 1 }),
      bundle(undefined, { sources: ["one", "one"] }),
    ])
      assert.throws(() => verifyInstructions(bad, trust, db), /invalid/);
    assert.throws(() => verifyInstructions(bundle("x".repeat(60001)), trust));
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pin = { ...trust, algorithm: "ed25519", key: publicKey.export({ type: "spki", format: "pem" }) };
    const signed = { ...good, signature: sign(null, manifestBytes(good.manifest), privateKey).toString("base64") };
    assert.deepEqual(verifyInstructions(signed, pin), signed);
    assert.throws(() => verifyInstructions(good, pin));
    assert.throws(() => verifyInstructions(signed, trust));
  } finally {
    db.close();
  }
});

test("isolated homes deliver a single copy and never split a multibyte character", async (t) => {
  const root = await temporary(t);
  const data = verifyInstructions(bundle("🐈".repeat(4500)), trust);
  for (const [kind, env, name] of [
    ["codex", "CODEX_HOME", "AGENTS.md"],
    ["claude_code", "CLAUDE_CONFIG_DIR", "CLAUDE.md"],
  ]) {
    const h = { id: kind, kind, adapter: "cli" };
    const { instructionEnv } = await materializeInstructions(root, data, h);
    await materializeInstructions(root, data, h);
    assert.deepEqual(await readdir(instructionEnv[env]), [name]);
    assert.equal(await readFile(join(instructionEnv[env], name), "utf8"), data.content);
  }
  const result = await materializeInstructions(root, data, { id: "gemini_acp", kind: "gemini_acp", adapter: "acp" });
  const dir = join(result.instructionEnv.GEMINI_CLI_HOME, ".gemini");
  const chunks = await Promise.all(
    (await readFile(join(dir, "GEMINI.md"), "utf8")).split("\n").map((p) => readFile(join(dir, p.slice(1)), "utf8")),
  );
  assert.ok(chunks.every((c) => Buffer.byteLength(c) <= 8000));
  assert.equal(chunks.join(""), data.content);
  const acp = await materializeInstructions(root, data, { id: "third", kind: "acp", adapter: "acp", appendSystemPrompt: true });
  assert.equal(acp.systemPrompt, data.content);
  assert.deepEqual(acp.instructionEnv, {});
});

test("recover reads a pinned signed mirror offline and refuses rollback or execution flags", async (t) => {
  const root = await temporary(t);
  const file = join(root, "mirror.json");
  const invoke = (...args) =>
    exec(process.execPath, [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "recover", "--bundle", file, ...args], {
      env: { CONTEXT_RUNNER_HOME: root },
    });
  await writeAtomic(file, JSON.stringify(bundle()));
  await assert.rejects(invoke());
  await privateDirectory(join(root, "secrets"), true);
  await writeAtomic(join(root, "secrets", "recovery-trust.json"), JSON.stringify(trust));
  const response = JSON.parse((await invoke()).stdout);
  assert.equal(response.instructions, "One rule.");
  assert.equal(response.offline, true);
  assert.equal(response.spending, false);
  assert.equal(response.customerWork, false);
  await assert.rejects(invoke("--run", "anything"));
  await writeAtomic(file, JSON.stringify(bundle(undefined, { generation: 2 })));
  await assert.rejects(invoke());
});

test("a foreign signer scope with a matching trust pin is refused against the local reader before any write", async t => {
  const root = await temporary(t);
  const file = join(root, "bundle"), pin = join(root, "pin");
  let accepted = 0;
  const store = { acceptGeneration() { accepted++; } };
  for (const key of Object.keys(scope)) {
    const other = { [key]: "other" };
    await writeAtomic(file, JSON.stringify(bundle("valid signature", other)));
    await writeAtomic(pin, JSON.stringify({ ...trust, ...other }));
    await assert.rejects(readBundle(file, pin, store, scope), /invalid/);
    assert.throws(() => verifyInstructions(bundle("valid signature", other), trust));
    assert.throws(() => verifyInstructions(bundle("missing", { [key]: undefined }), trust));
  }
  assert.equal(accepted, 0);
  assert.deepEqual((await readdir(root)).sort(), ["bundle", "pin"]);
});

test("count each standalone chunk and each repository file separately at both ceilings", async t => {
  const root = await temporary(t);
  const content = "x".repeat(8_000 * 5 + 1_995);
  assert.equal(tokenCount(instructionChunks(content)), 14000);
  assert.throws(() => verifyInstructions(bundle(content + "a"), trust));
  assert.throws(() => verifyInstructions(bundle(content, { estimatedTokens: 13999 }), trust));
  assert.deepEqual(instructionChunks("a".repeat(7999) + "🐈").map(c => Buffer.byteLength(c)), [7999, 4]);
  assert.deepEqual(instructionChunks("🐈".repeat(2001)).map(c => Buffer.byteLength(c)), [8000, 4]);
  await writeAtomic(join(root, "AGENTS.md"), "a");
  for (const total of [19999, 20000, 20001]) {
    await writeAtomic(join(root, "GEMINI.md"), "界".repeat(total - 14002) + "x");
    const repo = await repositoryTokens(root);
    assert.equal(repo, total - 14000);
    const verify = () => verifyInstructions(bundle(content), trust, undefined, scope, repo);
    if (total === 20001) assert.throws(verify, /invalid/);
    else assert.doesNotThrow(verify);
  }
});

test("a detached worker refuses a signed same-target bundle for another reader before materialization", async t => {
  const { Runner } = await import("../dist/runner.js");
  const { saveConfig, statePaths } = await import("../dist/state.js");
  const { binaries, command, readTape, until } = await import("./helpers.mjs");
  const root = await temporary(t);
  const paths = statePaths(join(root, "state"));
  const shim = await binaries(root);
  await privateDirectory(paths.spool, true);
  await privateDirectory(join(paths.root, "secrets"), true);
  const target = { path: root, id: "checkout", git: false, name: "fixture" };
  const instructions = {
    bundle: join(root, "signed"), trustFile: join(paths.root, "secrets", "trust.json"),
    context: { firmId: scope.firmId, audienceId: scope.audienceId, role: scope.role },
  };
  await writeAtomic(instructions.trustFile, JSON.stringify(trust));
  await writeAtomic(instructions.bundle, JSON.stringify(bundle()));
  await saveConfig(paths, { id: "1234567890abcdef0123", name: "fixture", kind: "codex",
    path: shim.path, projects: [target], fullAccess: false, instructions });
  const journal = new Journal(paths.journal);
  const pending = [];
  const runner = new Runner(paths, journal, {
    async sync({ claimLimit }) {
      return { connectionId: "test", disabledTargetIds: [], commands: pending.splice(0, claimLimit) };
    },
    async report() {},
  });
  t.after(async () => { await runner.stop("shutdown"); journal.close(); });
  async function run(user) {
    const task = command(target.id, { softwareTargetId: scope.softwareTargetId,
      softwareGrantUserId: user, softwareGrantRevision: 1 });
    pending.push(task);
    await runner.tick(AbortSignal.timeout(8000));
    return until(() => journal.reports().map(item => item.report)
      .find(r => r.outboxId === task.outboxId && ["idle", "failed"].includes(r.status)));
  }
  assert.match((await run("another")).summary, /scope/);
  assert.deepEqual(await readTape(shim.tape), []);
  await assert.rejects(readdir(join(paths.root, "instructions")), { code: "ENOENT" });
  assert.equal((await run(scope.userId)).status, "idle");
  assert.equal((await readTape(shim.tape)).length, 1);
});
