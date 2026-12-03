import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
const [mode, name] = process.argv.slice(2);
const registry = JSON.parse(fs.readFileSync("semantic/mutation.json", "utf8"));
if (!["coverage", "mutation"].includes(mode) || !name || name.startsWith("--")) {
  console.error("Usage: npm run coverage:task -- <module> | npm run mutation:task -- <module>");
  console.error("Registered modules: " + (Object.keys(registry.modules).join(", ") || "(none; register the first deterministic rule)"));
  process.exit(2);
}
const entry = registry.modules[name];
if (!entry || typeof entry.source !== "string" || !Array.isArray(entry.tests) || !entry.tests.length) throw new Error("Missing source/tests registration for " + name);
for (const file of [entry.source, ...entry.tests]) {
  if (path.isAbsolute(file) || file.split("/").includes("..") || !fs.existsSync(file)) throw new Error("Invalid module/test path: " + file);
}
const runner = entry.runner || "node";
if (!["node", "vitest"].includes(runner)) throw new Error("runner must be node or vitest");
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const nodeTests = [process.execPath, "--import", "tsx", "--test", ...entry.tests];
const vitestTests = [process.execPath, "node_modules/vitest/vitest.mjs", "run", ...entry.tests];
let args;
let temporary;
if (mode === "coverage") {
  args = runner === "vitest"
    ? [...vitestTests.slice(1), "--coverage", "--coverage.provider=v8", "--coverage.include=" + entry.source, "--coverage.thresholds.lines=100", "--coverage.thresholds.branches=100"]
    : ["node_modules/c8/bin/c8.js", "--all", "--include=" + entry.source, "--reports-dir=coverage/" + name, "--reporter=text", "--reporter=json-summary", "--check-coverage", "--lines=100", "--branches=100", ...nodeTests];
} else {
  fs.mkdirSync(".quality-tmp", { recursive: true });
  temporary = ".quality-tmp/stryker-" + process.pid + ".json";
  fs.writeFileSync(temporary, JSON.stringify({
    mutate: [entry.source],
    testRunner: "command",
    commandRunner: { command: (runner === "node" ? nodeTests : vitestTests).map(quote).join(" ") },
    coverageAnalysis: "off",
    concurrency: 2,
    timeoutMS: 10000,
    timeoutFactor: 1.5,
    reporters: ["clear-text", "json"],
    jsonReporter: { fileName: "reports/mutation/" + name + ".json" },
    thresholds: { high: 100, low: 100, break: 100 },
    ignorePatterns: [".quality-tmp", "reports", "coverage", ".worktrees"]
  }, null, 2));
  args = ["node_modules/@stryker-mutator/core/bin/stryker.js", "run", temporary];
}
const child = spawn(process.execPath, args, { stdio: "inherit", detached: true });
const timeout = mode === "mutation" ? setTimeout(() => {
  console.error("Mutation exceeded 290 seconds; keep this module manual/--semantic. Landing must proceed separately.");
  process.kill(-child.pid, "SIGKILL");
}, 290000) : null;
child.on("error", error => { throw error; });
child.on("exit", code => {
  if (timeout) clearTimeout(timeout);
  if (temporary) fs.unlinkSync(temporary);
  process.exit(code ?? 1);
});
