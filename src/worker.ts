import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { probeToolkit } from "./toolkit.js";
import { redactContent, redactDiagnostic } from "./diagnostics.js";
import { Journal, lock } from "./journal.js";
import type { Job } from "./lane.js";
import { RunnerError } from "./protocol.js";
import { removeFile } from "./secrets.js";
import { statePaths } from "./state.js";
import { authorityOf, checkAuthority } from "./authority.js";
import { checkpoint, reloadCheckpoint, type Checkpoint } from "./checkpoint.js";
import { legacy } from "./harness.js";
import { digest, materializeInstructions, readBundle, repositoryTokens } from "./instructions.js";
import { familyOf, type FactorySession } from "./session.js";
import { AcpAdapter } from "./session-acp.js";
import { CliAdapter } from "./session-cli.js";
import { CodexAppServerAdapter } from "./session-codex.js";
import { GatewayAdapter } from "./session-gateway.js";

async function work({
  claim,
  title,
  options,
  scopeUnit,
  harness = legacy(options.kind),
  instructions,
  externalId,
  compact,
  checkpoint: facts,
}: Job & { scopeUnit?: string }) {
  const release = lock(options.spool + ".lock");
  if (!release) return;
  const journal = new Journal(statePaths(options.stateRoot).journal);
  const id = claim.spoolId;
  const controller = new AbortController();
  let session = externalId ?? options.sessionId;
  let lastBeat = Date.now();
  let turnId: string | undefined;
  const policy = authorityOf(claim);
  const currentGrant = () => journal.currentGrant(policy);
  const authorize = () => checkAuthority(policy, familyOf(harness), currentGrant());
  const provider: FactorySession =
    harness.adapter === "cli"
      ? new CliAdapter()
      : harness.adapter === "codex_app_server"
        ? new CodexAppServerAdapter()
        : harness.adapter === "acp"
          ? new AcpAdapter(harness)
          : new GatewayAdapter(harness, journal.budget(JSON.stringify([claim.targetId, claim.taskId])), undefined, () => {
              const age = Date.now() - (journal.get("online", "runner") ?? 0);
              return age >= 0 && age < 30000;
            });
  let checking = false;
  let cancelling = false;
  const check = () => {
    const lane = journal.lane(id);
    if (lane?.stopReason || lane?.status !== "running") {
      if (!cancelling) {
        cancelling = true;
        const abort = () => controller.abort(lane?.stopReason ?? "shutdown");
        const force = setTimeout(abort, 1000);
        provider
          .cancel()
          .catch(() => {})
          .finally(() => {
            clearTimeout(force);
            abort();
          });
      }
      return;
    }
    authorize();
    if (Date.now() - lastBeat >= 1000) {
      journal.heartbeat(id);
      lastBeat = Date.now();
    }
    if (!checking && turnId) {
      checking = true;
      journal.mailbox
        .receive(id, provider, turnId, authorize)
        .catch(() => {})
        .finally(() => {
          checking = false;
        });
    }
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    if (!journal.register(claim, options.spool, options.buildDepth, options.executionMode, scopeUnit)) return;
    timer = setInterval(() => {
      try {
        check();
      } catch {
        controller.abort("withdrawn");
      }
    }, 100);
    try {
      authorize();
      const saved = session && journal.get("checkpoint", session);
      const cp: Checkpoint = { ...(saved || checkpoint(options.prompt, options.cwd, policy)), ...facts, constraints: policy };
      const restore = () => reloadCheckpoint({ ...((session && journal.get("checkpoint", session)) || cp), constraints: policy });
      if (instructions && dirname(instructions.trustFile) !== join(options.stateRoot, "secrets")) {
        throw new RunnerError("Instruction trust must be provisioned in private runner storage.");
      }
      if (instructions && (!claim.softwareGrantUserId || !claim.softwareTargetId))
        throw new RunnerError("Signed instructions require a software grant.");
      const material: { instructionDigest?: string; instructionEnv?: NodeJS.ProcessEnv; systemPrompt?: string } = instructions
        ? await materializeInstructions(
            join(options.stateRoot, "instructions", claim.taskId ? digest(claim.taskId) : id),
            await readBundle(instructions.bundle, instructions.trustFile, journal, {
              ...instructions.context, userId: claim.softwareGrantUserId!, softwareTargetId: claim.softwareTargetId!,
            }, await repositoryTokens(options.cwd)),
            harness,
          )
        : {};
      const priorDigest = session ? journal.thread(session).instructionDigest : undefined;
      if (priorDigest && !material.instructionDigest) throw new RunnerError("This session requires signed instructions.");
      const rotated = !!session && material.instructionDigest !== priorDigest;
      const prompt = saved && (compact || rotated || harness.adapter === "gateway_http")
        ? reloadCheckpoint(cp) + "\n\n" + options.prompt
        : facts ? "Task context: " + JSON.stringify(facts) + "\n\n" + options.prompt : options.prompt;
      if (saved) cp.corrections = [...cp.corrections, options.prompt].slice(-6);
      const toolkit = options.readOnly || harness.adapter !== "cli" ? [] : await probeToolkit(options.path, controller.signal);
      authorize();
      const result = await provider.run({
        ...options,
        ...policy,
        ...material,
        sessionId: rotated ? undefined : options.sessionId,
        prompt,
        toolkit,
        currentGrant,
        signal: controller.signal,
        checkpoint: restore,
        session: (nativeId) => {
          const candidate = externalId ?? nativeId;
          if (!externalId && journal.session(candidate)) throw new RunnerError("Session identifier already in use.");
          journal.attach(claim, candidate, options.cwd, title, false);
          session = candidate;
          journal.patch(session, {
            nativeId,
            harness: harness.id,
            family: familyOf(harness),
            taskId: claim.taskId,
            authority: policy,
            instructionDigest: material.instructionDigest,
            // A queued follow-up on a stateless ACP endpoint needs a new session and the checkpoint.
            compact: harness.adapter === "acp" && !provider.capabilities.resume && !provider.capabilities.load,
            reload: false,
            options: options.startOptions,
            readOnly: !!options.readOnly,
            output: "",
            outputKind: "content",
          });
          journal.set("checkpoint", session, cp);
        },
        turn: (value) => {
          if (!session) throw new RunnerError("Missing session.");
          turnId = value;
          journal.patch(session, { turnId });
          journal.progress(claim, session, { status: "running", turnId });
        },
        interaction: (pendingInteraction) => {
          if (!session) return;
          if (pendingInteraction) journal.patch(session, { interaction: pendingInteraction });
          else journal.clearInteraction(session);
          journal.progress(claim, session, {
            status: pendingInteraction ? "waiting_for_input" : "running",
            turnId,
            pendingInteraction,
          });
        },
        output: (value) => {
          if (session) journal.patch(session, { output: redactContent(value).slice(-32000), outputKind: "content" });
        },
      });
      check();
      if (cancelling) throw new RunnerError("Stopped.");
      controller.signal.throwIfAborted();
      if (session) {
        const diagnostic = result.status === "failed";
        const redact = diagnostic ? redactDiagnostic : redactContent;
        journal.patch(session, {
          receipt: result.receipt,
          outputKind: diagnostic ? "diagnostic" : "content",
          output: redact(result.fullReport ?? result.summary ?? "").slice(-32000),
        });
        const current = journal.get("checkpoint", session) ?? cp;
        if (result.status !== "failed") current.completedOperations = [...current.completedOperations, claim.operation].slice(-64);
        if (result.status !== "failed" && result.summary)
          current.completed = [...current.completed, redactContent(result.summary).slice(0, 2000)].slice(-8);
        journal.set("checkpoint", session, current);
      }
      journal.finish(claim, session, { ...result, turnId }, session ? "idle" : undefined);
    } catch (error) {
      const reason = journal.lane(id)?.stopReason ?? controller.signal.reason;
      const summary =
        reason === "shutdown"
          ? "The runner stopped during the turn. Check the local workspace."
          : error instanceof RunnerError
            ? error.message
            : "The coding worker encountered a local error.";
      const resume = reason === "cancel" && provider.capabilities.resume && harness.adapter !== "cli";
      journal.finish(
        claim,
        session,
        reason === "cancel" || reason === "withdrawn"
          ? undefined
          : {
              status: reason === "shutdown" && session ? "cancelled" : "failed",
              resumable: false,
              summary,
            },
        session ? (resume ? "idle" : "blocked") : undefined,
      );
    }
    await removeFile(options.spool);
  } finally {
    clearInterval(timer);
    if (session && turnId && journal.thread(session).turnId === turnId) journal.clearInteraction(session);
    journal.close();
    release();
  }
}

await work(JSON.parse(await text(process.stdin)));
