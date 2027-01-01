import { randomUUID } from "node:crypto";
import { networkInterfaces } from "node:os";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { launchLane, workerPresent } from "./lane.js";
import { recoverOutput, findBinary } from "./adapters.js";
import { Journal, lock, type Claim, type Session, type StopReason } from "./journal.js";
import { AccessWithdrawn, McpClient, TargetWithdrawn } from "./mcp.js";
import { loadConnection } from "./oauth.js";
import { checkSessionDirectory, workingDirectory, writableGitDirectories, type Project } from "./projects.js";
import { readOnlyCommands, RunnerError, threadLimit, version, type Ability, type Command, type Report, type Synced, type Sync } from "./protocol.js";
import { privateDirectory, removeFile, writeAtomic } from "./secrets.js";
import { readConfig, type Health, type Paths } from "./state.js";
import { failedToStart, healthy, markHealthy, ownRelease, packageVersion, pruneReleases, readLauncher, releaseVersion, writeLauncher } from "./release.js";
import { rollback, verificationDeadline, type RollbackReason } from "./verification.js";
import { SelfUpdate } from "./updater.js";

type Active = { claim: Claim; controller: AbortController; promise: Promise<void>; target: string; session?: string };
type Transport = {
  sync(input: Sync, signal: AbortSignal): Promise<Synced>;
  report(report: Report, signal: AbortSignal): Promise<void>;
};

const interval = 12_000;

/** Only what this runner enforces. Full access has no sandbox. A read-only run is enforced either way. */
export function abilities(fullAccess: boolean): Ability[] {
  return [...(readOnlyCommands ? ["read_only" as const] : []), ...(fullAccess ? [] : ["sandbox" as const])];
}
const concurrentTurns = 2;
const message = (error: unknown) => error instanceof RunnerError ? error.message : "The runner encountered a local error. Check its service logs.";
const cancelled = "The coding turn was cancelled.";

export class PollWake {
  private requested = false;
  private wake?: () => void;

  request = () => {
    this.requested = true;
    this.wake?.();
  };

  async wait(ms: number, signal: AbortSignal, allowWake: boolean) {
    const begin = performance.now();
    let wall = Date.now();
    let monotonic = begin;
    let interfaces = JSON.stringify(networkInterfaces());
    const pending = Promise.withResolvers<void>();
    const timer = setInterval(() => {
      const current = performance.now();
      const now = Date.now();
      const currentInterfaces = JSON.stringify(networkInterfaces());
      const resumed = Math.abs((now - wall) - (current - monotonic)) > 2500 || current - monotonic > 3500;
      if (allowWake && (resumed || currentInterfaces !== interfaces)) pending.resolve();
      if (current - begin >= ms) pending.resolve();
      wall = now;
      monotonic = current;
      interfaces = currentInterfaces;
    }, Math.max(50, Math.min(1000, ms)));
    const abort = () => pending.resolve();
    signal.addEventListener("abort", abort, { once: true });
    if (allowWake) this.wake = abort;
    if (signal.aborted || (allowWake && this.requested)) abort();
    try { await pending.promise; } finally {
      if (allowWake) this.requested = false;
      this.wake = undefined;
      signal.removeEventListener("abort", abort);
      clearInterval(timer);
    }
  }
}

export class Runner {
  private active = new Set<Active>();
  private pending = new Map<string, { command: Command; until: number; expiresAt: number }>();
  readonly pulse = new PollWake();
  /** An upgrade transfers live workers to the next supervisor. */
  draining = false;

  get running() { return this.active.size; }

  constructor(private paths: Paths, private journal: Journal, private transport: Transport, private version?: string) {}

  private spool(claim: Claim) { return join(this.paths.spool, claim.spoolId); }

