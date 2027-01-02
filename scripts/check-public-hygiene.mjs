import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const patterns = [
  ["private host", /\b[\w.-]+\.ts\.net\b|\b(?:10\.[0-9]{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2}\b/i],
  ["home path", /\/(?:home|Users)\/[^/\s"'<>]+(?:\/|\b)/],
  ["credential", /\b(?:gh[pousr]_|github_pat_|sk[-_]|xox[baprs]-|AIza|Bearer\s+)[\w.-]{16,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}|\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|https?:\/\/[^/\s"']+:[^/\s"']+@/i],
  ["secret assignment", /\b(?:api[_-]?key|password|access[_-]?token|secret)\b["']?\s*[:=]\s*["']?[\w+/.=-]{20,}/i],
  ["URI scheme", /\b(?:javascript:|vbscript:|data:(?:text|application)\/|(?!(?:https?|git\+https|ssh|wss?):\/\/)[a-z][a-z+.\d-]*:\/\/)/i],
];
function check(name, content) {
  for (const [reason, pattern] of patterns) {
    if (pattern.test(content)) throw new Error(reason + " in " + name + " at line " + content.slice(0, content.search(pattern)).split("\n").length);
  }
}

function scan(path) {
  const info = lstatSync(path);
  if (info.isDirectory()) {
    for (const entry of readdirSync(path)) scan(join(path, entry));
  } else if (info.isFile()) check(path, readFileSync(path, "utf8"));
  else throw new Error("Unsafe file type in " + path);
}

if (process.argv.length > 2) {
  for (const path of process.argv.slice(2)) scan(path);
} else {
  for (const path of ["craft", "README.md", "docs", "src", "test"]) scan(path);
  const scratch = mkdtempSync(join(tmpdir(), "factory-pack-"));
  try {
    const [pack] = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", scratch], { encoding: "utf8" }));
    const file = join(scratch, pack.filename);
    const listing = execFileSync("tar", ["-tvzf", file], { encoding: "utf8" });
    if (listing.trim().split("\n").some(row => !/^[-d]/.test(row))) throw new Error("Unsafe archive member.");
    execFileSync("tar", ["-xzf", file, "-C", scratch]);
    const pkg = join(scratch, "package");
    scan(pkg);
    const index = JSON.parse(readFileSync(join(pkg, "craft/manifest.json"), "utf8"));
    for (const path of ["manifest.json", ...index.rules.map(r => r.file)]) {
      if (!readFileSync(join(pkg, "craft", path)).equals(readFileSync(join("craft", path))))
        throw new Error("Packed playbook differs: " + path);
    }
    console.log("Public source and packed files checked, including " + index.rules.length + " craft files.");
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
