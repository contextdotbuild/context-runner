import { authorityOf } from "./authority.js";
import { operatorEnv, success } from "./adapters.js";
import { bounded, record, RunnerError } from "./protocol.js";
import { authorize, familyOf, receipt, SingleTurn, type Harness, type SessionCapabilities, type SessionInput } from "./session.js";
import { SessionRpc } from "./session-rpc.js";

export class AcpAdapter extends SingleTurn {
  readonly capabilities: SessionCapabilities = {
    steering: "next_turn",
    structuredQuestions: false,
    permissionRequests: true,
    resume: false,
    load: false,
    fork: false,
    enforcedReadOnly: false,
    enforcedWorkspace: false,
  };
  private rpc?: SessionRpc;
  private id?: string;
  private interrupted?: { text: string; ack: ReturnType<typeof Promise.withResolvers<void>> };
  constructor(private harness: Harness) {
    super();
  }

  override async cancel() {
    if (this.id) this.rpc?.notify("session/cancel", { sessionId: this.id });
    await super.cancel();
  }
  override async steer(text: string, expected?: string) {
    this.match(expected);
    if (this.capabilities.steering === "next_turn") return super.steer(text, expected);
    if (this.interrupted) throw new RunnerError("An interruption is already pending.");
    const ack = Promise.withResolvers<void>();
    this.interrupted = { text, ack };
    this.rpc!.notify("session/cancel", { sessionId: this.id });
    await Promise.race([ack.promise, this.rpc!.closed]);
    return { delivery: "interrupted" as const };
  }

  async run(input: SessionInput) {
    const h = this.harness;
    const family = familyOf(h);
    authorize(input, family);
    if (input.readOnly || !input.fullAccess) throw new RunnerError("This session cannot enforce a local sandbox.");
    let output = "";
    const rpc = (this.rpc = new SessionRpc(async (method, p) => {
      if (method === "session/request_permission") {
        const allowed = this.id && this.id === p.sessionId && (await input.permission?.(method, p));
        const options = Array.isArray(p.options) ? p.options.map(record) : [];
        const choice = options.find((o) => o.kind === (allowed ? "allow_once" : "reject_once"));
        return { outcome: choice ? { outcome: "selected", optionId: choice.optionId } : { outcome: "cancelled" } };
      }
      if (!this.id || p.sessionId !== this.id || method !== "session/update") return;
      const update = record(p.update);
      const content = record(update.content);
      if (update.sessionUpdate === "agent_message_chunk" && content.type === "text" && typeof content.text === "string") {
        output = (output + content.text).slice(-200000);
        input.output?.(output);
      }
    }));
    try {
      await rpc.open(
        {
          command: h.command ?? (h.kind === "gemini_acp" ? "agy" : "claude-agent-acp"),
          args: h.args ?? (h.kind === "gemini_acp" ? ["acp"] : []),
          url: h.url,
          cwd: input.cwd,
          env: operatorEnv(input),
        },
        AbortSignal.any([input.signal, this.stop.signal, AbortSignal.timeout(input.timeoutMs ?? 3_600_000)]),
      );
      const init = await rpc.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
      if (init.protocolVersion !== 1) throw new RunnerError("Unsupported session protocol.");
      const caps = record(init.agentCapabilities);
      this.capabilities.resume = !!record(caps.sessionCapabilities).resume;
      this.capabilities.load = caps.loadSession === true;
      if (this.capabilities.resume || this.capabilities.load) this.capabilities.steering = "interrupt_then_resume";
      const method = !input.sessionId
        ? "session/new"
        : this.capabilities.resume
          ? "session/resume"
          : this.capabilities.load
            ? "session/load"
            : undefined;
      if (!method) throw new RunnerError("This provider cannot reopen a session.");
      const policy = authorityOf(input);
      const metadata = {
        ...(Object.keys(policy).length && { "context.build/executionAuthority": policy }),
        ...(input.systemPrompt && h.appendSystemPrompt && method === "session/new" && { systemPromptAppend: input.systemPrompt }),
      };
      const opened = await rpc.call(method, {
        sessionId: input.sessionId,
        cwd: input.cwd,
        mcpServers: [],
        ...(Object.keys(metadata).length && { _meta: metadata }),
      });
      const meta = record(opened._meta);
      const route = bounded(meta.actualFamily) ? meta.actualFamily : family;
      authorize(input, route);
      if (family !== "unknown" && route !== family) throw new RunnerError("Session substituted the pinned family.");
      const id = opened.sessionId ?? input.sessionId;
      if (!bounded(id) || (input.sessionId && id !== input.sessionId)) throw new RunnerError("Missing or mismatched session.");
      let model = record(opened.models).currentModelId;
      if (input.startOptions?.model && model !== input.startOptions.model) {
        await rpc.call("session/set_model", { sessionId: id, modelId: input.startOptions.model });
        model = input.startOptions.model;
      }
      this.id = id;
      input.session(id);
      let prompt = input.prompt;
      for (;;) {
        authorize(input, family);
        this.start(input);
        const result = await rpc.call("session/prompt", { sessionId: id, prompt: [{ type: "text", text: prompt }] });
        if (this.interrupted) {
          if (result.stopReason !== "cancelled") throw new RunnerError("Provider did not confirm interruption.");
          prompt = this.interrupted.text;
          this.interrupted.ack.resolve();
          this.interrupted = undefined;
          output = "";
          continue;
        }
        if (result.stopReason !== "end_turn") throw new RunnerError("Provider stopped before completing the turn.");
        const meta = record(result._meta);
        const actual = bounded(meta.actualFamily) ? meta.actualFamily : route;
        authorize(input, actual);
        if (route !== "unknown" && actual !== route) throw new RunnerError("Session substituted the pinned family.");
        return {
          ...success(output || undefined),
          receipt: receipt(
            input,
            "acp",
            actual,
            bounded(meta.actualModel) ? meta.actualModel : bounded(model) ? model : undefined,
          ),
        };
      }
    } finally {
      rpc.close();
      this.turnId = undefined;
    }
  }
}
