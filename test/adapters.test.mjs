import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { findBinary, launchArgs, outputDecoder, runTurn } from "../dist/adapters.js";
import { binaries, readTape, temporary, until } from "./helpers.mjs";

const id = "741eff20-e30e-4be2-a6a1-595c92a11931";

test("Claude launches a reserved UUID and resumes that UUID under fail-closed sandbox settings", () => {
  const fresh = launchArgs("claude_code", "/work tree", undefined, false, "/runner");
  assert.match(fresh.expected, /^[a-f0-9-]{36}$/);
  assert.deepEqual(fresh.args.slice(0, 5), ["-p", "--output-format", "json", "--session-id", fresh.expected]);
  const resumed = launchArgs("claude_code", "/work tree", id, false, "/runner");
  assert.equal(resumed.expected, id);
  assert.deepEqual(resumed.args.slice(3, 5), ["--resume", id]);
  assert.ok(!resumed.args.includes("--restricted"));
  assert.ok(!resumed.args.includes("--dangerously-skip-permissions"));
  const full = launchArgs("claude_code", "/work tree", id, true, "/runner", {}, [], false, [], "darwin");
  assert.ok(full.args.includes("--dangerously-skip-permissions"));
  assert.ok(!full.args.includes("--settings"));
  const withGit = launchArgs("claude_code", "/work tree", undefined, false, "/runner", {}, ["/repo/.git"]);
  assert.equal(withGit.args[withGit.args.indexOf("--add-dir") + 1], "/repo/.git");
  const gitSettings = JSON.parse(withGit.args[withGit.args.indexOf("--settings") + 1]);
  assert.deepEqual(gitSettings.sandbox.filesystem.allowWrite, ["/repo/.git"]);
  assert.ok(!launchArgs("claude_code", "/work tree", undefined, false, "/runner", {}, ["/runner/secrets"]).args.includes("--add-dir"));
});

for (const platform of ["darwin", "linux"]) {
  test(`${platform}: sandboxed Claude permits gh and grants certificate service access only on macOS`, () => {
    const { args } = launchArgs("claude_code", "/work tree", id, false, "/runner", {}, [], false, [], platform);
    const { sandbox, permissions } = JSON.parse(args[args.indexOf("--settings") + 1]);
    if (platform === "darwin") assert.equal(sandbox.enableWeakerNetworkIsolation, true);
    else assert.equal("enableWeakerNetworkIsolation" in sandbox, false);
    assert.equal(sandbox.enabled, true);
    assert.equal(sandbox.failIfUnavailable, true);
    assert.equal(sandbox.autoAllowBashIfSandboxed, true);
    assert.equal(sandbox.allowUnsandboxedCommands, false);
    const privatePaths = ["/runner/secrets", "/runner/spool", "/runner/journal.sqlite*"];
    assert.deepEqual(sandbox.filesystem.denyRead, privatePaths);
    assert.deepEqual(sandbox.filesystem.denyWrite, privatePaths);
    assert.deepEqual(sandbox.network.allowedDomains, [
      "github.com", "*.github.com", "ssh.github.com", "gitlab.com", "*.gitlab.com", "registry.npmjs.org", "*.npmjs.org",
    ]);
    assert.deepEqual(permissions.allow, ["Bash(git *)", "Bash(gh *)"]);
    const allowed = args.indexOf("--allowedTools");
    assert.deepEqual(args.slice(allowed + 1, allowed + 3), permissions.allow);
  });
}

