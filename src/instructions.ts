import { createPublicKey, createHash, createHmac, timingSafeEqual, verify } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { id } from "./authority.js";
import { RunnerError } from "./protocol.js";
import { privateDirectory, readPrivate, writeAtomic } from "./secrets.js";
import type { SessionStore } from "./session-store.js";
import type { Harness } from "./session.js";

const scope = z.object({ firmId: id, audienceId: id, targetId: id });
const manifest = scope.strict().extend({
  generation: z.int().nonnegative(),
  sources: z.array(id).min(1).max(1000),
  measuredBytes: z.int().positive(),
  estimatedTokens: z.int().positive().max(20000),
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
export function verifyInstructions(raw: unknown, trusted: InstructionTrust, store?: Pick<SessionStore, "acceptGeneration">) {
  try {
    const pin = trust.parse(trusted);
    const { manifest: m, content, signature } = signed.parse(raw);
    const bytes = Buffer.byteLength(content);
    if (
      pin.firmId !== m.firmId ||
      pin.audienceId !== m.audienceId ||
      pin.targetId !== m.targetId ||
      m.generation < pin.minimumGeneration ||
      m.contentDigest !== digest(content) ||
      m.measuredBytes !== bytes ||
      Math.ceil(bytes / 4) > 20000 ||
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
    store?.acceptGeneration(JSON.stringify([m.firmId, m.audienceId, m.targetId]), m.generation, digest(payload.toString()));
    return { manifest: m, content, signature };
  } catch {
    throw new RunnerError("Instruction signature, scope, generation or budget is invalid.");
  }
}

export async function readBundle(path: string, trustFile: string, store: Pick<SessionStore, "acceptGeneration">, target?: string) {
  const pin = trust.parse(JSON.parse((await readPrivate(trustFile)) ?? "null"));
  if (target !== undefined && target !== pin.targetId) throw new RunnerError("Instruction target mismatch.");
  return verifyInstructions(JSON.parse((await readPrivate(path)) ?? "null"), pin, store);
}

/** One discovery path per provider. A new digest gets a fresh home so stale chunks cannot be loaded. */
export async function materializeInstructions(root: string, bundle: InstructionBundle, h: Harness) {
  const { content, manifest: m } = bundle;
  const home = join(root, digest(JSON.stringify([m.firmId, m.audienceId, m.targetId, h.id, m.contentDigest])));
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
    const chunks: string[] = [];
    let chunk = "";
    let bytes = 0;
    for (const char of content) {
      const size = Buffer.byteLength(char);
      if (bytes + size > 8192) {
        chunks.push(chunk);
        chunk = "";
        bytes = 0;
      }
      bytes += size;
      chunk += char;
    }
    chunks.push(chunk);
    const imports: string[] = [];
    for (const [i, value] of chunks.entries()) {
      await writeAtomic(join(folder, i + ".md"), value);
      imports.push("@./" + i + ".md");
    }
    await writeAtomic(join(folder, "GEMINI.md"), imports.join("\n"));
  } else throw new RunnerError("This provider does not support isolated instructions.");
  return { instructionEnv: env, instructionDigest: m.contentDigest, systemPrompt };
}
