import { localText, replaceText } from "./craft.js";
import { constants, closeSync, fstatSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { depths } from "./profile.js";

const expectations = `# Project expectations

## Who and where
Describe the person, device and starting state.

## Front door
List the first actions and their visible results.

## What good looks like
Name a familiar example and describe success, empty and error states.

## Real setup
Record the environment, permissions and data needed to reproduce the task.
`;

function create(file: string, text: string) {
  try {
    writeFileSync(file, text, { flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  }
}

function addVerification() {
  const file = "package.json";
  const format = (value: object) => JSON.stringify(value, null, 2) + "\n";
  if (create(file, format({ private: true, scripts: { "verify:task": "node --test" } }))) return true;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1_048_576) throw new Error("Invalid package file");
    const pkg = JSON.parse(readFileSync(fd, "utf8"));
    if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) throw new Error("Invalid package");
    const scripts = pkg.scripts ??= {};
    if (typeof scripts !== "object" || Array.isArray(scripts)) throw new Error("Invalid scripts");
    if (Object.hasOwn(scripts, "verify:task")) return false;
    const checks = ["build", "typecheck", "render", "test"].filter(name => typeof scripts[name] === "string");
    scripts["verify:task"] = checks.map(name => "npm run " + name).join(" && ") || "node --test";
    const temp = ".factory-" + randomUUID();
    writeFileSync(temp, format(pkg), { flag: "wx", mode: stat.mode });
    renameSync(temp, file);
    return true;
  } finally { closeSync(fd); }
}

export function initProject() {
  const addedVerification = addVerification();
  create("factory.json", JSON.stringify({ criticalPaths: [] }, null, 2) + "\n");
  const ignore = localText(".gitignore") ?? "";
  if (!ignore.split(/\r?\n/).includes(".factory/"))
    replaceText(".gitignore", ignore + (ignore && !ignore.endsWith("\n") ? "\n" : "") + ".factory/\n");
  const addedExpectations = create("EXPECTATIONS.md", expectations);
  return { addedVerification, addedExpectations, verify: "npm run verify:task", review: depths.verified_build };
}
