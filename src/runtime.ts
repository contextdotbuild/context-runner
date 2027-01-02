import { cp } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The installed service outlives the npx cache. Include its runtime validator with the release. */
export async function copyRuntime(destination: string) {
  const folder = dirname(fileURLToPath(import.meta.resolve("zod/package.json")));
  await cp(folder, join(destination, "node_modules", "zod"), {
    recursive: true,
    filter: (path) =>
      path === folder ||
      ["v4", "core", "classic", "locales", "LICENSE", "package.json"].includes(basename(path)) ||
      path.endsWith(".js"),
  });
}
