import { constants, closeSync, lstatSync, fstatSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { raise, tiers, type Tier } from "./profile.js";
import { RunnerError } from "./errors.js";

const root = new URL("../craft/", import.meta.url);
type Rule = { id: string; file: string; tier: Tier; summary: string; tokens: number; overridable: boolean };
type Settings = { depth: Tier; criticalPaths: string[]; commands: { mutation?: string }; rules: Record<string, boolean> };
export const manifest: { rules: Rule[]; defaults: Settings } = JSON.parse(readFileSync(new URL("manifest.json", root), "utf8"));
const options = z.strictObject({
  depth: z.enum(tiers).optional(),
  criticalPaths: z.array(z.string().min(1)).optional(),
  commands: z.strictObject({ mutation: z.string().trim().min(1).optional() }).optional(),
  rules: z.record(z.string(), z.boolean()).optional(),
});
const company = options.extend({ locked: z.array(z.string()).optional() });

export function resolveConfig(policy: unknown = {}, project: unknown = {}, task: unknown = {}): Settings {
  const config = structuredClone(manifest.defaults);
  const org = company.parse(policy);
  const locks = new Set(org.locked ?? Object.keys(org.rules ?? {}));
  for (const id of locks) if (!Object.hasOwn(org.rules ?? {}, id)) throw new RunnerError("Missing company rule for lock " + id);
  for (const layer of [org, options.parse(project), options.parse(task)]) {
    for (const [id, value] of Object.entries(layer.rules ?? {})) {
      const rule = manifest.rules.find(r => r.id === id);
      if (!rule || (!value && !rule.overridable) || (locks.has(id) && value !== org.rules?.[id]))
        throw new RunnerError("Unknown, protected or locked rule: " + id);
      config.rules[id] = value;
    }
    config.depth = raise(config.depth, layer.depth ?? "instant");
    config.criticalPaths = [...new Set([...config.criticalPaths, ...layer.criticalPaths ?? []])];
    if (layer.commands?.mutation) {
      if (org.commands?.mutation && layer.commands.mutation !== org.commands.mutation)
        throw new RunnerError("Company mutation command is locked.");
      config.commands.mutation = layer.commands.mutation;
    }
  }
  return config;
}

export function localText(path: string): string | undefined {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 1_048_576) throw new RunnerError("Expected a small regular file: " + path);
    return readFileSync(fd, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  } finally { if (fd !== undefined) closeSync(fd); }
}

export function loadConfig(task: unknown = {}) {
  try {
    const policy = process.env.FACTORY_COMPANY_CONFIG;
    return resolveConfig(policy ? JSON.parse(localText(policy) ?? "") : {}, JSON.parse(localText("factory.json") ?? "{}"), task);
  } catch (error) {
    if (error instanceof RunnerError) throw error;
    throw new RunnerError("Check factory.json, company settings and task options.");
  }
}

export function replaceText(path: string, text: string) {
  const temp = path + "." + randomUUID();
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && !info.isFile()) throw new RunnerError("Expected a regular file: " + path);
  writeFileSync(temp, text, { flag: "wx", mode: info ? info.mode & 0o777 : 0o644 });
  renameSync(temp, path);
}

export function ruleText(id: string) {
  const rule = manifest.rules.find(rule => rule.id === id);
  if (!rule) throw new RunnerError("Unknown playbook. Run factory craft list.");
  return readFileSync(new URL(rule.file, root), "utf8");
}

export function craft(args: string[]) {
  const config = loadConfig();
  const enabled = manifest.rules.filter(r => config.rules[r.id]);
  if (args.length === 1 && args[0] === "list")
    return enabled.map(r => [r.id, r.tier, r.tokens + " tokens", r.summary].join(" | ")).join("\n");
  if (args.length === 2 && args[0] === "show") return ruleText(args[1]);
  if (args.length !== 1 || args[0] !== "sync") throw new RunnerError("Use factory craft list, show <name> or sync.");
  const start = "<!-- factory:craft -->", end = "<!-- /factory:craft -->";
  const index = enabled.map(r => "- factory craft show " + r.id + " | " + r.summary).join("\n");
  const block = [start, index, end].join("\n");
  if (Math.ceil(Buffer.byteLength(block) / 3) > 2500) throw new RunnerError("Craft index too large.");
  const edits = ["AGENTS.md", "CLAUDE.md"].map(path => {
    const text = localText(path) ?? "";
    const from = text.indexOf(start), to = text.indexOf(end);
    if (from === -1 && to === -1) return { path, text: text + (text && !text.endsWith("\n") ? "\n" : "") + block + "\n" };
    if (from < 0 || to < from || from !== text.lastIndexOf(start) || to !== text.lastIndexOf(end))
      throw new RunnerError("Ambiguous craft markers in " + path);
    return { path, text: text.slice(0, from) + block + text.slice(to + end.length) };
  });
  for (const edit of edits) replaceText(edit.path, edit.text);
  return "Updated the craft index in AGENTS.md and CLAUDE.md.";
}
