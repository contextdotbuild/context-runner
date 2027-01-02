import { checkAuthority, type Authority } from "./authority.js";
import type { Settings } from "./controls.js";
import { RunnerError, type StartOptions, type RunnerKind } from "./protocol.js";
import { familyOf, harnessSchema, type Harness } from "./session.js";
import type { Config } from "./state.js";

export function legacy(kind: RunnerKind): Harness {
  return { kind, id: kind, adapter: "cli" };
}
export function registration(value: string): Harness {
  if (value === "codex" || value === "claude_code") return legacy(value);
  if (value === "codex_app_server") return { id: "codex", kind: "codex", adapter: value };
  if (value === "gemini_acp" || value === "claude-agent-acp") {
    const kind = value === "gemini_acp" ? value : "claude_code";
    return { id: kind, kind, adapter: "acp" };
  }
  if (value.startsWith("acp:")) return harnessSchema.parse({ id: "acp", kind: "acp", adapter: "acp", command: value.slice(4) });
  return harnessSchema.parse(JSON.parse(value));
}
export function inventory(config: Config): Harness[] {
  const result = config.harnesses ?? [legacy(config.kind)];
  if (!result.length || new Set(result.map((h) => h.id)).size !== result.length)
    throw new RunnerError("Invalid harness inventory.");
  return result;
}
export function resolveHarness(config: Config, provider?: string) {
  const list = inventory(config);
  const h = provider ? list.find((h) => h.id === provider) : list[0];
  if (!h) throw new RunnerError("This provider is not registered.");
  return h;
}
export function defaults(config: Config, settings: Settings = {}, policy: Authority = {}): StartOptions {
  const primary = settings.priorityChain?.[0];
  const find = (family: string) => inventory(config).find((h) => familyOf(h) === family);
  for (const entry of settings.priorityChain ?? []) {
    if (!find(entry.providerFamily)) throw new RunnerError("Unregistered fallback family.");
    checkAuthority({ sensitive: policy.sensitive, excludedFamilies: policy.excludedFamilies }, entry.providerFamily);
  }
  const providerId = settings.provider ?? (primary && find(primary.providerFamily)?.id);
  if (providerId) resolveHarness(config, providerId);
  return {
    providerId,
    model: settings.model ?? primary?.modelFamily,
    serviceTier: settings.serviceTier ?? primary?.serviceTier,
    reasoningLevel: settings.reasoningLevel ?? primary?.reasoningLevel,
  };
}
