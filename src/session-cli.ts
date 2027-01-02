import { runTurn, type Outcome } from "./adapters.js";
import { authorize, receipt, SingleTurn, type SessionInput } from "./session.js";
import { RunnerError } from "./protocol.js";

export class CliAdapter extends SingleTurn {
  readonly capabilities = {
    steering: "next_turn",
    structuredQuestions: false,
    permissionRequests: false,
    resume: true,
    load: false,
    fork: false,
    enforcedReadOnly: true,
    enforcedWorkspace: true,
  } as const;

  async run(input: SessionInput) {
    const family = input.kind === "codex" ? "openai" : "anthropic";
    authorize(input, family);
    let result: Outcome | undefined;
    let model: string | undefined;
    await runTurn({
      ...input,
      signal: AbortSignal.any([input.signal, this.stop.signal]),
      session: (id) => {
        input.session(id);
        this.start(input);
      },
      observedModel: (id) => {
        model = id;
      },
      result: (value) => {
        result = value;
      },
    });
    if (!result) throw new RunnerError("The local command returned no result.");
    return { ...result, receipt: receipt(input, "cli", family, model) };
  }
}
