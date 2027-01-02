import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const login = "Not logged in · Please run /login";
const sandbox = "Error: sandbox required but unavailable: socat not installed";
export const witnesses = [
  ["header", "Authorization:\nBearer FixtureMarker"],
  ["wrapped-cookie", "Cookie: a=x;\nb=FixtureMarker"],
  ["wrapped-flag", "--password \\\n FixtureMarker"],
  ["colored-flag", "--pass\x1b[31mword\x1b[0m FixtureMarker"],
  ["wrapped-key", "X-Api-\nKey: FixtureMarker"],
];
const additional = [
  "api-\nkey=FixtureMarker", "private-\n key: FixtureMarker", "access-\r\nkey=FixtureMarker",
  "Authorization: Bearer FixtureMarker-",
  "Work directory C:\\project\\\n--password FixtureMarker", "path\\\nBearer FixtureMarker",
  "--api-\\\n  key FixtureMarker", "--access-\\\n  token FixtureMarker",
  "curl\\\n  --password FixtureMarker", "curl\\\r\n\t--token FixtureMarker",
  "--token \\\r\n  FixtureMarker", "--secret \\\n\tFixtureMarker",
  "--password \x1b[31mFixtureMarker\x1b[0m", "\x1b[1m--api-key\x1b[0m=FixtureMarker",
  "Authorization:\n  Bearer FixtureMarker", "Cookie: first=x;\n second=FixtureMarker",
  "https" + "://user:FixtureMarker@example.test",
  "-----" + "BEGIN PRIVATE KEY-----\nFixtureMarker\n-----END PRIVATE KEY-----",
  "eyJ" + "FixtureMarker.FixtureMarker.FixtureMarker",
  ...["sk-", "sk_live_", "ghp_", "github_pat_", "xoxb-"].map(prefix => prefix + "FixtureMarker"),
  "AIza" + "FixtureMarker1234567", "AKIA" + "FIXTUREMARKER123",
];
export const diagnostics = [...witnesses.map(([, text]) => text), ...additional];

export function messageFor(diagnostic, long = false) {
  return [login, diagnostic, ...(long ? ["details ".repeat(1000), diagnostic] : []), sandbox].join("\n");
}

export function checkMasked(text) {
  assert.doesNotMatch(text, /FixtureMarker|\x1b/i);
  assert.ok(text.includes(login));
  assert.ok(text.includes(sandbox));
  assert.ok(text.includes("[redacted]"));
}

export function failureEvent(kind, message) {
  return kind === "codex" ? { type: "turn.failed", error: { message } }
    : { type: "result", is_error: true, errors: [message] };
}

export async function installFailure(folder, kind, stream, message) {
  const binary = join(folder, kind === "codex" ? "codex" : "claude");
  const data = stream === "structured" ? JSON.stringify(failureEvent(kind, message)) : message;
  const pipe = stream === "stderr" ? "stderr" : "stdout";
  await writeFile(binary, "#!/usr/bin/env node\nprocess." + pipe + ".write(" + JSON.stringify(data) + ");process.exitCode=1;\n");
  return binary;
}
