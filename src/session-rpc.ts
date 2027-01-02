import { spawn } from "node:child_process";
import { RunnerError, record } from "./protocol.js";

type Frame = Record<string, unknown>;
type Event = (method: string, params: Frame, id?: string | number) => unknown;
export type Endpoint = { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; url?: string };

/** Both protocols use bidirectional JSON-RPC. Stdio uses one object per line, WS one per frame. */
export class SessionRpc {
  private sequence = 0;
  private pending = new Map<number, ReturnType<typeof Promise.withResolvers<Frame>>>();
  private write?: (json: string) => void;
  private dispose?: () => void;
  private ended = Promise.withResolvers<never>();
  readonly closed = this.ended.promise;
  constructor(private event: Event) {
    this.closed.catch(() => {});
  }

  async open(endpoint: Endpoint, signal: AbortSignal) {
    signal.throwIfAborted();
    const abort = () => this.close();
    signal.addEventListener("abort", abort, { once: true });
    this.closed.catch(() => signal.removeEventListener("abort", abort));
    if (endpoint.url) {
      const url = new URL(endpoint.url);
      if (
        url.username ||
        url.password ||
        !(url.protocol === "wss:" || (url.protocol === "ws:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
      ) {
        throw new RunnerError("Use a secure session endpoint.");
      }
      const ws = new WebSocket(url);
      ws.onmessage = (e) => this.receive(String(e.data));
      ws.onclose = ws.onerror = abort;
      this.dispose = () => ws.close();
      this.write = (json) => ws.send(json);
      await Promise.race([
        this.closed,
        new Promise<void>((resolve) => {
          ws.onopen = () => resolve();
        }),
      ]);
      return;
    }
    const child = spawn(endpoint.command, endpoint.args, {
      cwd: endpoint.cwd,
      env: endpoint.env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    child.once("error", abort);
    child.once("exit", abort);
    child.stdin.on("error", abort);
    child.stdout.on("error", abort);
    let buffer = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      buffer += chunk;
      if (buffer.length > 4_194_304) return abort();
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) if (line.trim()) this.receive(line);
    });
    this.write = (json) => {
      child.stdin.write(json + "\n");
    };
    this.dispose = () => {
      child.stdin.end();
      if (child.exitCode === null && !child.signalCode) {
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 1500);
        timer.unref();
        child.once("exit", () => clearTimeout(timer));
      }
    };
  }

  private receive(text: string) {
    try {
      if (text.length > 4_194_304) throw new Error();
      const { id, method, params, result, error } = record(JSON.parse(text));
      if (typeof method === "string") {
        const requestId = typeof id === "number" || typeof id === "string" ? id : undefined;
        Promise.resolve(this.event(method, record(params), requestId))
          .then((value) => {
            if (requestId !== undefined)
              this.send({
                id,
                ...(value === undefined ? { error: { code: -32601, message: "Unsupported request" } } : { result: value }),
              });
          })
          .catch(() => this.close());
      } else if (typeof id === "number") {
        const request = this.pending.get(id);
        this.pending.delete(id);
        if (error) request?.reject(new RunnerError("Provider refused the session request."));
        else request?.resolve(record(result));
      }
    } catch {
      this.close();
    }
  }
  private send(frame: Frame) {
    if (!this.write) throw new RunnerError("Provider session closed.");
    this.write(JSON.stringify({ jsonrpc: "2.0", ...frame }));
  }
  notify(method: string, params: Frame = {}) {
    this.send({ method, params });
  }
  async call(method: string, params: Frame) {
    const id = ++this.sequence;
    const request = Promise.withResolvers<Frame>();
    this.pending.set(id, request);
    try {
      this.send({ id, method, params });
      return await request.promise;
    } finally {
      this.pending.delete(id);
    }
  }
  close() {
    const failure = new RunnerError("Provider session closed.");
    this.write = undefined;
    this.ended.reject(failure);
    for (const request of this.pending.values()) request.reject(failure);
    this.pending.clear();
    const dispose = this.dispose;
    this.dispose = undefined;
    dispose?.();
  }
}