  async recover() {
    const config = await readConfig(this.paths);
    if (!config) return;
    for (const claim of this.journal.unfinished()) {
      // Registration and interrupted-output recovery are mutually exclusive,
      // even if the old supervisor died just as its worker was starting.
      const release = lock(this.spool(claim) + ".lock");
      try {
        const lane = this.journal.lane(claim.spoolId);
        if (release) {
          if (!lane || lane.status === "running") await this.recoverInterrupted(claim, config.kind);
        } else {
          const turn = this.track(claim, lane?.sessionId ?? claim.sessionId ?? undefined);
          this.watch(turn, this.observe(turn, config.kind));
        }
      } finally { release?.(); }
    }
    const live = new Set([...this.active].map(turn => turn.claim.spoolId));
    for (const entry of await readdir(this.paths.spool)) {
      if (/^[a-f0-9-]{36}(?:\.lock)?$/.test(entry) && !live.has(entry.split(".")[0])) {
        await removeFile(join(this.paths.spool, entry));
      }
    }
  }

  private async recoverInterrupted(claim: Claim, kind: Sync["runnerKind"]) {
    let session = claim.sessionId ?? undefined;
    try {
      if (claim.cwd && claim.phase === "invoked") {
        const cwd = claim.cwd;
        await recoverOutput(kind, this.spool(claim), {
          session: id => {
            if (session && id !== session) throw new RunnerError("The saved native session ID changed.");
            if (!session) this.journal.attach(claim, id, cwd, claim.title, false);
            session = id;
          },
          result: outcome => this.journal.finish(claim, session, outcome, session ? "idle" : undefined),
        });
      }
    } catch {
      // An absent or partial transcript cannot authorize replaying the prompt.
    }
    const summary = claim.phase === "invoked"
      ? "The runner stopped during this turn. Check the local workspace before starting another task."
      : "The runner stopped before starting this turn. You can start the task again.";
    const blocked = Boolean(session);
    this.journal.finish(claim, session, {
      status: blocked ? "cancelled" : "failed",
      ...(blocked ? { resumable: false } : {}),
      summary,
    }, blocked ? "blocked" : undefined);
  }