test("Codex starts and resumes in the original directory with workspace-write and no approvals", () => {
  const fresh = launchArgs("codex", "/work tree", undefined, false, "/runner");
  assert.deepEqual(fresh.args.slice(0, 5), ["-a", "never", "exec", "-C", "/work tree"]);
  assert.ok(fresh.args.some(arg => arg.includes('network={enabled=true}')));
  assert.ok(fresh.args.some(arg => arg.startsWith('permissions.context_runner={extends=":workspace"')));
  assert.ok(fresh.args.some(arg => arg.includes('"/runner/secrets"="deny"')));
  assert.deepEqual(fresh.args.slice(-2), ["--json", "-"]);
  const resumed = launchArgs("codex", "/work tree", id, false, "/runner");
  assert.deepEqual(resumed.args.slice(-4), ["resume", "--json", id, "-"]);
  assert.ok(!resumed.args.includes("--dangerously-bypass-approvals-and-sandbox"));
  assert.ok(launchArgs("codex", "/work tree", id, true, "/runner").args.includes("--dangerously-bypass-approvals-and-sandbox"));
  const withGit = launchArgs("codex", "/work tree", undefined, false, "/runner", {}, ["/repo/.git"]);
  assert.equal(withGit.args[withGit.args.indexOf("--add-dir") + 1], "/repo/.git");
  assert.throws(() => launchArgs("codex", "/work tree", "--last", false, "/runner"), /invalid/);
});

test("native starts pass approved model and reasoning as individual arguments", () => {
  const model = "vendor/model@2026-12";
  const cwd = "/work tree";
  const path = "/runner";
  const present = (args, flag, value) => {
    assert.ok(args.includes(flag));
    assert.ok(args.some((entry, index) => entry === flag && args[index + 1] === value));
  };
  for (const reasoningLevel of ["low", "medium", "high", "xhigh"]) {
    const claude = launchArgs("claude_code", cwd, undefined, false, path, { model, reasoningLevel }).args;
    present(claude, "--model", model);
    present(claude, "--effort", reasoningLevel);
    assert.ok(!claude.includes("--restricted"));
    assert.ok(claude.includes("Bash(git *)"));
    const codex = launchArgs("codex", cwd, undefined, false, path, { model, reasoningLevel }).args;
    present(codex, "-m", model);
    present(codex, "-c", `model_reasoning_effort="${reasoningLevel}"`);
    assert.deepEqual(codex.slice(-2), ["--json", "-"]);
  }
  const modelOnly = launchArgs("claude_code", cwd, undefined, false, path, { model }).args;
  present(modelOnly, "--model", model);
  assert.ok(!modelOnly.includes("--effort"));
  const reasoningOnly = launchArgs("codex", cwd, undefined, false, path, { reasoningLevel: "low" }).args;
  present(reasoningOnly, "-c", 'model_reasoning_effort="low"');
  assert.ok(!reasoningOnly.includes("-m"));
  assert.ok(launchArgs("claude_code", cwd, undefined, false, path, { model: "--help" }).args.includes("--model=--help"));
  assert.ok(launchArgs("codex", cwd, undefined, false, path, { model: "--help" }).args.includes("-m=--help"));
  assert.throws(() => launchArgs("claude_code", cwd, undefined, false, path, { reasoningLevel: "max" }),
    /Claude Code does not support the requested reasoning level/);
});

test("Codex JSONL accepts split records and requires completion and the expected session ID", () => {
  const sessions = [], results = [];
  const decoder = outputDecoder("codex", id, { session: value => sessions.push(value), result: value => results.push(value) });
  decoder.push('{"type":"thread.started","thread_id":');
  decoder.push(JSON.stringify(id) + '}\n{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}\n');
  assert.deepEqual(sessions, [id]);
  assert.deepEqual(results, []);
  decoder.push('{"type":"turn.completed"}\n');
  assert.equal(decoder.end().finished, true);
  assert.equal(results[0].summary, "Done");
});

for (const kind of ["claude_code", "codex"]) {
  test(`${kind} runs real subprocesses, preserves literal stdin, resumes, and surfaces failures and PR links`, async t => {
    const root = await temporary(t);
    const shim = await binaries(root);
    const binary = await findBinary(kind, shim.path);
    const calls = [];
    const prompt = "--model injected $(touch /tmp/runner-injected) https://github.com/fixture/project/pull/24";
    const turn = async (text, sessionId) => {
      const outcome = {};
      await runTurn({
        kind, binary, cwd: root, stateRoot: root, spool: join(root, randomUUID()), prompt: text,
        fullAccess: false, path: shim.path, signal: AbortSignal.timeout(4000), sessionId,
        session: value => { outcome.id = value; }, result: value => { outcome.result = value; },
      });
      calls.push(outcome);
      return outcome;
    };
    const fresh = await turn(prompt);
    const resumed = await turn("follow-up", fresh.id);
    const failed = await turn("failure", fresh.id);
    const tape = await readTape(shim.tape);
    assert.equal(tape.length, 3);
    assert.equal(tape[0].input, prompt);
    assert.ok(!tape[0].args.includes(prompt));
    assert.equal(tape[1].resume, true);
    assert.equal(tape[1].cwd, root);
    assert.ok(calls.every(call => call.id === fresh.id));
    assert.equal(fresh.result.status, "pr_opened");
    assert.equal(fresh.result.prUrl, "https://github.com/fixture/project/pull/24");
    assert.equal(resumed.result.status, "idle");
    assert.equal(failed.result.status, "failed");
    assert.match(failed.result.summary, /Synthetic .* error/);
  });
}

