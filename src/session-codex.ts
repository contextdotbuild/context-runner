import { randomUUID } from "node:crypto";
import { z } from "zod";
import { codexMcpServers, launchArgs, operatorEnv, success } from "./adapters.js";
import type { Answer } from "./controls.js";
import { bounded, record, RunnerError } from "./protocol.js";
import { authorize, receipt, SingleTurn, type SessionInput } from "./session.js";
import { SessionRpc } from "./session-rpc.js";

const textInput = (text: string) => [{ type: "text", text, text_elements: [] }];
const questions = z
  .array(
    z.object({
      id: z.string().min(1).max(256),
      header: z.string().max(120).optional(),
      question: z.string().min(1).max(1000),
      isOther: z.boolean().optional(),
      isSecret: z.literal(false).optional(),
      options: z
        .array(z.object({ label: z.string().min(1).max(200), description: z.string().max(500).optional() }))
        .max(12)
        .nullish(),
    }),
  )
  .min(1)
  .max(10);

export class CodexAppServerAdapter extends SingleTurn {
  readonly capabilities = {
    steering: "inject",
    structuredQuestions: true,
    permissionRequests: true,
    resume: true,
    load: false,
    fork: false,
    enforcedReadOnly: true,
    enforcedWorkspace: true,
  } as const;
  private rpc?: SessionRpc;
  private thread?: string;
  private pending?: { id: string; resolve: (answer: Answer) => void; questions: z.infer<typeof questions> };

  override answer(id: string, answer: Answer) {
    const pending = this.pending;
    if (
      !pending ||
      id !== pending.id ||
      answer.kind !== "user_question" ||
      answer.answers.length !== pending.questions.length ||
      pending.questions.some((q) => {
        const a = answer.answers.find((v) => v.questionId === q.id);
        return (
          !a ||
          (!q.isOther && q.options?.length && a.text) ||
          a.selectedLabels?.some((label) => !q.options?.some((o) => o.label === label))
        );
      })
    )
      throw new RunnerError("Answer does not match the active question.");
    this.pending = undefined;
    pending.resolve(answer);
  }
  override async steer(text: string, expected?: string) {
    this.match(expected);
    const result = await this.rpc!.call("turn/steer", {
      threadId: this.thread,
      expectedTurnId: this.turnId,
      input: textInput(text),
    });
    if (result.turnId !== this.turnId) throw new RunnerError("Steering was not confirmed for this turn.");
    return { delivery: "injected" as const };
  }
  override async cancel() {
    if (this.thread && this.turnId) await this.rpc?.call("turn/interrupt", { threadId: this.thread, turnId: this.turnId });
    await super.cancel();
  }

