import { z } from "zod";
import { id } from "./authority.js";
export const controls = ["live_read", "steer", "interactions", "lifecycle", "queue_control", "settings_update"] as const;
const option = z.string().regex(/^[A-Za-z0-9._:/@-]{1,120}$/u);
const reasoning = z.enum(["low", "medium", "high", "xhigh"]);
const epoch = z.int().nonnegative();
export const settings = z
  .strictObject({
    provider: option.nullish(),
    model: option.nullish(),
    reasoningLevel: reasoning.nullish(),
    serviceTier: option.nullish(),
    priorityChain: z
      .array(
        z.strictObject({
          providerFamily: id,
          modelFamily: id,
          reasoningLevel: reasoning.optional(),
          serviceTier: option.optional(),
        }),
      )
      .max(16)
      .nullish(),
  })
  .refine((v) => Object.keys(v).length > 0);
export type Settings = z.infer<typeof settings>;
const response = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("user_question"),
    answers: z
      .array(
        z
          .strictObject({
            questionId: id,
            selectedLabels: z.array(z.string().min(1).max(200)).max(12).optional(),
            text: z.string().min(1).max(2000).optional(),
          })
          .refine((v) => v.text || v.selectedLabels?.length),
      )
      .min(1)
      .max(10),
  }),
  z.strictObject({ kind: z.literal("plan_confirmation"), decision: z.enum(["approve", "reject"]) }),
]);
export type Answer = z.infer<typeof response>;
export type Interaction = {
  interactionId: string;
  turnId?: string;
  kind: "user_question" | "plan_confirmation" | "approval";
  answerableFromContext: boolean;
  summary?: string;
  questions?: {
    questionId: string;
    prompt: string;
    header?: string;
    allowFreeText?: boolean;
    options?: { label: string; description?: string }[];
  }[];
};
export const threadCommand = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("cancel"), createdAt: epoch.optional() }),
  z.object({
    kind: z.literal("message"),
    delivery: z.enum(["auto", "steer", "queue"]).optional(),
    sendAt: epoch.optional(),
    compactFirst: z.boolean().optional(),
  }),
  z.object({ kind: z.literal("answer_interaction"), interactionId: id, interactionResponse: response }),
  z.object({
    kind: z.literal("control"),
    action: z.enum([
      "retry",
      "compact",
      "clear_context",
      "cancel_plan",
      "archive",
      "unarchive",
      "restore_environment",
      "update",
      "queue_edit",
      "queue_delete",
      "queue_send_now",
      "stop",
      "resume",
      "clear",
    ]),
    createdAt: epoch.optional(),
    controlParams: z
      .strictObject({
        queuedMessageId: id.optional(),
        newText: z.string().trim().min(1).max(8000).optional(),
        sendAt: epoch.nullish(),
        title: id.optional(),
        pinned: z.boolean().optional(),
        cascadeChildren: z.boolean().optional(),
        providerId: option.optional(),
        model: option.optional(),
        reasoningLevel: reasoning.optional(),
        serviceTier: option.optional(),
      })
      .optional(),
  }),
]);
export const readRequest = z
  .object({
    requestId: id,
    kind: z.enum(["search", "inspect"]),
    query: z.string().max(256).optional(),
    targetIds: z.array(id).max(100).optional(),
    includeArchived: z.boolean().optional(),
    includeFailed: z.boolean().optional(),
    limit: z.int().min(1).max(50).optional(),
    cursor: id.optional(),
    externalThreadId: id.optional(),
    targetId: id.optional(),
    sections: z
      .array(
        z.enum([
          "summary",
          "output",
          "outline",
          "timeline",
          "interactions",
          "queue",
          "descendants",
          "status",
          "diff",
          "terminals",
          "context",
        ]),
      )
      .max(11)
      .optional(),
    diffPath: z.string().min(1).max(1024).optional(),
    timelineCursor: id.optional(),
    maxBytes: z.int().min(1024).max(48000).optional(),
  })
  .refine((v) => v.kind === "search" || v.externalThreadId);
export type ReadRequest = z.infer<typeof readRequest>;
export type ReadResult = {
  contractVersion: 1;
  requestId: string;
  ok: boolean;
  result?: object;
  errorCode?: string;
  errorMessage?: string;
};
