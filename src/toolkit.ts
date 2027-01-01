import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const toolkit = {
  gh: "--version", asc: "--version", wrangler: "--version", vercel: "--version", flyctl: "version",
  stripe: "version", supabase: "--version", gcloud: "--version", aws: "--version", playwright: "--version",
} as const;
type Tool = keyof typeof toolkit;
export type Installed = { name: Tool; version: string | null };

// Only a numeric version can leave the probe. Discard banners, paths, diagnostics,
// suffixes and all other output, even on a successful exit.
function version(name: Tool, output: string) {
  const prefix = { aws: "aws-cli/", gcloud: "Google Cloud SDK ", playwright: "Version ", vercel: "Vercel CLI " };
  const line = output.trim().split(/[\r\n]/, 1)[0];
  const labels = ["", name + " ", name + " version ", ...(name in prefix ? [prefix[name as keyof typeof prefix]] : [])];
  for (const label of labels) {
    if (!line.startsWith(label)) continue;
    const match = /^v?(\d{1,6}\.\d{1,6}(?:\.\d{1,6})?)(?=$|\s|[-+])/i.exec(line.slice(label.length));
    if (match) return match[1];
  }
  return null;
}

export async function probeToolkit(path: string, signal?: AbortSignal): Promise<Installed[]> {
  const directories = [...new Set(path.split(delimiter).filter(isAbsolute))];
  const found = await Promise.all((Object.keys(toolkit) as Tool[]).map(async name => {
    for (const dir of directories) {
      const file = join(dir, name);
      if (!await access(file, constants.X_OK).then(async () => (await stat(file)).isFile()).catch(() => false)) continue;
      try {
        const { stdout, stderr } = await run(file, [toolkit[name]], {
          cwd: "/", env: { PATH: directories.join(delimiter), HOME: "/", CI: "1", NO_COLOR: "1" },
          timeout: 2500, killSignal: "SIGKILL", maxBuffer: 16384, signal,
        });
        return { name, version: version(name, stdout) ?? version(name, stderr) };
      } catch { return; }
    }
  }));
  return found.filter((item): item is Installed => !!item);
}
