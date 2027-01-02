import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Run against a read-only Back Office checkout. Ship only tokens and mode rules,
// excluding unrelated product selectors, Tailwind directives and asset imports.
export function themeSource(repo, ref) {
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  const commit = git("rev-parse", ref).trim();
  const source = name => git("show", commit + ":web/src/app/globals/globals." + name + ".css")
    .replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\n/gm, "");
  const foundation = source("foundation");
  const theme = source("theme");
  const names = [...new Set(Array.from(theme.matchAll(/^\[data-theme="([^"]+)"\] \{/gm), m => m[1]))];
  const base = foundation.match(/^:root \{[^}]+\}/m)[0];
  const blocks = theme.match(/^(?::root(?:,\n|\[data-mode="\w+"\])?|\.bo-look,\n\.bo-look )?(?:\[data-theme(?:="[^"]+")?\])? \{[^{}]+\}/gm);
  const aliases = theme.match(/@scope \(\[data-theme\]:not\([^{}]+\{[^{}]+\{([^{}]+)\}/)[1];
  const css = [base, ...blocks, '[data-theme]:not([data-theme="original"]) {' + aliases.trimEnd() + "\n}"].join("\n");
  if (!names.includes("original") || !blocks.some(rule => rule.startsWith(":root,")) || /[`$]/.test(css)) {
    throw new Error("Check the theme selectors before syncing");
  }
  return `// Back Office ${commit}, globals.foundation.css and globals.theme.css.
// Refresh with node scripts/sync-app-theme.mjs <checkout> [ref].
export const contextThemes = ${JSON.stringify(names)} as const;
export const themeTokens = \`${css}\n\`;
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(new URL("../src/app-theme.ts", import.meta.url), themeSource(process.argv[2], process.argv[3] ?? "origin/main"));
}
