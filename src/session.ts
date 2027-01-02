import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { authorityOf, checkAuthority, type Authority } from "./authority.js";
import type { Outcome, TurnOptions } from "./adapters.js";
import type { Answer, Interaction } from "./controls.js";
import { RunnerError } from "./protocol.js";

export type SessionCapabilities = {
  steering: "inject" | "interrupt_then_resume" | "next_turn";
  structuredQuestions: boolean;
  permissionRequests: boolean;
  resume: boolean;
  load: boolean;
  fork: boolean;
  enforcedReadOnly: boolean;
  enforcedWorkspace: boolean;
};
export type ExecutionReceipt = {
  actualAdapter: "codex_app_server" | "acp" | "gateway_http" | "cli";
  adapterVersion: string;
  actualFamily: string;
  actualModel: string;
  effectivePolicyDigest: string;
  costMicros?: number;
};
export type Delivery = { delivery: "injected" | "queued" | "interrupted" };
export type SessionResult = Outcome & { receipt: ExecutionReceipt };
export type SessionInput = Omit<TurnOptions, "result"> &
  Authority & {
    turn?: (turnId: string) => void;
    interaction?: (pending?: Interaction) => void;
    permission?: (method: string, params: Record<string, unknown>) => Promise<boolean>;
    output?: (text: string) => void;
    checkpoint?: () => string;
    instructionDigest?: string;
    systemPrompt?: string;
  };
export interface FactorySession {
  readonly capabilities: SessionCapabilities;
  run(input: SessionInput): Promise<SessionResult>;
  steer(text: string, expectedTurnId?: string): Promise<Delivery>;
  answer(interactionId: string, response: Answer): void;
  cancel(): Promise<void>;
}
const name = z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/);
export const harnessSchema = z
  .strictObject({
    id: name,
    kind: z.enum(["codex", "claude_code", "gemini_acp", "gateway_http", "acp"]),
    adapter: z.enum(["cli", "codex_app_server", "acp", "gateway_http"]),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    url: z.url().optional(),
    family: name.optional(),
    model: z.string().min(1).optional(),
    budgetMicros: z.int().nonnegative().optional(),
    appendSystemPrompt: z.boolean().optional(),
  })
  .refine((h) => {
    if (h.kind === "codex") return h.adapter === "cli" || h.adapter === "codex_app_server";
    if (h.kind === "claude_code") return h.adapter === "cli" || h.adapter === "acp";
    if (h.kind === "gateway_http") return h.adapter === "gateway_http" && h.url && h.family && h.budgetMicros !== undefined;
    return h.adapter === "acp" && (h.kind === "gemini_acp" || h.command || h.url);
  });
export type Harness = z.infer<typeof harnessSchema>;
export function familyOf(h: Harness) {
  return (
    ({ codex: "openai", claude_code: "anthropic", gemini_acp: "google", gateway_http: h.family, acp: h.family } as const)[h.kind] ??
    "unknown"
  );
}
export function authorize(input: SessionInput, family: string) {
  input.signal.throwIfAborted();
  checkAuthority(input, family, input.currentGrant?.());
}
export function receipt(
  input: SessionInput,
  actualAdapter: ExecutionReceipt["actualAdapter"],
  actualFamily: string,
  actualModel = "unknown",
  costMicros?: number,
): ExecutionReceipt {
  authorize(input, actualFamily);
  const policy = {
    ...authorityOf(input),
    actualAdapter,
    actualFamily,
    actualModel,
    readOnly: !!input.readOnly,
    fullAccess: input.fullAccess,
    cwd: input.cwd,
    executionMode: input.executionMode,
    buildDepth: input.buildDepth,
    instructionDigest: input.instructionDigest,
  };
  return {
    actualAdapter,
    adapterVersion: "1",
    actualFamily,
    actualModel,
    effectivePolicyDigest: createHash("sha256").update(JSON.stringify(policy)).digest("hex"),
    ...(costMicros !== undefined && { costMicros }),
  };
}

export abstract class SingleTurn implements FactorySession {
  abstract readonly capabilities: SessionCapabilities;
  abstract run(input: SessionInput): Promise<SessionResult>;
  protected stop = new AbortController();
  protected turnId?: string;
  protected start(input: SessionInput, id = randomUUID() as string) {
    this.turnId = id;
    input.turn?.(id);
  }
  protected match(expected?: string) {
    if (!this.turnId || (expected && expected !== this.turnId)) throw new RunnerError("The active turn changed.");
  }
  async steer(_text: string, expected?: string): Promise<Delivery> {
    this.match(expected);
    return { delivery: "queued" };
  }
  answer(_id: string, _response: Answer) {
    throw new RunnerError("No matching question is open.");
  }
  async cancel() {
    this.stop.abort();
  }
}