  async tick(signal: AbortSignal) {
    const config = await readConfig(this.paths);
    if (!config || config.disconnecting) return;
    const approved = new Map(config.projects.map(project => [project.id, project]));
    const workspaces = config.projects.map(({ id, name, description }) => ({ id, name, ...(description ? { description } : {}) }));
    const base = { contractVersion: version, runnerKind: config.kind, runnerName: config.name, workspaces,
      runOptions: { supportsModel: true, supportsReasoningLevel: true, supportsBaseBranch: true },
      ...(this.version ? { runnerVersion: this.version, abilities: abilities(config.fullAccess) } : {}),
    } as const;
    const preflight = await this.transport.sync({ ...base, claimLimit: 0 }, signal);
    this.journal.bind(preflight.connectionId);
    const disabled = new Set(preflight.disabledTargetIds);
    for (const turn of this.active) {
      if (disabled.has(turn.target) || !approved.has(turn.target)) turn.controller.abort("withdrawn");
    }

    const sessionThreads = this.journal.sessions().filter(session => !disabled.has(session.targetId) && approved.has(session.targetId))
      .slice(0, threadLimit).map(session => ({
        externalThreadId: session.id, title: session.title, targetId: session.targetId,
        targetName: approved.get(session.targetId)!.name, status: session.state === "running" ? "running" as const : "idle" as const,
        updatedAt: session.updatedAt,
      }));
    for (const { seq, targetId, report } of this.journal.reports().slice(0, 40)) {
      const current = await readConfig(this.paths);
      if (current?.disconnecting || !current) return;
      if (!disabled.has(targetId) && current.projects.some(project => project.id === targetId)) {
        try { await this.transport.report(report, signal); } catch (error) {
          if (!(error instanceof RunnerError) || !error.definitive || error instanceof AccessWithdrawn) throw error;
          if (error instanceof TargetWithdrawn && report.status === "running") {
            for (const turn of this.active) {
              if (turn.claim.outboxId === report.outboxId || turn.session === report.externalThreadId) turn.controller.abort("withdrawn");
            }
          }
          console.warn("Context declined a coding update. The runner cleared that update.");
        }
      }
      this.journal.clear(seq);
    }
    // Bound the queue even when the service is saturated. Cancels can arrive while turns run.
    const latest = await readConfig(this.paths);
    if (!latest || latest.disconnecting) return;
    if (JSON.stringify(latest.projects) !== JSON.stringify(config.projects)) {
      this.pulse.request();
      return preflight.connectionId;
    }
    if (this.draining) return preflight.connectionId;
    const now = performance.now();
    const wallTime = Date.now();
    for (const [id, item] of this.pending) {
      if (item.until <= now || item.expiresAt <= wallTime) this.pending.delete(id);
    }
    const synced = await this.transport.sync({
      ...base, claimLimit: Math.max(1, 4 - this.pending.size), openThreads: sessionThreads,
    }, signal);
    this.journal.bind(synced.connectionId);
    for (const id of synced.disabledTargetIds) disabled.add(id);
    for (const turn of this.active) if (disabled.has(turn.target)) turn.controller.abort("withdrawn");
    for (const command of synced.commands) {
      if (command.kind === "cancel" || this.pending.size < 4) {
        const lease = 4 * 60_000;
        this.pending.set(command.outboxId, { command, until: now + lease, expiresAt: wallTime + lease });
      }
    }
    const commands = [...this.pending.values()].sort((a, b) =>
      Number(b.command.kind === "cancel") - Number(a.command.kind === "cancel"));
    for (const { command } of commands) {
      signal.throwIfAborted();
      const current = await readConfig(this.paths);
      if (!current || current.disconnecting) return;
      const target = current.projects.find(item => item.id === command.targetId);
      if (!target || disabled.has(command.targetId)) {
        this.pending.delete(command.outboxId);
        continue;
      }
      const session = command.kind === "start" ? undefined : this.journal.session(command.externalThreadId);
      // A worker can attach between polls, including while sync is in flight.
      for (const turn of this.active) {
        const lane = this.refreshSession(turn);
        if (lane && lane.status !== "running") await turn.promise;
      }
      const active = command.kind === "start" ? undefined : [...this.active].find(turn => turn.session === command.externalThreadId);
      if (command.optionRefusal) {
        this.pending.delete(command.outboxId);
        const claim = this.journal.begin(command);
        if (claim) {
          const sessionId = command.kind === "start" ? undefined : command.externalThreadId;
          const summary = command.kind === "start" || session?.targetId === target.id
            ? command.optionRefusal : "This runner does not own the requested session in this project.";
          this.journal.finish(claim, sessionId, { status: "failed", summary });
          this.pulse.request();
        }
        continue;
      }
      if (command.kind === "cancel") {
        this.pending.delete(command.outboxId);
        const claim = this.journal.begin(command);
        if (!claim) continue;
        const allowed = session?.targetId === target.id && (!active || active.target === target.id);
        if (allowed && active) {
          active.controller.abort("cancel");
          await active.promise;
        }
        const summary = allowed ? (active ? cancelled : "There was no active coding turn to cancel.") :
          "This runner does not own the requested session in this project.";
        const blocked = allowed && this.journal.session(command.externalThreadId)?.state === "blocked";
        this.journal.finish(claim, command.externalThreadId, {
          status: allowed ? "cancelled" : "failed", summary, ...(blocked ? { resumable: false } : {}),
        });
        this.pulse.request();
        continue;
      }
      // A command can wait locally within its server lease. Context redelivers an unacknowledged lease after restart.
      if (this.draining || this.active.size >= concurrentTurns || active ||
          (session && this.journal.hasReportFor(session.id))) continue;
      this.pending.delete(command.outboxId);
      const claim = this.journal.begin(command);
      if (!claim) continue;
      this.start(command, claim, target, session, config.fullAccess, config.path, config.kind);
    }
    return preflight.connectionId;
  }

  private start(
    command: Command, claim: Claim, target: Project, session: Session | undefined,
    fullAccess: boolean, path: string, kind: Sync["runnerKind"],
  ) {
    const turn = this.track(claim, session?.id);
    this.watch(turn, this.execute(command, claim, target, session, turn, fullAccess, path, kind));
  }

