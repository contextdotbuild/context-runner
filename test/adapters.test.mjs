import { checkMasked, diagnostics, failureEvent, installFailure, messageFor } from "./failure-cases.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { findBinary, launchArgs, outputDecoder, runTurn } from "../dist/adapters.js";
import { RunnerError } from "../dist/protocol.js";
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

test("diagnostic fallback skips raw records, masks credentials, respects the text limit and prefers structured errors", () => {
  const decode = (kind, output) => {
    const decoder = outputDecoder(kind, undefined, { session() { assert.fail(); }, result() { assert.fail(); } });
    decoder.push(output);
    return decoder.end().failure;
  };
  assert.equal(decode("claude_code", '{"type":"init","data":"private metadata"}'), undefined);
  assert.equal(decode("claude_code", '{"type":"init","data":"partial'), undefined);
  assert.equal(decode("claude_code", "Error getting access\nPASSWORD=fixture\nhttps" + "://user:pass@example.test"),
    "Error getting access [redacted] https://[redacted]@example.test");
  assert.equal(decode("claude_code", "word ".repeat(300)), "word ".repeat(239) + "word…");
  assert.equal(decode("claude_code", "claude -p --output-format json"), "claude -p --output-format json");
  assert.equal(decode("claude_code", "claude -p"), "claude -p");
  assert.equal(decode("claude_code", "Error:\x00 --pass\x1b[31mword\x1b[0m fixtureValue"), "Error: [redacted]");
  assert.equal(decode("codex", '{"type":"error","message":"Failed: --password fixture"}\n'), "Failed: [redacted]");
  assert.equal(decode("codex", "plain diagnostic\n"), "plain diagnostic");
  assert.equal(decode("codex", 'warning\n{"type":"error","message":"structured failure"}\n'), "structured failure");
});

test("startup diagnostics mask credentials before whitespace folding, including across stdout chunks", () => {
  const cases = [
    ...["password", "passwd", "pass", "token", "access-token", "refresh-token", "auth-token", "api-key",
      "apikey", "secret", "client-secret", "private-key", "auth", "bearer", "cookie"].flatMap(flag =>
      [`--${flag} fixtureValue`, `--${flag}="two words"`]),
    "--password two\\ words", "--password \\\n  fixtureValue", "--token 'two\\' words'",
    "Cookie: first=one;\n second=two", "Cookie: first=one;\nsecond=two",
    "Cookie:\nsession=fixture; path=/", "Set-Cookie:\nauth=fixture;\nother=two",
    "Cookie:\n\"first=one\"; second=two", "Authorization:\nBearer fixtureValue", "X-Api-\nKey: fixtureValue",
    "X-Api-Key: first --password\nsecond", "Authorization: Bearer first X-Api-Key:\nsecond",
    "--access-\ntoken fixtureValue", "--cookie a=one; b=two",
    "-p fixtureValue", "-p=fixtureValue", "--password\n 'two words'", "--auth Bearer fixtureValue",
    ...["password", "passwd", "secret", "token", "api_key", "apikey", "access_key", "private_key",
      "client_secret", "auth_token", "bearer", "cookie", "credential", "SERVICE_TOKEN"].flatMap(key =>
      [`${key} = 'two words'`, `"${key}": "two words"`]),
    "Bearer fixtureValue", "Basic\n fixtureValue", "credential: Bearer fixtureValue",
    ...["Authorization", "Proxy-Authorization", "Cookie", "Set-Cookie", "X-Api-Key", "X-Auth-Token",
      "X-Access-Token"].flatMap(name => [`${name} :\r\n  fixtureValue`, `${name}: \r\n\r\nfixtureValue`]),
    ...["Bearer", "Basic", "Token", "Digest"].map(scheme => `Authorization:\n ${scheme}\nfixtureValue`),
    'Proxy-Authorization: Digest username="one", response="two"', "Cookie:\n a=one; b=two",
    '--header "Authorization: Bearer fixtureValue"', "--header='Cookie: a=one; b=two'",
    "-----" + "BEGIN PRIVATE KEY-----\nfixtureValue\n-----END PRIVATE KEY-----",
    "-----" + "BEGIN OPENSSH PRIVATE KEY-----\nfixtureValue",
    "sk-1234567890ab", "sk_live_fixture", "sk_test_fixture", "github_pat_fixture",
    ...[..."pousr"].map(letter => `gh${letter}_fixture`),
    ...[..."baprs"].map(letter => `xox${letter}-fixture`),
    "AIza" + "12345678901234567890", "AKIA" + "1234567890ABCDEF", "eyJ" + "1234567890.abcdefghij.abcdefghij",
    "https://host.test/path?query=fixtureValue", "A".repeat(32),
  ];
  for (const sample of cases) {
    const decoder = outputDecoder("codex", undefined, { session() { assert.fail(); }, result() { assert.fail(); } });
    for (const chunk of ("Failed: " + sample).split(/(?<=\n)/)) decoder.push(chunk);
    assert.equal(decoder.end().failure, "Failed: [redacted]", sample);
  }
});

