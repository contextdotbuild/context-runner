import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { setTimeout as wait } from "node:timers/promises";
import { Journal } from "./journal.js";
import { McpClient } from "./mcp.js";
import { type Command, type Report, type Sync } from "./protocol.js";
import { packageVersion } from "./release.js";
import { Runner } from "./runner.js";
import { privateDirectory } from "./secrets.js";
import { saveConfig, statePaths } from "./state.js";

export type CanaryPeer = {
  client: Pick<McpClient, "sync" | "report">;
  submit(command: Command): Promise<void>;
  reports(): Promise<Report[]>;
  close(): Promise<void>;
};

// A private MCP endpoint with a one-task outbox. Never claim from the
// operator's configured connection, even if it is the only one installed.
export async function disposablePeer(): Promise<CanaryPeer> {
  const commands: Command[] = [];
  const reports: Report[] = [];
  const nonce = randomUUID();
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/mcp/runner" || req.headers.authorization !== "Bearer " + nonce) {
        res.writeHead(403).end();
        return;
      }
      const { id, method, params } = await json(req) as {
        id: number; method: string; params: { name: string; arguments: Sync | Report };
      };
      const reply = (result: unknown) => res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") return void reply({ protocolVersion: "2025-11-25" });
      if (method === "notifications/initialized") return void res.writeHead(202).end();
      if (method === "tools/call" && params.name === "coding_runner_sync") {
        const { claimLimit } = params.arguments as Sync;
        return void reply({ structuredContent: { contractVersion: 1, connectionId: "canary", disabledTargetIds: [],
          commands: commands.splice(0, claimLimit) } });
      }
      if (method === "tools/call" && params.name === "coding_runner_report") {
        const report = params.arguments as Report;
        reports.push(report);
        return void reply({ structuredContent: { contractVersion: 1, taskId: report.taskId } });
      }
      res.writeHead(400).end();
    } catch { res.writeHead(500).end(); }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error();
  const runnerUrl = "http://127.0.0.1:" + address.port + "/mcp/runner";
  return {
    client: new McpClient(fetch, { runnerUrl, tokenEndpoint: runnerUrl, clientId: "canary",
      tokens: { access_token: nonce } }, async () => { throw new Error(); }),
    async submit(command) { commands.push(command); },
    async reports() { return reports; },
    async close() { server.close(); server.closeAllConnections(); },
  };
}

// Exercise the native stdin, resume, output decoder and signal paths without
// needing an account. The waiting process has its own bound if the caller dies.
const executable = `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require("node:fs");
const input = readFileSync(0, "utf8");
const resume = process.argv.includes("resume");
const id = resume ? process.argv.at(-2) : require("node:crypto").randomUUID();
if (input === "hold" && resume) {
  process.on("SIGTERM", () => { writeFileSync("stopped", id); process.exit(0); });
  setTimeout(() => process.exit(1), 30000);
}
console.log(JSON.stringify({type: "thread.started", thread_id: id}));
if (input !== "hold" || !resume) {
  const text = (resume ? "continued " : "claimed ") + input;
  console.log(JSON.stringify({type: "item.completed", item: {type: "agent_message", text}}));
  console.log(JSON.stringify({type: "turn.completed"}));
}
`;

const errors = {
  claim: "Expected a completed start and a native session on the disposable task.",
  followUp: "Expected the same session to answer the follow-up.",
  cancel: "Expected the running subprocess to stop and the session to be blocked.",
  unauthorizedRefused: "Expected a cross-project cancellation to be refused without stopping the worker.",
};
type Check = keyof typeof errors;

export async function runCanary({ challenge = randomUUID(), connect = disposablePeer,
  signal = AbortSignal.timeout(25_000) }: {
    challenge?: string; connect?: () => Promise<CanaryPeer>; signal?: AbortSignal;
  } = {}) {
  const checks = { claim: false, followUp: false, cancel: false, unauthorizedRefused: false };
  let check: Check = "claim";
  let root: string | undefined;
  let runner: Runner | undefined;
  let peer: CanaryPeer | undefined;
  let journal: Journal | undefined;
  const version = await packageVersion();
  try {
    const directory = root = await mkdtemp(join(await realpath(tmpdir()), "factory-canary-"));
    const paths = statePaths(join(root, "state"));
    await privateDirectory(paths.spool, true);
    await symlink(process.execPath, join(root, "node"));
    await writeFile(join(root, "codex"), executable, { mode: 0o700 });
    const projects = ["canary", "other"].map(id => ({ id, name: id, path: join(directory, id), git: false }));
    for (const project of projects) await mkdir(project.path);
    await saveConfig(paths, { id: randomBytes(10).toString("hex"), name: "Release check", kind: "codex",
      path: root, projects, fullAccess: false });
    const endpoint = peer = await connect();
    const db = journal = new Journal(paths.journal);
    const service = runner = new Runner(paths, db, endpoint.client, version);
    await service.recover();
    const taskId = randomUUID();
    const submit = async (action: { kind: "start"; text: string } |
      { kind: "message" | "cancel"; text: string; externalThreadId: string },
      targetId = "canary", running = false) => {
      const outboxId = randomUUID();
      await endpoint.submit({ ...action, targetId, taskId, outboxId, idempotencyKey: randomUUID(),
        authorName: "Release check", workUrl: "https://example.invalid/canary" });
      for (;;) {
        signal.throwIfAborted();
        await service.tick(signal);
        const report = (await endpoint.reports()).find(item => item.outboxId === outboxId &&
          item.taskId === taskId && (running || item.status !== "running"));
        if (report) return report;
        await wait(50, undefined, { signal });
      }
    };
    const first = await submit({ kind: "start", text: challenge });
    const externalThreadId = first.externalThreadId;
    if (!externalThreadId || first.status !== "idle" || first.summary !== "claimed " + challenge) throw new Error();
    checks.claim = true;
    check = "followUp";
    const next = await submit({ kind: "message", externalThreadId, text: taskId });
    if (next.externalThreadId !== externalThreadId || next.status !== "idle" || next.summary !== "continued " + taskId) throw new Error();
    checks.followUp = true;
    check = "cancel";
    const active = await submit({ kind: "message", externalThreadId, text: "hold" }, "canary", true);
    if (active.status !== "running" || active.externalThreadId !== externalThreadId) throw new Error();
    check = "unauthorizedRefused";
    const cancel = { kind: "cancel" as const, externalThreadId, text: "" };
    const refused = await submit(cancel, "other");
    if (refused.status !== "failed" || refused.externalThreadId !== externalThreadId ||
        db.session(externalThreadId)?.state !== "running" || service.running !== 1) throw new Error();
    checks.unauthorizedRefused = true;
    check = "cancel";
    const stopped = await submit(cancel);
    if (stopped.status !== "cancelled" || stopped.externalThreadId !== externalThreadId || stopped.resumable !== false ||
        service.running || db.session(externalThreadId)?.state !== "blocked" ||
        await readFile(join(projects[0].path, "stopped"), "utf8") !== externalThreadId) throw new Error();
    checks.cancel = true;
    return { version, challenge, ok: true, ...checks };
  } catch {
    return { version, challenge, ok: false, ...checks, failedCheck: check, detail: errors[check] };
  } finally {
    await runner?.stop("shutdown");
    journal?.close();
    await peer?.close();
    if (root) await rm(root, { recursive: true, force: true });
  }
}