  async run(input: SessionInput) {
    authorize(input, "openai");
    const done = Promise.withResolvers<void>();
    let output = "";
    const rpc: SessionRpc = (this.rpc = new SessionRpc(async (method, p) => {
      if (p.threadId !== this.thread || !this.thread || (p.turnId && this.turnId && p.turnId !== this.turnId)) return;
      if (method === "turn/started" && !this.turnId && bounded(record(p.turn).id)) this.start(input, record(p.turn).id as string);
      if (method === "item/agentMessage/delta" && typeof p.delta === "string") {
        output = (output + p.delta).slice(-200000);
        input.output?.(output);
      }
      if (method === "item/completed") {
        const item = record(p.item);
        if (item.type === "agentMessage" && typeof item.text === "string") {
          output = item.text.slice(-200000);
          input.output?.(output);
        }
      }
      if (method === "thread/compacted" || (method === "item/completed" && record(p.item).type === "contextCompaction")) {
        const checkpoint = input.checkpoint?.();
        if (checkpoint && this.turnId) await this.steer(checkpoint, this.turnId);
      }
      if (method === "turn/completed") {
        const turn = record(p.turn);
        if (turn.id !== this.turnId && this.turnId) return;
        if (turn.status === "completed") done.resolve();
        else done.reject(new RunnerError("The provider did not complete the turn."));
      }
      if (method === "item/tool/requestUserInput") {
        const qs = questions.safeParse(p.questions);
        if (this.pending || !qs.success || !input.interaction) return { answers: {} };
        const id = randomUUID();
        const pending = Promise.withResolvers<Answer>();
        this.pending = { id, resolve: pending.resolve, questions: qs.data };
        input.interaction({
          interactionId: id,
          turnId: this.turnId,
          kind: "user_question",
          answerableFromContext: true,
          questions: qs.data.map((q) => ({
            questionId: q.id,
            header: q.header || undefined,
            prompt: q.question,
            allowFreeText: q.isOther,
            options: q.options ?? undefined,
          })),
        });
        const answer = await Promise.race([pending.promise, rpc.closed]);
        input.interaction();
        return {
          answers:
            answer.kind === "user_question"
              ? Object.fromEntries(
                  answer.answers.map((a) => [
                    a.questionId,
                    { answers: [...(a.selectedLabels ?? []), ...(a.text ? [a.text] : [])] },
                  ]),
                )
              : {},
        };
      }
      if (
        ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval"].includes(
          method,
        )
      ) {
        const allowed = !input.readOnly && (await input.permission?.(method, p)) === true;
        return method === "item/permissions/requestApproval"
          ? { permissions: allowed ? p.permissions : {}, scope: "turn" }
          : { decision: allowed ? "accept" : "decline" };
      }
    }));
    done.promise.catch(() => {});
    const signal = AbortSignal.any([input.signal, this.stop.signal, AbortSignal.timeout(input.timeoutMs ?? 3_600_000)]);
    const servers = input.readOnly ? await codexMcpServers(input.binary, input.cwd, input.path, signal) : [];
    const flags = launchArgs(
      "codex",
      input.cwd,
      undefined,
      input.fullAccess,
      input.stateRoot,
      {},
      input.gitDirs,
      input.readOnly,
      servers,
    ).args;
    const config = flags.flatMap((flag, i) => (flag === "-c" ? [flag, flags[i + 1]] : []));
    try {
      await rpc.open({ command: input.binary, args: [...config, "app-server"], cwd: input.cwd, env: operatorEnv(input) }, signal);
      await rpc.call("initialize", {
        clientInfo: { name: "context_factory", version: "1" },
        capabilities: { experimentalApi: true },
      });
      rpc.notify("initialized");
      const opts = input.startOptions;
      const opened = await rpc.call(input.sessionId ? "thread/resume" : "thread/start", {
        threadId: input.sessionId,
        cwd: input.cwd,
        model: opts?.model,
        serviceTier: opts?.serviceTier,
        modelProvider: "openai",
        approvalPolicy: input.permission && !input.readOnly ? "on-request" : "never",
        ...(input.fullAccess && !input.readOnly && { sandbox: "danger-full-access" }),
      });
      const id = record(opened.thread).id;
      if (
        !bounded(id) ||
        (input.sessionId && input.sessionId !== id) ||
        opened.modelProvider !== "openai" ||
        !bounded(opened.model)
      )
        throw new RunnerError("Provider did not confirm the requested session.");
      const sandbox = record(opened.sandbox);
      if (
        input.readOnly
          ? sandbox.type !== "readOnly" || sandbox.networkAccess !== false
          : !input.fullAccess && sandbox.type !== "workspaceWrite"
      )
        throw new RunnerError("Provider did not enforce the requested sandbox.");
      this.thread = id;
      input.session(id);
      authorize(input, "openai");
      const started = await rpc.call("turn/start", { threadId: id, input: textInput(input.prompt), effort: opts?.reasoningLevel });
      const turn = record(started.turn).id;
      if (!bounded(turn) || (this.turnId && this.turnId !== turn)) throw new RunnerError("Missing or mismatched turn.");
      if (!this.turnId) this.start(input, turn);
      await Promise.race([done.promise, rpc.closed]);
      return { ...success(output || undefined), receipt: receipt(input, "codex_app_server", "openai", opened.model) };
    } finally {
      rpc.close();
      this.pending = undefined;
      this.turnId = undefined;
    }
  }
}