test("structured failures mask credentials before creating a summary and full report", () => {
  const detail = "details ".repeat(1000);
  const message = "Not logged in · Please run /login\n--password fixtureFlag\n" + detail +
    "\nCookie:\nsession=fixtureSession;\nsecond=fixtureCookie\nCheck configuration.";
  for (const [kind, event] of [
    ["codex", { type: "turn.failed", error: { message } }],
    ["claude_code", { type: "result", subtype: "success", is_error: true, result: message }],
    ["claude_code", { type: "result", is_error: true, errors: message.split("\n") }],
  ]) {
    let outcome;
    const decoder = outputDecoder(kind, undefined, { session() { assert.fail(); }, result(value) { outcome = value; } });
    decoder.push(JSON.stringify(event));
    decoder.end();
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.fullReport, "Not logged in · Please run /login\n[redacted]\n" + detail +
      "\n[redacted]\nCheck configuration.");
    assert.match(outcome.summary, /^Not logged in · Please run \/login\n\[redacted\]\n/);
    assert.ok(outcome.summary.endsWith("\n[redacted]\nCheck configuration."));
    assert.doesNotMatch(outcome.summary, /fixture/);
  }
});

const maskedStartup = "Startup failed: " + "[redacted] ".repeat(5) +
  "https://[redacted]@example.com/repo http://[redacted]@example.com " + "[redacted] ".repeat(4) + "Check configuration.";

