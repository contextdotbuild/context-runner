import type { ReadResult } from "./controls.js";
import { refresh, request, responseJson, type Connection, type Fetch } from "./oauth.js";
import { bounded, parseSync, record, RunnerError, type Report, type Sync } from "./protocol.js";

// Only pre-execution schema refusals are safe to retry without the advertisement.
class RunnerInputInvalid extends RunnerError {}
/** Context refused a request over its size limit before reading it. */
class ReportTooLarge extends RunnerError {}

const tooLargeLine = "The full report was too large to attach.";
const summaryLimit = 7_500;

/** The summary with one line saying the whole report could not go with it, within Context's summary limit. */
function noteTooLarge(summary = "") {
  const ending = (summary ? "\n\n" : "") + tooLargeLine;
  let kept = summary.slice(0, Math.max(0, summaryLimit - ending.length));
  if (/[\ud800-\udbff]$/.test(kept)) kept = kept.slice(0, -1);
  return kept.trimEnd() + ending;
}

const supportedVersions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const terminalReports = new Set([
  "runner_task_unavailable", "runner_report_unavailable", "runner_access_withdrawn",
  "runner_command_required", "runner_version_unsupported", "runner_tool_unavailable",
  "runner_huddle_unavailable", "runner_task_status_invalid", "runner_report_conflict", "runner_input_invalid",
]);
const terminalMessages = new Set([
  "Only an approved follow-up can reopen a finished coding task.",
  "Context no longer accepts updates for this coding task.",
  "Report a task or claimed command belonging to this runner.",
  "The original conversation is no longer available to this runner.",
  "Report the status after the runner picked up the task.",
]);
const accessErrors = new Set(["runner_disconnected", "outside_assistants_disabled", "invalid_token"]);