  private track(claim: Claim, session?: string) {
    const turn: Active = { claim, controller: new AbortController(), target: claim.targetId, session, promise: Promise.resolve() };
    this.active.add(turn);
    return turn;
  }

  private watch(turn: Active, job: Promise<void>) {
    turn.promise = job
      .catch(() => { console.error("Could not record a coding turn. Restart the runner to recover the journal."); })
      .finally(() => { this.active.delete(turn); this.pulse.request(); });
  }

  private refreshSession(turn: Active) {
    const lane = this.journal.lane(turn.claim.spoolId);
    if (lane?.sessionId && !turn.session) {
      turn.session = lane.sessionId;
      this.pulse.request();
    }
    return lane;
  }

  private async observe(turn: Active, kind: Sync["runnerKind"]) {
    const { claim, controller: { signal } } = turn;
    const spool = this.spool(claim);
    let stopping = false;
    let attached = false;
    for (;;) {
      const lane = this.refreshSession(turn);
      if (lane && lane.status !== "running") break;
      if (signal.reason === "upgrade_drain") return;
      if (lane && signal.aborted && !stopping) {
        this.journal.requestStop(claim.spoolId, signal.reason);
        stopping = true;
      }
      // Check the OS lock at attach and when a heartbeat goes missing.
      if (!lane || !attached || Date.now() - lane.lastHeartbeatAt > 3000) {
        if (!workerPresent(spool)) {
          const interrupted = this.journal.unfinished().find(item => item.spoolId === claim.spoolId);
          if (interrupted) await this.recoverInterrupted(interrupted, kind);
          break;
        }
      }
      attached = true;
      await wait(75);
    }
    await removeFile(spool);
    await removeFile(spool + ".lock");
  }

  private async execute(
    command: Command, claim: Claim, target: Project, prior: Session | undefined, turn: Active,
    fullAccess: boolean, path: string, kind: Sync["runnerKind"],
  ) {
    let invoked = false;
    // A drain must let a claim already in preparation reach durable ownership.
    const preparation = new AbortController();
    const abort = () => {
      if (turn.controller.signal.reason !== "upgrade_drain") preparation.abort(turn.controller.signal.reason);
    };
    turn.controller.signal.addEventListener("abort", abort, { once: true });
    const signal = preparation.signal;
    const sessionId = () => command.kind === "start" ? turn.session : command.externalThreadId;
    try {
      const binary = await findBinary(kind, path);
      let cwd: string;
      const startOptions = command.kind === "start" ? command.options : undefined;
      if (command.kind === "start") {
        cwd = await workingDirectory(target, this.paths.worktrees, claim.spoolId, signal, startOptions?.baseBranch, command.readOnly);
      } else {
        if (!prior || prior.targetId !== target.id || prior.state !== "idle") {
          throw new RunnerError("This native session is unavailable or needs attention in its original project.");
        }
        cwd = prior.cwd;
        await checkSessionDirectory(target, cwd, this.paths.worktrees, signal);
      }
      signal.throwIfAborted();
      const config = await readConfig(this.paths);
      if (!config || config.disconnecting || !config.projects.some(project => project.id === target.id)) {
        preparation.abort("withdrawn");
      }
      signal.throwIfAborted();
      this.journal.invoke(claim, cwd, prior?.id);
      invoked = true;
      const gitDirs = command.readOnly ? [] : await writableGitDirectories(cwd, this.paths.root);
      signal.throwIfAborted();
      await launchLane({ claim, title: prior?.title ?? claim.title, options: {
        kind, cwd, binary, path, fullAccess, readOnly: command.readOnly, prompt: command.text, sessionId: prior?.id,
        stateRoot: this.paths.root, spool: this.spool(claim), startOptions, gitDirs,
        executionMode: config?.executionMode ?? (fullAccess ? "local_yolo" : "local_workspace"),
        buildDepth: (prior ? this.journal.sessionDepth(prior.id) : startOptions?.buildDepth) ??
          config?.buildDepth ?? "quick_change",
      } }, this.journal);
    } catch (error) {
      const reason = signal.aborted ? signal.reason as StopReason : undefined;
      const session = sessionId();
      if (reason === "cancel" || reason === "withdrawn") {
        this.journal.finish(claim, session, undefined, turn.session && invoked ? "blocked" : undefined);
      } else {
        const summary = reason === "shutdown" ? "The runner stopped during the turn. Check the local workspace." : message(error);
        const blocked = Boolean(turn.session && invoked);
        this.journal.finish(claim, session, {
          status: reason === "shutdown" && blocked ? "cancelled" : "failed",
          ...(blocked ? { resumable: false } : {}),
          summary,
        }, blocked ? "blocked" : undefined);
      }
      return;
    } finally {
      turn.controller.signal.removeEventListener("abort", abort);
    }
    await this.observe(turn, kind);
  }