test("diagnostic fallback skips raw records and credentials, respects the text limit and prefers structured errors", () => {
  const decode = (kind, output) => {
    const decoder = outputDecoder(kind, undefined, { session() { assert.fail(); }, result() { assert.fail(); } });
    decoder.push(output);
    return decoder.end().failure;
  };
  assert.equal(decode("claude_code", '{"type":"init","data":"private metadata"}'), undefined);
  assert.equal(decode("claude_code", '{"type":"init","data":"partial'), undefined);
  assert.equal(decode("claude_code", "Error getting access\nPASSWORD=fixture\nhttps://user:pass@example.test"), "Error getting access");
  assert.equal(decode("claude_code", "word ".repeat(300)), "word ".repeat(239) + "word…");
  assert.equal(decode("codex", "plain diagnostic\n"), "plain diagnostic");
  assert.equal(decode("codex", 'warning\n{"type":"error","message":"structured failure"}\n'), "structured failure");
});

for (const [prompt, message] of [
  ["login failure", "Not logged in · Please run /login"],
  ["sandbox failure", "Error: sandbox required but unavailable: socat not installed"],
  ["no result", "Claude Code exited without a structured result (1)."],
  ["verbose failure", "Missing dependency"],
]) {
  test("startup diagnostic: " + prompt, async t => {
    const root = await temporary(t);
    const { path } = await binaries(root);
    const kind = "claude_code";
    await assert.rejects(runTurn({
      kind, binary: await findBinary(kind, path), path, cwd: root, stateRoot: root, spool: join(root, "spool"),
      prompt, fullAccess: false, signal: AbortSignal.timeout(4000), session() {}, result() { assert.fail(); },
    }), { message });
  });
}

test("the subprocess timeout and explicit abort both stop a hanging turn", async t => {
  const root = await temporary(t);
  const shim = await binaries(root);
  const binary = await findBinary("codex", shim.path);
  const common = {
    kind: "codex", binary, path: shim.path, cwd: root, stateRoot: root,
    prompt: "hang", fullAccess: false, session() {}, result() { assert.fail("unexpected result"); },
  };
  await assert.rejects(runTurn({ ...common, spool: join(root, "timeout"), signal: new AbortController().signal, timeoutMs: 500 }),
    /time limit/);
  const controller = new AbortController();
  const baseline = (await readTape(shim.tape)).length;
  const turning = assert.rejects(runTurn({ ...common, spool: join(root, "cancel"), signal: controller.signal }),
    /cancelled by test/);
  try {
    await until(async () => (await readTape(shim.tape)).length > baseline);
  } finally {
    controller.abort(new Error("cancelled by test"));
    await turning;
  }
});

test("a mismatched native ID fails closed and missing binaries report a clear error", async t => {
  const root = await temporary(t);
  const shim = await binaries(root);
  await assert.rejects(findBinary("claude_code", root), /Install Claude Code/);
  const binary = await findBinary("codex", shim.path);
  await assert.rejects(runTurn({
    kind: "codex", binary, cwd: root, stateRoot: root, spool: join(root, "mismatch"),
    fullAccess: false, path: shim.path, signal: AbortSignal.timeout(3000),
    sessionId: id, prompt: "wrong session", session() { assert.fail(); }, result() { assert.fail(); },
  }), /expected session/);
});