function retryDelay(value: string | null) {
  if (!value) return undefined;
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

async function reply(response: Response, id: number): Promise<unknown> {
  if (!response.headers.get("content-type")?.includes("text/event-stream")) return responseJson(response);
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  if (!reader) throw new RunnerError("Context returned an empty MCP stream.");
  let pending = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new RunnerError("Context closed the MCP stream before replying.");
      pending += value;
      if (pending.length > 4_194_304) throw new RunnerError("Context MCP stream exceeded the response limit.");
      const messages = pending.split(/\r?\n\r?\n/);
      pending = messages.pop() ?? "";
      for (const message of messages) {
        const data = message.split(/\r?\n/).filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        const parsed = decode(data);
        if (record(parsed).id === id) return parsed;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function decode(value: unknown): unknown {
  if (typeof value !== "string") return undefined;
  try { return JSON.parse(value); } catch { return undefined; }
}

export class McpClient {
  private session: string | null = null;
  private protocol?: string;
  private id = 0;
  private pendingRotation?: Connection;
  private legacyRunOptionsMode?: "original" | "none";
  private retryRunOptionsAt = 0;
  private retryFullReportAt = 0;
  private retryIdentityAt = 0;

  constructor(
    private fetcher: Fetch,
    private connection: Connection,
    private save: (connection: Connection) => Promise<void>,
  ) {}

  private async persistRotation() {
    if (!this.pendingRotation) return;
    await this.save(this.pendingRotation);
    this.connection = this.pendingRotation;
    this.pendingRotation = undefined;
  }

  private async post(body: object, signal: AbortSignal) {
    await this.persistRotation();
    const send = () => request(this.fetcher, this.connection.runnerUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.connection.tokens.access_token}`,
        "content-type": "application/json", accept: "application/json, text/event-stream",
        ...(this.session ? { "mcp-session-id": this.session } : {}),
        ...(this.protocol ? { "mcp-protocol-version": this.protocol } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    }, signal);
    let response = await send();
    if (response.status === 401) {
      await response.body?.cancel();
      this.pendingRotation = await refresh(this.fetcher, this.connection, signal).catch(error => {
        if (error instanceof RunnerError && error.definitive) throw new AccessWithdrawn(error.message);
        throw error;
      });
      await this.persistRotation();
      response = await send();
    }
    return response;
  }

  private async rpc(method: string, params: object, signal: AbortSignal, report = false, retry = true): Promise<unknown> {
    const id = ++this.id;
    const response = await this.post({ id, method, params }, signal);
    if (response.status === 404 && this.session && retry) {
      await response.body?.cancel();
      this.session = null;
      this.protocol = undefined;
      this.legacyRunOptionsMode = undefined;
      this.retryRunOptionsAt = 0;
      this.retryIdentityAt = 0;
      await this.initialize(signal);
      return this.rpc(method, params, signal, report, false);
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        throw new AccessWithdrawn("Context no longer authorizes this runner.");
      }
      if (report && response.status === 413) throw new ReportTooLarge("Context MCP request failed (HTTP 413).", true);
      const definitive = report && [400, 404, 405, 406, 409, 410, 412, 413, 415, 422].includes(response.status);
      throw new RunnerError(`Context MCP request failed (HTTP ${response.status}).`,
        definitive, retryDelay(response.headers.get("retry-after")));
    }
    if (method === "initialize") this.session = response.headers.get("mcp-session-id");
    const payload = record(await reply(response, id));
    if (payload.jsonrpc !== "2.0" || payload.id !== id) throw new RunnerError("Context returned an invalid MCP response.");
    if (payload.error) {
      const { code } = record(payload.error);
      if (method === "tools/call" && "name" in params && params.name === "coding_runner_sync" && code === -32602) {
        throw new RunnerInputInvalid("Context rejected the runner request.");
      }
      if (report && code === -32602) throw new RunnerInputInvalid("Context declined this coding update.", true);
      throw new RunnerError("Context rejected the MCP request.", report && [-32600, -32601, -32602].includes(Number(code)));
    }
    return payload.result;
  }

  private async initialize(signal: AbortSignal) {
    try {
      const { protocolVersion } = record(await this.rpc("initialize", {
        protocolVersion: supportedVersions[0], capabilities: {}, clientInfo: { name: "Context Runner", version: "1" },
      }, signal, false, false));
      if (typeof protocolVersion !== "string" || !supportedVersions.includes(protocolVersion)) {
        throw new RunnerError("Context did not negotiate a supported MCP version.");
      }
      this.protocol = protocolVersion;
      const response = await this.post({ method: "notifications/initialized" }, signal);
      await response.body?.cancel();
      if (!response.ok) throw new RunnerError("Context did not accept MCP initialization.");
    } catch (error) {
      this.session = null;
      this.protocol = undefined;
      throw error;
    }
  }

  private async tool(name: string, args: object, signal: AbortSignal) {
    if (!this.protocol) await this.initialize(signal);
    const result = record(await this.rpc("tools/call", { name, arguments: args }, signal, name === "coding_runner_report"));
    const content = Array.isArray(result.content) ? result.content.map(record) : [];
    const detail = content.find(item => item.type === "text")?.text;
    if (result.isError === true) {
      const { code } = record(result.structuredContent);
      if (name === "coding_runner_sync" && code === "runner_input_invalid") {
        throw new RunnerInputInvalid("Context rejected the runner request.");
      }
      const stopped = typeof code === "string" && accessErrors.has(code);
      const terminal = name === "coding_runner_report" && (typeof code === "string"
        ? terminalReports.has(code) : typeof detail === "string" && terminalMessages.has(detail));
      if (name === "coding_runner_report" && code === "runner_input_invalid") {
        throw new RunnerInputInvalid("Context declined this coding update.", true);
      }
      if (code === "runner_access_withdrawn" && name === "coding_runner_report") {
        throw new TargetWithdrawn("Context withdrew access to this coding update.", true);
      }
      const error = new RunnerError(stopped ? "Context no longer authorizes this runner." :
        terminal ? "Context declined this coding update." : "Context rejected the runner request.", stopped || terminal);
      if (stopped) throw new AccessWithdrawn(error.message);
      throw error;
    }
    return result.structuredContent ?? decode(detail);
  }

  async sync(input: Sync, signal: AbortSignal) {
    const { runnerVersion, abilities, ...plain } = input;
    if ((runnerVersion !== undefined || abilities !== undefined) && Date.now() >= this.retryIdentityAt) {
      try {
        return parseSync(await this.tool("coding_runner_sync", input, signal), input.claimLimit);
      } catch (error) {
        // A Context from before runner versions refuses both fields. Keep checking in without them, and offer them again later.
        if (!(error instanceof RunnerInputInvalid)) throw error;
        this.retryIdentityAt = Date.now() + 30 * 60_000;
      }
    }
    return this.syncRunOptions(plain, signal);
  }

  private async syncRunOptions(input: Sync, signal: AbortSignal) {
    const { runOptions, ...legacy } = input;
    const call = async (args: Sync) => parseSync(await this.tool("coding_runner_sync", args, signal), args.claimLimit);
    if (!runOptions) return call(legacy);
    const { supportsModel, ...originalOptions } = runOptions;
    const original = { ...legacy, runOptions: originalOptions };
    if (Date.now() < this.retryRunOptionsAt) {
      return call(this.legacyRunOptionsMode === "original" ? original : legacy);
    }
    try {
      return await call(input);
    } catch (error) {
      if (!(error instanceof RunnerInputInvalid)) throw error;
    }
    if (supportsModel !== undefined) {
      try {
        const result = await call(original);
        this.legacyRunOptionsMode = "original";
        this.retryRunOptionsAt = Date.now() + 5 * 60_000;
        return result;
      } catch (error) {
        if (!(error instanceof RunnerInputInvalid)) throw error;
      }
    }
    const result = await call(legacy);
    this.legacyRunOptionsMode = "none";
    this.retryRunOptionsAt = Date.now() + 5 * 60_000;
    return result;
  }

  async sendReadResult(input: ReadResult, signal: AbortSignal) {
    const receipt = record(await this.tool("coding_runner_read_result",input,signal));
    if (receipt.contractVersion !== 1 || receipt.requestId !== input.requestId) throw new RunnerError("Mismatched read receipt.");
  }

  async report(input: Report, signal: AbortSignal) {
    // Execution evidence stays in the journal. The v1 report schema is strict.
    const { receipt: _execution, delivery: _delivery, ...wire } = input;
    const { fullReport, ...summary } = wire;
    const send = async (report: Report) => {
      try { return record(await this.tool("coding_runner_report", report, signal)); }
      catch (error) {
        if (!(error instanceof RunnerInputInvalid) || !report.turnId || report.pendingInteraction) throw error;
        const { turnId: _turn, ...legacy } = report;
        return record(await this.tool("coding_runner_report",legacy,signal));
      }
    };
    let receipt: Record<string, unknown>;
    if (fullReport === undefined || Date.now() < this.retryFullReportAt) receipt = await send(summary);
    else {
      try {
        receipt = await send(wire);
      } catch (error) {
        if (error instanceof ReportTooLarge) {
          // Context's request limit is in bytes, which an encoded 200,000-character report can pass. Send the summary alone.
          receipt = await send({ ...summary, summary: noteTooLarge(summary.summary) });
        } else {
          // A Context that does not take the whole report yet still receives the cut summary.
          if (!(error instanceof RunnerInputInvalid)) throw error;
          this.retryFullReportAt = Date.now() + 30 * 60_000;
          receipt = await send(summary);
        }
      }
    }
    if (receipt.contractVersion !== 1 || (input.taskId !== undefined && !bounded(receipt.taskId)) || receipt.taskId !== input.taskId) {
      throw new RunnerError("Context returned a mismatched coding report receipt.");
    }
  }
}

export class AccessWithdrawn extends RunnerError {
  constructor(message: string) { super(message, true); }
}

export class TargetWithdrawn extends RunnerError {}