  async stop(reason: StopReason | "upgrade_drain") {
    if (reason === "upgrade_drain") this.draining = true;
    for (const turn of this.active) turn.controller.abort(reason);
    await Promise.all([...this.active].map(turn => turn.promise));
  }
}

/** Self-update, health and restart for a service that runs from an installed release. */
class Release {
  private checking?: Promise<boolean>;
  private verified = false;
  private trial?: { previous: string; deadline: number; timeout: AbortSignal };

  private constructor(private paths: Paths, readonly own: string, private updater: SelfUpdate) {}

  static async start(paths: Paths, updater: (version: string) => SelfUpdate) {
    const own = await ownRelease(paths);
    if (!own) return undefined;
    const release = new Release(paths, own, updater(await packageVersion()));
    const launcher = await readLauncher(paths);
    release.verified = await healthy(paths, own);
    if (launcher?.release === own && launcher.previous && !release.verified) {
      const deadline = verificationDeadline(join(paths.installed, own));
      release.trial = { previous: launcher.previous, deadline, timeout: AbortSignal.timeout(Math.max(0, deadline - Date.now())) };
    }
    if (launcher?.previous === own && await failedToStart(paths, launcher.release)) {
      // The launcher gave way to this release. Keep it, and try the newer one again after a back-off.
      console.warn(`Context Runner ${await releaseVersion(paths, launcher.release) ?? "update"} could not start. This version keeps running.`);
      await release.updater.recordFailedStart();
      await writeLauncher(paths, { release: own });
    }
    await release.updater.begin();
    return release;
  }

  signal(shutdown: AbortSignal) {
    return this.trial ? AbortSignal.any([shutdown, this.trial.timeout]) : shutdown;
  }

  get expired() {
    return this.trial && (this.trial.timeout.aborted || Date.now() >= this.trial.deadline);
  }

  rollback(reason: RollbackReason) {
    if (!this.trial) return false;
    rollback(this.paths.root, this.own, this.trial.previous, reason);
    return true;
  }

  async checkRuntime(journal: Journal) {
    if (this.verified) return;
    journal.checkWritable();
    const probe = join(this.paths.spool, randomUUID());
    await writeAtomic(probe, "check");
    await removeFile(probe);
  }

  /** Called only after this tick authenticated, local checks passed and status was committed. */
  async verify(signal: AbortSignal) {
    if (this.verified || signal.aborted || this.expired) return;
    await markHealthy(this.paths, this.own);
    this.verified = true;
    this.trial = undefined;
    await pruneReleases(this.paths, [this.own]);
  }

  async replaced() {
    return !this.checking && (await readLauncher(this.paths))?.release !== this.own;
  }

  /** A pending release can yield to a manual install, but cannot install another update. */
  async next(runner: Runner, autoUpdate: boolean, signal: AbortSignal) {
    if (await this.replaced()) runner.draining = true;
    if (this.verified && !this.checking && !runner.draining && autoUpdate && !runner.running && await this.updater.due()) {
      this.checking = this.updater.check(signal).finally(() => {
        this.checking = undefined;
        runner.pulse.request();
      });
    }
    if (this.checking) return false;
    return runner.draining;
  }

  async stop() { await this.checking?.catch(() => undefined); }
}

