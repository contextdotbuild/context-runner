import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { acquireLock } from "./lock.mjs";
const config = JSON.parse(fs.readFileSync(".bo-quality.json", "utf8"));
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const lockDir = path.join(os.homedir(), ".bo-quality");
const lockFile = path.join(lockDir, "typecheck.lock");
function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit", env: { ...process.env, BO_VERIFY_ACTIVE: "1" } });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
if (process.env.BO_VERIFY_ACTIVE) throw new Error("Recursive verify:task alias: configure .bo-quality.json testScripts");
const releaseLock = acquireLock({ lockFile });
process.on("exit", releaseLock);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => { releaseLock(); process.exit(1); });
}
try {
  for (const name of config.testScripts) {
    if (!pkg.scripts[name]) throw new Error("Missing test script " + name);
    run("npm", ["run", name]);
  }
  if (config.discoverNodeTests) {
    const tests = fs.readdirSync(".", { recursive: true }).filter(name =>
      !/(^|\/)(node_modules|\.git|dist|build|coverage|\.stryker-tmp)\//.test(name) && /\.(test|spec)\.[cm]?[jt]s$/.test(name));
    if (tests.length) run(process.execPath, ["--import", "tsx", "--test", ...tests]);
    else console.log("No test files yet");
  }
} finally {
  releaseLock();
}
