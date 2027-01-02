import { createPublicKey, createHash, createHmac, timingSafeEqual, verify } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { id } from "./authority.js";
import { RunnerError } from "./protocol.js";
import { missing, privateDirectory, readPrivate, writeAtomic } from "./secrets.js";
import type { SessionStore } from "./session-store.js";
import type { Harness } from "./session.js";

export const instructionContext = z.strictObject({ firmId: id, audienceId: id, role: id });
const scope = instructionContext.extend({ userId: id, softwareTargetId: id });
export type InstructionScope = z.infer<typeof scope>;
function identity(value: InstructionScope) {
  return JSON.stringify(scope.parse({
    firmId: value.firmId, audienceId: value.audienceId, role: value.role,
    userId: value.userId, softwareTargetId: value.softwareTargetId,
  }));
}

export function instructionChunks(content: string) {
  const chunks: string[] = [];
  let chunk = "", bytes = 0;
  for (const char of content) {
    const size = Buffer.byteLength(char);
    if (bytes + size > 8000) {
      chunks.push(chunk);
      chunk = "";
      bytes = 0;
    }
    bytes += size;
    chunk += char;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

export function tokenCount(files: readonly string[]) {
  return files.reduce((sum, file) => sum + Math.ceil(Buffer.byteLength(file) / 3), 0);
}

export async function repositoryTokens(cwd: string) {
  let total = 0;
  async function measure(file: string, directory = false): Promise<void> {
    const info = await lstat(file).catch(error => { if (!missing(error)) throw error; });
    if (!info) return;
    if (directory && info.isDirectory()) {
      for (const entry of await readdir(file, { withFileTypes: true })) {
        if (entry.isDirectory() || entry.isSymbolicLink() || /\.mdc?$/i.test(entry.name))
          await measure(join(file, entry.name), entry.isDirectory());
      }
    } else if (!directory && info.isFile()) total += Math.ceil(info.size / 3);
    else throw new RunnerError("Cannot measure repository instructions.");
  }
  for (const name of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) await measure(join(cwd, name));
  for (const name of [".agents", ".agent", ".gemini"]) {
    const dir = join(cwd, name);
    const info = await lstat(dir).catch(error => { if (!missing(error)) throw error; });
    if (info && !info.isDirectory()) throw new RunnerError("Invalid rules directory.");
    await measure(join(dir, "rules"), true);
  }
  return total;
}
const manifest = scope.strict().extend({
  generation: z.int().nonnegative(),
  sources: z.array(id).min(1).max(1000),
  measuredBytes: z.int().positive(),
  estimatedTokens: z.int().positive().max(14000),
  contentDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
const signed = z.strictObject({ manifest, content: z.string().min(1), signature: z.base64() });
const trust = scope.strict().extend({
  algorithm: z.enum(["ed25519", "hmac-sha256"]),
  key: z.string().min(1),
  minimumGeneration: z.int().nonnegative(),
});
export type InstructionTrust = z.infer<typeof trust>;
export type InstructionBundle = z.infer<typeof signed>;
export function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export function manifestBytes(m: InstructionBundle["manifest"]) {
  return Buffer.from(
    JSON.stringify(
      Object.fromEntries(
        Object.keys(m)
          .sort()
          .map((k) => [k, m[k as keyof typeof m]]),
      ),
    ),
  );
}
export function verifyInstructions(raw: unknown, trusted: InstructionTrust, store?: Pick<SessionStore, "acceptGeneration">,
  expected: InstructionScope = trusted, repoTokens = 0) {
  try {
    const pin = trust.parse(trusted);
    const { manifest: m, content, signature } = signed.parse(raw);
    const bytes = Buffer.byteLength(content);
    if (bytes > 42000) throw new Error();
    const tokens = tokenCount(instructionChunks(content));
    if (
      identity(pin) !== identity(m) || identity(expected) !== identity(m) ||
      m.generation < pin.minimumGeneration ||
      m.contentDigest !== digest(content) ||
      m.measuredBytes !== bytes ||
      tokens !== m.estimatedTokens ||
      !Number.isSafeInteger(repoTokens) || repoTokens < 0 || tokens + repoTokens > 20000 ||
      new Set(m.sources).size !== m.sources.length
    )
      throw new Error();
    const sig = Buffer.from(signature, "base64");
    const payload = manifestBytes(m);
    if (pin.algorithm === "ed25519") {
      if (createPublicKey(pin.key).asymmetricKeyType !== "ed25519" || !verify(null, payload, pin.key, sig)) throw new Error();
    } else {
      const expected = createHmac("sha256", pin.key).update(payload).digest();
      if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) throw new Error();
    }
    store?.acceptGeneration(identity(m), m.generation, digest(payload.toString()));
    return { manifest: m, content, signature };
  } catch {
    throw new RunnerError("Instruction signature, scope, generation or budget is invalid.");
  }
}

export async function readBundle(path: string, trustFile: string, store: Pick<SessionStore, "acceptGeneration">, expected?: InstructionScope, repoTokens = 0) {
  const pin = trust.parse(JSON.parse((await readPrivate(trustFile)) ?? "null"));
  return verifyInstructions(JSON.parse((await readPrivate(path)) ?? "null"), pin, store, expected, repoTokens);
}

/** One discovery path per provider. A new digest gets a fresh home so stale chunks cannot be loaded. */
export async function materializeInstructions(root: string, bundle: InstructionBundle, h: Harness) {
  const { content, manifest: m } = bundle;
  const instructionDigest = digest(JSON.stringify([identity(m), m.contentDigest]));
  const home = join(root, digest(JSON.stringify([instructionDigest, h.id])));
  await privateDirectory(home, true);
  const env: NodeJS.ProcessEnv = {};
  let systemPrompt: string | undefined;
  if (h.adapter === "gateway_http" || (h.adapter === "acp" && h.appendSystemPrompt)) systemPrompt = content;
  else if (h.kind === "codex") {
    env.CODEX_HOME = home;
    await writeAtomic(join(home, "AGENTS.md"), content);
  } else if (h.kind === "claude_code") {
    env.CLAUDE_CONFIG_DIR = home;
    await writeAtomic(join(home, "CLAUDE.md"), content);
  } else if (h.kind === "gemini_acp") {
    env.GEMINI_CLI_HOME = home;
    const folder = join(home, ".gemini");
    await privateDirectory(folder, true);
    const chunks = instructionChunks(content);
    const imports: string[] = [];
    for (const [i, value] of chunks.entries()) {
      await writeAtomic(join(folder, i + ".md"), value);
      imports.push("@./" + i + ".md");
    }
    await writeAtomic(join(folder, "GEMINI.md"), imports.join("\n"));
  } else throw new RunnerError("This provider does not support isolated instructions.");
  return { instructionEnv: env, instructionDigest, systemPrompt };
}
