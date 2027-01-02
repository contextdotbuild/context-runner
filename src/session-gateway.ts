import { randomUUID } from "node:crypto";
import { authorityOf } from "./authority.js";
import { success } from "./adapters.js";
import { bounded, record, RunnerError } from "./protocol.js";
import { authorize, familyOf, receipt, SingleTurn, type Harness, type SessionInput } from "./session.js";

/** No shell, PATH, tool discovery, proxy settings or provider credentials from the host. */
export function gatewayEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env.FACTORY_GATEWAY_TOKEN ? { FACTORY_GATEWAY_TOKEN: env.FACTORY_GATEWAY_TOKEN } : {};
}
export type Budget = { reserve(limit: number): number; settle(reserved: number, spent: number): void };

// Vercel reports decimal dollars, including fractions of a microdollar. Always round the debit up.
function micros(value: unknown) {
  if (typeof value !== "string" || !/^[0-9]{1,10}(?:\.[0-9]{1,30})?$/.test(value)) return;
  const [whole, fraction = ""] = value.split(".");
  return Number(whole) * 1_000_000 + Number(fraction.slice(0, 6).padEnd(6, "0")) + Number(/[1-9]/.test(fraction.slice(6)));
}

function settlement(data: Record<string, unknown>, message: Record<string, unknown>) {
  const gateway = record(record(message.provider_metadata).gateway);
  if (gateway.routing) {
    const route = record(gateway.routing);
    return {
      actualFamily: route.finalProvider,
      actualModel: route.canonicalSlug,
      costMicros: micros(gateway.gatewayCost ?? gateway.cost),
    };
  }
  return record(data.receipt ?? record(data.providerMetadata).gateway ?? data);
}

export class GatewayAdapter extends SingleTurn {
  readonly capabilities = {
    steering: "next_turn",
    structuredQuestions: false,
    permissionRequests: false,
    resume: false,
    load: false,
    fork: false,
    enforcedReadOnly: false,
    enforcedWorkspace: false,
  } as const;
  constructor(
    private harness: Harness,
    private budget?: Budget,
    private env = gatewayEnv(process.env),
    private online = () => true,
  ) {
    super();
  }

  async run(input: SessionInput) {
    const h = this.harness;
    const family = familyOf(h);
    authorize(input, family);
    if (input.readOnly || !input.fullAccess) throw new RunnerError("This gateway cannot enforce a local sandbox.");
    const endpoint = new URL(h.url!);
    if (
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      !(
        endpoint.protocol === "https:" ||
        (endpoint.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname))
      )
    ) {
      throw new RunnerError("Use a secure gateway endpoint.");
    }
    const model = input.startOptions?.model ?? h.model;
    if (!model || !h.model || model !== h.model || family === "unknown")
      throw new RunnerError("A pinned gateway route is required.");
    const id = input.sessionId ?? randomUUID();
    input.session(id);
    this.start(input);
    const messages = [
      ...(input.systemPrompt ? [{ role: "system", content: input.systemPrompt }] : []),
      { role: "user", content: input.prompt },
    ];
    let total = 0;
    let output = "";
    const signal = AbortSignal.any([input.signal, this.stop.signal, AbortSignal.timeout(input.timeoutMs ?? 3_600_000)]);
    for (let step = 0; step < 64; step++) {
      authorize(input, family);
      signal.throwIfAborted();
      if (!this.online()) throw new RunnerError("Gateway spending requires a current online connection.");
      const limit = h.budgetMicros;
      if (!Number.isSafeInteger(limit) || !limit || limit < 0) throw new RunnerError("Coding budget exhausted.");
      const remaining = this.budget ? this.budget.reserve(limit) : limit - total;
      if (remaining <= 0) throw new RunnerError("Coding budget exhausted.");
      // Reserve before sending. An ambiguous network result must not make money available again.
      const policy = authorityOf(input);
      const response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": this.turnId + ":" + step,
          ...(this.env.FACTORY_GATEWAY_TOKEN && { Authorization: "Bearer " + this.env.FACTORY_GATEWAY_TOKEN }),
        },
        body: JSON.stringify({
          model,
          messages,
          stream: false,
          providerOptions: { gateway: { only: [family] } },
          metadata: {
            sessionId: id,
            maxCostMicros: remaining,
            sensitive: policy.sensitive,
            excludedFamilies: policy.excludedFamilies,
          },
        }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new RunnerError(response.status === 402 ? "Coding budget exhausted." : "Gateway refused the turn.");
      }
      const data = record(await response.json());
      const choice = record(Array.isArray(data.choices) ? data.choices[0] : undefined);
      const settled = settlement(data, record(choice.message));
      const { costMicros, actualFamily, actualModel } = settled;
      if (
        typeof costMicros !== "number" ||
        !Number.isSafeInteger(costMicros) ||
        costMicros < 0 ||
        costMicros > remaining ||
        !bounded(actualFamily) ||
        !bounded(actualModel)
      )
        throw new RunnerError("Invalid gateway execution receipt.");
      this.budget?.settle(remaining, costMicros);
      total += costMicros;
      authorize(input, actualFamily);
      if (actualFamily !== family || actualModel !== model) throw new RunnerError("Gateway substituted the pinned route.");
      const text = record(choice.message).content ?? data.output;
      if (typeof text !== "string" || output.length + text.length > 200000) throw new RunnerError("Invalid gateway output.");
      output += text;
      input.output?.(output);
      const execution = receipt(input, "gateway_http", actualFamily, actualModel, total);
      if (choice.finish_reason === "stop" || data.done === true) return { ...success(output), receipt: execution };
      if (total >= limit) return { status: "failed" as const, summary: "Coding budget exhausted.", receipt: execution };
      if (choice.finish_reason !== "length" && data.done !== false) throw new RunnerError("Unsupported gateway response.");
      messages.push({ role: "assistant", content: text }, { role: "user", content: "Continue from the last response." });
    }
    throw new RunnerError("Gateway turn limit reached.");
  }
}
