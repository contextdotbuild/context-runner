#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const args = process.argv.slice(2);
// `codex mcp list --json`: the servers FIXTURE_MCP_SERVERS names, before anything reads the prompt.
if (args[0] === "mcp" && args[1] === "list") {
  console.log(JSON.stringify((process.env.FIXTURE_MCP_SERVERS ?? "").split(",").filter(Boolean).map(name => ({ name, enabled: true }))));
  process.exit(process.env.FIXTURE_MCP_FAIL ? 1 : 0);
}
const claude = basename(process.argv[1]) === "claude";
const option = name => args[args.indexOf(name) + 1];
const resume = claude ? args.includes("--resume") : args.includes("resume");
const id = claude ? option(resume ? "--resume" : "--session-id") :
  resume ? args.at(-2) : randomUUID();
const input = readFileSync(0, "utf8");
const tape = join(dirname(process.argv[1]), "invocations.jsonl");
appendFileSync(tape, JSON.stringify({ id, resume, input, args, cwd: process.cwd(),
  mode: process.env.CONTEXT_EXECUTION_MODE, depth: process.env.CONTEXT_BUILD_DEPTH,
  tools: JSON.parse(process.env.CONTEXT_VETTED_TOOLS ?? "[]") }) + "\n");
const output = data => console.log(JSON.stringify(data));

// "sleep <seconds>" finishes normally after a while, like a long coding turn.
const sleep = /^sleep (\d+(?:\.\d+)?)$/.exec(input);
if (sleep) await new Promise(resolve => setTimeout(resolve, Number(sleep[1]) * 1000));
// "long <characters>" replies with a report of that length.
const long = /^long (\d+)$/.exec(input);

if (["split stderr", "split stdout", "split structured"].includes(input)) {
  const diagnostic = [
    "Not logged in · Please run /login", "--password fixtureFlag",
    "Cookie:", "session=fixtureSession; path=/", "Cookie: first=one;", "second=fixtureCookie",
    "Error: sandbox required but unavailable: socat not installed",
  ].join("\n");
  if (input === "split stderr") console.error(diagnostic);
  else if (input === "split stdout") console.log(diagnostic);
  else {
    const message = diagnostic + "\n" + "details ".repeat(1000) + "\nAuthorization:\nBearer fixtureAuth";
    output(claude ? { type: "result", is_error: true, errors: message.split("\n"), session_id: id }
      : { type: "turn.failed", error: { message } });
  }
  process.exitCode = 1;
} else if (input === "credentials stderr" || input === "credentials stdout") {
  const diagnostic = [
    "Startup failed: --password supersecret --api-key=mysecret --token mytok",
    "Authorization:\n  Bearer secret123", "X-Api-Key:\n  keyval",
    "https" + "://alice:pw123@example.com/repo", "http://fixture-token@example.com",
    "-----" + "BEGIN RSA PRIVATE KEY-----", "fixtureMaterial", "-----END RSA PRIVATE KEY-----",
    "sk-1234567890ab ghp_fixture eyJ" + "1234567890.abcdefghij.abcdefghij",
    "Check configuration.",
  ].join("\n");
  if (input === "credentials stderr") console.error(diagnostic);
  else console.log(diagnostic);
  process.exitCode = 1;
} else if (input === "login failure") {
  console.error("\x1b[31mNot logged in · Please run /login\x1b[0m\n    at start (/private/cli.js:4:1)");
  process.exitCode = 1;
} else if (input === "sandbox failure") {
  console.log("\x1b[1mError: sandbox required but unavailable: sandbox is enabled but dependencies are missing: socat not installed · install missing tools (e.g. apt install bubblewrap socat)\x1b[0m\n    at launch (cli.js:2:1)");
  console.error("secondary warning");
  process.exitCode = 1;
} else if (input === "no result") {
  output({ type: "init", data: "private metadata" });
  console.error("Authorization: Bearer fixture-value\nAPI_KEY=fixture-value");
  process.exitCode = 1;
} else if (input === "verbose failure") {
  console.error("Missing dependency\n" + " ".repeat(256 * 1024) + "outside the capture limit");
  process.exitCode = 1;
} else if (claude && long) {
  output({ type: "result", subtype: "success", session_id: id, result: "Start. " + "x".repeat(Number(long[1]) - 12) + " End." });
} else if (claude) {
  if (input === "hang") setInterval(() => undefined, 1000);
  else if (input === "failure") {
    output({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["Synthetic Claude error"], session_id: id });
    process.exitCode = 1;
  } else {
    output({ type: "result", subtype: "success", session_id: id, result: "Claude replied: " + input });
  }
} else {
  output({ type: "thread.started", thread_id: input === "wrong session" ? randomUUID() : id });
  if (input === "await release") {
    const until = Date.now() + 30000;
    while (!existsSync("release")) {
      if (Date.now() > until) process.exit(1);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  if (input === "hang") setInterval(() => undefined, 1000);
  else if (input === "failure") {
    output({ type: "turn.failed", error: { message: "Synthetic Codex error" } });
    process.exitCode = 1;
  } else {
    output({ type: "item.completed", item: { type: "agent_message", text: "Codex replied: " + input } });
    output({ type: "turn.completed" });
  }
}