for (const [prompt, message, kind = "claude_code"] of [
  ...["split stderr", "split stdout"].map(prompt => [prompt,
    "Not logged in · Please run /login [redacted] [redacted] [redacted] Error: sandbox required but unavailable: socat not installed"]),
  ["credentials stderr", maskedStartup],
  ["credentials stdout", maskedStartup],
  ["credentials stdout", maskedStartup, "codex"],
  ["login failure", "Not logged in · Please run /login"],
  ["sandbox failure", "Error: sandbox required but unavailable: sandbox is enabled but dependencies are missing: socat not installed · install missing tools (e.g. apt install bubblewrap socat)"],
  ["no result", "[redacted] [redacted]"],
  ["verbose failure", "Missing dependency"],
]) {
  test(kind + " startup diagnostic: " + prompt, async t => {
    const root = await temporary(t);
    const { path } = await binaries(root);
    await assert.rejects(runTurn({
      kind, binary: await findBinary(kind, path), path, cwd: root, stateRoot: root, spool: join(root, "spool"),
      prompt, fullAccess: false, signal: AbortSignal.timeout(4000), session() {}, result() { assert.fail(); },
    }), { constructor: RunnerError, message });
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

for (const kind of ["codex", "claude_code"]) {
  test(kind + " sanitizes every structured failure field before report cuts", () => {
    for (const sample of diagnostics) {
      const message = messageFor(sample, true);
      const fallback = kind === "codex" ? { type: "turn.failed" } : { type: "result", is_error: true, result: message };
      for (const event of [failureEvent(kind, message), fallback]) {
        let result;
        const decoder = outputDecoder(kind, undefined, { session() { assert.fail(); }, result(value) { result = value; } });
        if (kind === "codex") decoder.push(JSON.stringify({ type: "error", message }) + "\n");
        decoder.push(JSON.stringify(event));
        const end = decoder.end();
        assert.equal(result.status, "failed");
        assert.equal(result.resumable, false);
        checkMasked(result.summary);
        checkMasked(result.fullReport);
        assert.doesNotMatch(JSON.stringify({ result, end }), /FixtureMarker/i);
      }
    }
  });

  for (const stream of ["stderr", "stdout"]) {
    test(kind + " masks continued and colored credentials in RunnerError from " + stream, async t => {
      const root = await temporary(t);
      const { folder, path } = await binaries(root);
      const binary = await installFailure(folder, kind, stream, messageFor(diagnostics.join("\n")));
      await assert.rejects(runTurn({
        kind, binary, path, cwd: root, stateRoot: root, spool: join(root, "spool"),
        prompt: "check", fullAccess: false, signal: AbortSignal.timeout(15000), session() {}, result() { assert.fail(); },
      }), error => {
        assert.ok(error instanceof RunnerError);
        checkMasked(error.message);
        assert.doesNotMatch(error.stack, /FixtureMarker/i);
        return true;
      });
    });
  }
}

test("a credential spanning the summary cut is masked before either end is selected", () => {
  const message = messageFor("--password \\\n \"" + "word ".repeat(2000) + "FixtureMarker\"");
  for (const kind of ["codex", "claude_code"]) {
    let outcome;
    const decoder = outputDecoder(kind, undefined, { session() {}, result(value) { outcome = value; } });
    decoder.push(JSON.stringify(failureEvent(kind, message)));
    decoder.end();
    assert.equal(outcome.summary, messageFor("[redacted]"));
    assert.equal(outcome.fullReport, undefined);
  }
});

test("fallback diagnostics suppress raw records and never keep a partial oversized line", () => {
  function decode(kind, text) {
    const decoder = outputDecoder(kind, undefined, { session() { assert.fail(); }, result() { assert.fail(); } });
    decoder.push(text);
    return decoder.end().failure;
  }
  assert.equal(new RunnerError("Request timed out [30ms] after [2m]").message, "Request timed out [30ms] after [2m]");
  const raw = JSON.stringify({ token: "FixtureMarker", detail: "metadata" });
  assert.equal(decode("codex", JSON.stringify({ type: "error", message: raw })), undefined);
  assert.equal(decode("claude_code", "Work directory C:\\project\\\n" + raw), undefined);
  assert.equal(decode("claude_code", JSON.stringify(Array(3000).fill(1), null, 2)), undefined);
  for (const kind of ["codex", "claude_code"]) {
    assert.equal(decode(kind, "Please run /login\n" + "a ".repeat(5000) + "FixtureMarker\nignored"), "Please run /login");
  }
});

test("masking a line of repeated placeholders keeps the next recovery sentence", () => {
  const repeated = "[redacted] ".repeat(8000);
  const login = "Not logged in · Please run /login";
  const error = new RunnerError(repeated + "Authorization: Bearer FixtureMarker-\n" + login);
  assert.equal(error.message, repeated + "[redacted]\n" + login);
  const legacy = "[redacted] hidden [redacted]'[0m " + login + " [redacted] extra'[0m";
  assert.equal(new RunnerError(legacy).message, "[redacted] " + login + " [redacted]");
  const lines = "[redacted] \u2028".repeat(8000);
  assert.equal(new RunnerError(lines).message, lines);
});