/** Runs until the signal stops it. Returns "restart" when a newly installed release should take over. */
export async function run(
  paths: Paths, mode: Health["mode"], id: string, signal: AbortSignal,
  updater = (version: string) => new SelfUpdate(paths, version),
  managed?: (paths: Paths, version: string, signal: AbortSignal) => Promise<() => void>,
): Promise<"restart" | undefined> {
  const unlock = lock(paths.serviceLock);
  if (!unlock) throw new RunnerError("The background runner is already running. Stop its service before using foreground mode.");
  let journal: Journal | undefined;
  let runner: Runner | undefined;
  let release: Release | undefined;
  let checkedAt: number | undefined;
  let connectionId: string | undefined;
  let retry = 0;
  let lastError: string | undefined;
  let logged = false;
  let closeControl: (() => void) | undefined;
  let restarting = false;
  const restart = () => { restarting = true; return "restart" as const; };
  try {
    const config = await readConfig(paths);
    if (!config || config.id !== id || config.disconnecting) return;
    process.env.PATH = config.path;
    if (mode === "service") release = await Release.start(paths, updater);
    const raw = await paths.secrets.read();
    if (!raw) throw new RunnerError("Run context-runner connect first.");
    const version = await packageVersion();
    await privateDirectory(paths.spool, true);
    journal = new Journal(paths.journal);
    runner = new Runner(paths, journal, new McpClient(fetch, loadConnection(raw), value => paths.secrets.write(JSON.stringify(value))), version);
    await runner.recover();
    process.on("SIGHUP", runner.pulse.request);
    closeControl = await managed?.(paths, version, signal);
    while (!signal.aborted) {
      if (release?.expired && release.rollback("verification_timeout")) return restart();
      if (release && await release.replaced()) runner.draining = true;
      const attempt = release?.signal(signal) ?? signal;
      let error: RunnerError | undefined;
      let checkedIn: string | undefined;
      try {
        checkedIn = await runner.tick(attempt);
        if (!checkedIn || signal.aborted) break;
        connectionId = checkedIn;
        checkedAt = Date.now();
        retry = 0;
      } catch (failure) {
        if (signal.aborted) break;
        error = failure instanceof RunnerError ? failure : new RunnerError(message(failure));
        retry = Math.min(4, retry + 1);
        if (error.definitive) await runner.stop("withdrawn");
      }
      if (release?.expired && release.rollback("verification_timeout")) return restart();
      if (!error || lastError !== error.message) {
        try {
          const authenticated = !runner.draining && error === undefined && Boolean(checkedIn);
          if (authenticated) await release?.checkRuntime(journal);
          await writeAtomic(paths.status, JSON.stringify({ id, mode, version, detachedLanes: true, pid: process.pid, checkedAt, connectionId, error: error?.message }));
          if (authenticated) await release?.verify(signal);
        } catch (failure) {
          if (release?.rollback("runtime_check_failed")) return restart();
          throw failure;
        }
        if (release?.expired && release.rollback("verification_timeout")) return restart();
        if (error) console.warn(error.message);
        else if (!logged || lastError) {
          console.log("Context check-in succeeded.");
          logged = true;
        }
      }
      if (error?.definitive && release?.rollback("check_in_refused")) return restart();
      lastError = error?.message;
      const current = await readConfig(paths);
      if (release && current && await release.next(runner, current.autoUpdate !== false, signal)) {
        console.log("Restarting to run the newly installed Context Runner.");
        return restart();
      }
      const delay = error?.retryAfterMs ?? (error?.definitive ? 60_000 : error ? 2_000 * retry : interval);
      await runner.pulse.wait(delay, release?.signal(signal) ?? signal, error?.retryAfterMs === undefined && !error?.definitive);
    }
  } catch (failure) {
    if (release?.rollback("startup_failed")) return restart();
    throw failure;
  } finally {
    closeControl?.();
    if (runner) {
      process.off("SIGHUP", runner.pulse.request);
      await runner.stop(restarting || signal.reason === "upgrade_drain" ? "upgrade_drain" : "shutdown");
    }
    await release?.stop();
    journal?.close();
    unlock();
  }
}
