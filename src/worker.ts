import { text } from "node:stream/consumers";
import { probeToolkit } from "./toolkit.js";
import { runTurn, type Outcome } from "./adapters.js";
import { Journal, lock } from "./journal.js";
import type { Job } from "./lane.js";
import { RunnerError } from "./protocol.js";
import { removeFile } from "./secrets.js";
import { statePaths } from "./state.js";

async function work({ claim, title, options, scopeUnit }: Job & { scopeUnit?: string }) {
  const release = lock(options.spool + ".lock");
  if (!release) return;
  const journal = new Journal(statePaths(options.stateRoot).journal);
  const id = claim.spoolId;
  const controller = new AbortController();
  let session = options.sessionId;
  let lastBeat = Date.now();
  const check = () => {
    const lane = journal.lane(id);
    if (lane?.stopReason || lane?.status !== "running") controller.abort(lane?.stopReason ?? "shutdown");
    if (Date.now() - lastBeat >= 1000) {
      journal.heartbeat(id);
      lastBeat = Date.now();
    }
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    if (!journal.register(claim, options.spool, options.buildDepth, options.executionMode, scopeUnit)) return;
    timer = setInterval(() => {
      try { check(); } catch { controller.abort("shutdown"); }
    }, 100);
    let result: Outcome | undefined;
    try {
      const toolkit = options.readOnly ? [] : await probeToolkit(options.path, controller.signal);
      await runTurn({
        ...options, toolkit, signal: controller.signal,
        session: value => {
          journal.attach(claim, value, options.cwd, title, true);
          session = value;
        },
        result: value => { result = value; },
      });
      check();
      controller.signal.throwIfAborted();
      journal.finish(claim, session, result, session ? "idle" : undefined);
    } catch (error) {
      const reason = controller.signal.reason;
      const summary = reason === "shutdown" ? "The runner stopped during the turn. Check the local workspace." :
        error instanceof RunnerError ? error.message : "The coding worker encountered a local error.";
      journal.finish(claim, session, reason === "cancel" || reason === "withdrawn" ? undefined : {
        status: reason === "shutdown" && session ? "cancelled" : "failed",
        ...(session ? { resumable: false } : {}), summary,
      }, session ? "blocked" : undefined);
    }
    await removeFile(options.spool);
  } finally {
    clearInterval(timer);
    journal.close();
    release();
  }
}

await work(JSON.parse(await text(process.stdin)));
