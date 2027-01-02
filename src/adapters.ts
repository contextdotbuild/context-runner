import { authorityOf, checkAuthority } from "./authority.js";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, readFile, stat } from "node:fs/promises";
import { closeSync, constants, openSync, fstatSync, fsyncSync, readSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";
import { depths, type BuildDepth, type ExecutionMode } from "./profile.js";
import type { Installed } from "./toolkit.js";
import { isReasoningLevel, record, RunnerError, type RunnerKind, type Report, type StartOptions } from "./protocol.js";

export type Outcome = Pick<Report, "status" | "summary" | "fullReport" | "prUrl">;
type DecoderCallbacks = { observedModel?: (model: string) => void; session: (id: string) => void; result: (outcome: Outcome) => void };
export type TurnOptions = import("./authority.js").Authority & {
  currentGrant?: () => import("./authority.js").Grant | undefined;
  instructionEnv?: NodeJS.ProcessEnv;
  executionMode?: ExecutionMode;
  buildDepth?: BuildDepth;
  toolkit?: Installed[];
  kind: RunnerKind;
  cwd: string;
  binary: string;
  prompt: string;
  sessionId?: string;
  startOptions?: StartOptions;
  fullAccess: boolean;
  readOnly?: boolean;
  /** Standalone use tests only, inside the separate filesystem sandbox. */
  previewHost?: string;
  stateRoot: string;
  gitDirs?: readonly string[];
  path: string;
  spool: string;
  signal: AbortSignal;
  timeoutMs?: number;
} & DecoderCallbacks;

const names: Record<RunnerKind, string> = { claude_code: "claude", codex: "codex" };
const namesForPeople: Record<RunnerKind, string> = { claude_code: "Claude Code", codex: "Codex" };
export const label = (kind: RunnerKind) => namesForPeople[kind];
const nativeId = (value: unknown): value is string => typeof value === "string" &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const prPattern = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*(?![\w/])/u;
const maxOutput = 4 * 1024 * 1024;
const maxDiagnosticInput = 8 * 1024;
const maxDiagnostic = 1_200;

// Keep a bare -p print switch, including when another option follows it.
const secretFlag = /(?<![\w-])(?:--(?:pass(?:word|wd)?|(?:access-|refresh-|auth-)?token|api-?key|secret|client-secret|private-key|auth|bearer|cookie)(?:\s*=\s*|\s+)|-p(?:\s*=\s*|\s+(?![-\s])))/;
const secretField = /["']?\b\w*(?:password|passwd|secret|token|api[_ -]?key|access[_ -]?key|private[_ -]?key|bearer|cookie|credential|authorization)["']?\s*[:=]\s*/;
const headerName = /(?:proxy\s*-\s*)?authorization|(?:set\s*-\s*)?cookie|x\s*-\s*(?:api\s*-\s*key|(?:auth|access)\s*-\s*token)/;
// Whitespace after the colon includes blank lines up to the first value, even without indentation.
const header = String.raw`(?:(?:--header|-H)(?:\s*=\s*|\s+))?["']?\b(?:${headerName.source})["']?\s*:\s*`;
const scheme = /(?:bearer|basic|token|digest)\s+/;
const credentialPrefix = new RegExp(
  String.raw`(?:(?<header>${header})|${secretFlag.source}|${secretField.source})(?:${scheme.source})?|\b(?:bearer|basic)\s+`,
  "giu",
);
const secretValue = /^(?:"(?:[^"\\]|\\[\s\S])*"?|'(?:[^'\\]|\\[\s\S])*'?|(?:\\[^\r\n]|[^\s\\])+)/u;
const headerValue = /^[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*/u;
// A wrapped cookie can also continue with an unindented name=value pair.
const cookieValue = /^[^\r\n]*(?:\r?\n(?:[ \t]+|(?=[^\s=;:,]+[ \t]*=))[^\r\n]*)*/u;

// Match each prefix before consuming values, so one header cannot swallow the next split flag or header.
function redactFields(text: string) {
  let result = "";
  let offset = 0;
  for (const match of text.matchAll(credentialPrefix)) {
    const start = match.index + match[0].length;
    const rest = text.slice(start);
    const quoted = /^["']/u.test(rest);
    const cookie = /cookie/iu.test(match[0]);
    const compound = cookie || match.groups?.header || /digest/iu.test(match[0]) || (!quoted && match[0].includes(":"));
    // A quoted value can span more lines than the header, or end before the last cookie pair.
    const fieldLength = quoted || !compound ? secretValue.exec(rest)?.[0].length ?? 0 : 0;
    const headerLength = compound ? (cookie ? cookieValue : headerValue).exec(rest)![0].length : 0;
    if (match.index >= offset) result += text.slice(offset, match.index) + "[redacted]";
    offset = Math.max(offset, start + Math.max(fieldLength, headerLength));
  }
  return result + text.slice(offset);
}

const knownToken = /sk-[\w-]{12,}|sk_(?:live|test)_[\w-]+|gh[pousr]_\w+|github_pat_\w+|xox[baprs]-[\w-]+|AIza[\w-]{20,}|AKIA[0-9A-Z]{16}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/gu;

export function redactDiagnostic(text: string) {
  const masked = text
    // The capture limit can cut a key off before the end marker.
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/giu, "[redacted]")
    .replace(/(?<![\w+.-])[a-z][\w+.-]*:\/\/\S*\?\S*/giu, "[redacted]")
    .replace(/:\/\/[^\s/]+@/gu, "://[redacted]@");
  return redactFields(masked)
    .replace(knownToken, "[redacted]")
    // Retain the fallback for opaque values and shorter keys.
    .replace(/\bsk-\S+|[A-Za-z0-9_+-]{32,}/gu, "[redacted]");
}

export function redactFailure<T extends Outcome>(outcome: T): T {
  if (outcome.status !== "failed") return outcome;
  return {
    ...outcome,
    ...(outcome.summary && { summary: redactDiagnostic(outcome.summary) }),
    ...(outcome.fullReport && { fullReport: redactDiagnostic(outcome.fullReport) }),
  };
}

/** Plain-text CLI diagnostic from stderr or non-JSON stdout when a CLI exits without a structured result. */
function diagnosticText(text: string): string | undefined {
  const plain = stripVTControlCharacters(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim();
  if (!plain) return;
  // Keep raw records and truncated JSON out of the diagnostic.
  if ((plain.startsWith("{") || plain.startsWith("[")) && parseJson(plain)) return;
  if (/^[ \t]*(?:\{|\[)\s*["{]/mu.test(plain)) return;
  const withoutFrames = plain.slice(0, maxDiagnosticInput).replace(/^[ \t]*at[ \t]+\S+.*$/gmu, "").replace(/\\\r?\n[ \t]*/gu, "");
  const masked = redactDiagnostic(withoutFrames.replace(/(?<=\w)-\r?\n[ \t]*/gu, "-"));
  const cleaned = redactDiagnostic(masked.replace(/\s+/g, " ").trim());
  if (!cleaned) return undefined;
  return cleaned.length > maxDiagnostic ? before(cleaned, maxDiagnostic - 1).trimEnd() + "…" : cleaned;
}

export async function findBinary(kind: RunnerKind, path: string) {
  const binary = names[kind];
  for (const dir of path.split(delimiter).filter(isAbsolute)) {
    const file = join(dir, binary);
    if (await access(file, constants.X_OK).then(async () => (await stat(file)).isFile()).catch(() => false)) return file;
  }
  throw new RunnerError(`Install ${label(kind)} and make ${binary} available on the runner's PATH.`);
}

// An attached value keeps model IDs beginning with a dash from being parsed as flags.
function modelArgs(flag: string, model: string | undefined) {
  if (!model) return [];
  return model.startsWith("-") ? [flag + "=" + model] : [flag, model];
}

const gitHosts = ["github.com", "*.github.com", "ssh.github.com", "gitlab.com", "*.gitlab.com", "registry.npmjs.org", "*.npmjs.org"];

/** The environment a coding CLI runs in: the approved PATH, without the caller's nested-provider and Git routing variables. */
export function cliEnv(path: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: path };
  delete env.FACTORY_GATEWAY_TOKEN;
  delete env.CONTEXT_EXECUTION_AUTHORITY;
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  for (const key of Object.keys(env)) if (key.startsWith("GIT_") || key.startsWith("CONTEXT_RUNNER_")) delete env[key];
  return env;
}

/**
 * The MCP servers Codex would start in `cwd`, as Codex itself lists them. Those servers run outside Codex's sandbox, so a
 * read-only run switches every one of them off. When the list cannot be read, the read-only run does not start.
 */
export async function codexMcpServers(binary: string, cwd: string, path: string, signal: AbortSignal) {
  const refused = () => new RunnerError("Codex's MCP servers could not be checked, so this read-only question did not run.");
  const output = await new Promise<string>((resolve, reject) => {
    execFile(binary, ["mcp", "list", "--json"], { cwd, env: cliEnv(path), signal, timeout: 20_000, maxBuffer: 1024 * 1024 },
      (error, stdout) => error ? reject(refused()) : resolve(stdout));
  });
  let listed: unknown;
  try { listed = JSON.parse(output); } catch { throw refused(); }
  if (!Array.isArray(listed)) throw refused();
  return listed.map(item => {
    const name = record(item).name;
    if (typeof name !== "string" || !name || name.length > 256) throw refused();
    return name;
  });
}

export function launchArgs(
  kind: RunnerKind, cwd: string, sessionId: string | undefined, fullAccess: boolean, stateRoot: string,
  { model, reasoningLevel }: StartOptions = {},
  gitDirs: readonly string[] = [],
  readOnly = false,
  mcpServers: readonly string[] = [],
  platform = process.platform,
  previewHost?: string,
) {
  if (sessionId && !nativeId(sessionId)) throw new RunnerError("The native session ID is invalid.");
  if (reasoningLevel !== undefined && !isReasoningLevel(reasoningLevel)) {
    throw new RunnerError(`${label(kind)} does not support the requested reasoning level. Use low, medium, high or xhigh.`);
  }
  const privatePaths = ["secrets", "spool", "journal.sqlite*"].map(name => join(stateRoot, name));
  const statePrefix = stateRoot.endsWith("/") ? stateRoot : `${stateRoot}/`;
  const writable = readOnly ? [] : gitDirs.filter(dir => dir.startsWith("/") && !dir.includes("\0") && dir !== stateRoot && !dir.startsWith(statePrefix));
  const extraDirs = writable.flatMap(dir => ["--add-dir", dir]);
  if (kind === "claude_code") {
    const expected = sessionId ?? randomUUID();
    if (readOnly && previewHost) {
      return {
        expected,
        args: ["-p", "--output-format", "json", "--session-id", expected,
          "--tools", "WebFetch", "--allowedTools", "WebFetch(domain:" + previewHost + ")",
          "--strict-mcp-config", "--permission-prompts", "none", "--settings", '{"disableAllHooks":true}'],
      };
    }
    if (readOnly) {
      // Only tools that read files: no shell, no edits, no web, no MCP. Without a shell the sandbox has nothing to
      // confine, so a machine without one still runs reads. Reads outside the worktree need an approval nobody gives.
      const settings = {
        disableAllHooks: true,
        permissions: { deny: privatePaths.map(path => `Read(/${path}/**)`).concat(privatePaths.map(path => `Read(/${path})`)) },
        sandbox: {
          enabled: true, failIfUnavailable: false, allowUnsandboxedCommands: false,
          filesystem: { denyRead: privatePaths, denyWrite: privatePaths }, network: { allowedDomains: [] },
        },
      };
      return {
        expected,
        args: ["-p", "--output-format", "json", sessionId ? "--resume" : "--session-id", expected,
          ...modelArgs("--model", model), ...(reasoningLevel ? ["--effort", reasoningLevel] : []),
          "--tools", "Read,Glob,Grep", "--strict-mcp-config", "--permission-mode", "default", "--permission-prompts", "none",
          "--settings", JSON.stringify(settings)],
      };
    }
    // Restricted mode refuses git writes unless a person approves them, and this runner has nobody to ask.
    // The sandbox still denies the runner's saved connection, and Claude keeps hooks and git config protected.
    const safe = {
      disableAllHooks: true,
      permissions: { allow: ["Bash(git *)", "Bash(gh *)"] },
      sandbox: {
        enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false,
        // Go tools such as gh need macOS trustd to verify TLS certificates inside the sandbox.
        ...(platform === "darwin" ? { enableWeakerNetworkIsolation: true } : {}),
        filesystem: {
          denyRead: privatePaths, denyWrite: privatePaths,
          ...(writable.length ? { allowWrite: [...writable] } : {}),
        },
        network: { allowedDomains: gitHosts },
      },
    };
    return {
      expected,
      args: ["-p", "--output-format", "json", sessionId ? "--resume" : "--session-id", expected,
        ...modelArgs("--model", model),
        ...(reasoningLevel ? ["--effort", reasoningLevel] : []),
        ...(fullAccess ? ["--dangerously-skip-permissions"] : [
          "--tools", "Bash,Read,Edit,Write,Glob,Grep", "--allowedTools", "Bash(git *)", "Bash(gh *)",
          ...extraDirs,
          "--strict-mcp-config", "--permission-mode", "acceptEdits", "--permission-prompts", "none",
          "--settings", JSON.stringify(safe),
        ])],
    };
  }
  const denyRead = privatePaths.map(path => JSON.stringify(path) + '="deny"').join(", ");
  const permissions = 'permissions.context_runner={extends=":workspace",network={enabled=true},filesystem={' + denyRead + '}}';
  // Connected read-only turns have no writable folder or network. Only a local preview can opt in.
  const previewNetwork = previewHost ? "network={enabled=true}," : "";
  const readOnlyProfile = 'permissions.context_runner_read={extends=":read-only",' + previewNetwork + 'filesystem={' + denyRead + '}}';
  // One inline table switches each server off. A dotted key cannot name a server whose name holds a dot, and an empty
  // table changes nothing, because Codex merges an override into the servers it already has.
  const servers = readOnly && mcpServers.length
    ? ["-c", "mcp_servers={" + mcpServers.map(name => `${JSON.stringify(name)}={enabled=false}`).join(",") + "}"] : [];
  const mode = readOnly ? ["-c", 'default_permissions="context_runner_read"', "-c", readOnlyProfile, ...servers]
    : fullAccess ? ["--dangerously-bypass-approvals-and-sandbox"] : [
      "-c", 'default_permissions="context_runner"', "-c", permissions,
    ];
  return {
    expected: sessionId,
    // Resume inherits -C and -s from exec. The message is read from stdin in both paths.
    args: [...(fullAccess && !readOnly ? [] : ["-a", "never"]), "exec", "-C", cwd, ...extraDirs, ...mode, "--skip-git-repo-check",
      ...modelArgs("-m", model),
      ...(reasoningLevel ? ["-c", `model_reasoning_effort="${reasoningLevel}"`] : []),
      ...(sessionId ? ["resume", "--json", sessionId, "-"] : ["--json", "-"])],
  };
}

function parseJson(text: string) {
  try { return record(JSON.parse(text)); } catch { return undefined; }
}

/** The longest summary Context shows in the conversation. */
export const summaryLimit = 7_500;
/** The longest whole report Context keeps beside a cut summary. */
export const fullReportLimit = 200_000;

function summaryText(text: unknown, fallback?: string) {
  if (typeof text !== "string") return fallback;
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim() || fallback;
}

const count = (value: number) => value.toLocaleString("en-US");
// Keep whole UTF-16 pairs at a cut.
const before = (text: string, end: number) => text.slice(0, /[\ud800-\udbff]/.test(text[end - 1] ?? "") ? end - 1 : end);
const after = (text: string, start: number) => text.slice(/[\udc00-\udfff]/.test(text[start] ?? "") ? start + 1 : start);

/** A report Context can show, and the whole report beside it when it had to be cut. */
export function reportText(text: string): Pick<Report, "summary" | "fullReport"> {
  if (text.length <= summaryLimit) return { summary: text };
  // Keep the opening and the end, where a report usually states its result.
  const notice = (left: number) => `\n\n[This report was cut. ${count(left)} of its ${count(text.length)} characters are left out here.]\n\n`;
  const room = summaryLimit - notice(text.length).length;
  const head = before(text, Math.floor(room * 0.4)).trimEnd();
  const tail = after(text, text.length - (room - Math.floor(room * 0.4))).trimStart();
  const summary = head + notice(text.length - head.length - tail.length) + tail;
  if (text.length <= fullReportLimit) return { summary, fullReport: text };
  const ending = `\n\n[This report was cut at ${count(fullReportLimit)} of its ${count(text.length)} characters.]`;
  return { summary, fullReport: before(text, fullReportLimit - ending.length) + ending };
}

function ended(status: "idle" | "failed", text: string): Outcome {
  const prUrl = status === "idle" ? text.match(prPattern)?.[0] : undefined;
  return { status: prUrl ? "pr_opened" : status, ...reportText(status === "failed" ? redactDiagnostic(text) : text), prUrl };
}

export function success(text: string | undefined) {
  return ended("idle", text ?? "The coding turn finished.");
}

export function outputDecoder(kind: RunnerKind, expected: string | undefined, callbacks: DecoderCallbacks) {
  let observed: string | undefined;
  let finished = false;
  let buffer = "";
  let text: string | undefined;
  let failure: string | undefined;
  let plainFailure = "";
  function attach(id: unknown) {
    if (!nativeId(id) || (expected && id !== expected) || (observed && id !== observed)) {
      throw new RunnerError("The native CLI did not confirm the expected session.");
    }
    if (!observed) callbacks.session(id);
    observed = id;
  }
  function finish(outcome: Outcome) {
    callbacks.result(outcome);
    finished = true;
  }
  function event(line: string) {
    if (finished) return;
    const event = parseJson(line);
    if (!event) {
      // Keep split headers and key blocks together until the diagnostic is sanitized.
      if (plainFailure.length < maxDiagnosticInput) plainFailure += (line + "\n").slice(0, maxDiagnosticInput - plainFailure.length);
      return;
    }
    if (typeof event.model === "string") callbacks.observedModel?.(event.model);
    if (event.type === "thread.started") attach(event.thread_id);
    if (event.type === "item.completed") {
      const item = record(event.item);
      if (item.type === "agent_message") text = summaryText(item.text) ?? text;
    }
    if (event.type === "error") failure = summaryText(event.message);
    if (event.type === "turn.failed") {
      finish(ended("failed", summaryText(record(event.error).message, failure ?? "Codex could not complete the turn.")!));
    }
    if (event.type === "turn.completed") {
      if (!observed) throw new RunnerError("Codex finished without confirming a native session ID.");
      finish(success(text));
    }
  }

  return {
    push(chunk: string) {
      if (finished) return;
      buffer += chunk;
      if (buffer.length > maxOutput) throw new RunnerError("The native CLI exceeded the structured output limit.");
      if (kind === "claude_code") {
        const data = parseJson(buffer);
        if (data?.type !== "result") return;
        const models = Object.keys(record(data.modelUsage));
        if (models.length === 1) callbacks.observedModel?.(models[0]);
        const failed = data.is_error === true || data.subtype !== "success";
        if (data.session_id !== undefined || !failed) attach(data.session_id);
        const errors = Array.isArray(data.errors) ? data.errors.filter(error => typeof error === "string").join("\n") : undefined;
        const outcome = failed
          ? ended("failed", summaryText(errors || data.result, "Claude Code could not complete the turn.")!)
          : success(summaryText(data.result));
        finish(outcome);
        return;
      }
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) event(line);
    },
    end() {
      if (kind === "codex" && buffer.trim()) event(buffer);
      if (!finished) failure = diagnosticText(failure ?? (kind === "codex" ? plainFailure : buffer));
      return { finished, failure };
    },
  };
}

export async function runTurn(options: TurnOptions): Promise<void> {
  checkAuthority(options,options.kind === "codex" ? "openai" : "anthropic",options.currentGrant?.());
  const mcpServers = options.kind === "codex" && options.readOnly
    ? await codexMcpServers(options.binary, options.cwd, options.path, options.signal) : [];
  const { args, expected } = launchArgs(
    options.kind, options.cwd, options.sessionId, options.fullAccess, options.stateRoot, options.startOptions, options.gitDirs,
    options.readOnly, mcpServers, process.platform, options.previewHost,
  );
  options.signal.throwIfAborted();
  let observed = false;
  const session = (id: string) => {
    if (observed) return;
    options.session(id);
    observed = true;
  };
  const output = outputDecoder(options.kind, expected, { ...options, session });
  const file = openSync(options.spool, "wx+", 0o600);
  try {
    await supervise({ ...options, session }, args, file, output, expected);
  } finally {
    closeSync(file);
  }
}

export async function recoverOutput(kind: RunnerKind, spool: string, callbacks: DecoderCallbacks) {
  const info = await stat(spool).catch(() => undefined);
  if (!info || info.size > maxOutput) return;
  const output = outputDecoder(kind, undefined, callbacks);
  output.push(await readFile(spool, "utf8"));
  return output.end();
}

async function supervise(
  options: TurnOptions, args: string[], file: number, output: ReturnType<typeof outputDecoder>, expected?: string,
) {
  await new Promise<void>((resolve, reject) => {
    // Nested-provider and Git routing variables describe the caller, not the approved project.
    checkAuthority(options,options.kind === "codex" ? "openai" : "anthropic",options.currentGrant?.());
    const env = operatorEnv(options);
    if (options.executionMode) env.CONTEXT_EXECUTION_MODE = options.readOnly ? "read_only" : options.executionMode;
    if (options.buildDepth) {
      env.CONTEXT_BUILD_DEPTH = options.buildDepth;
      env.CONTEXT_BUILD_POLICY = JSON.stringify(depths[options.buildDepth]);
    }
    if (options.toolkit) env.CONTEXT_VETTED_TOOLS = JSON.stringify(options.toolkit);
    const ownGroup = process.platform !== "win32";
    const child = spawn(options.binary, args, {
      cwd: options.cwd, env, stdio: ["pipe", file, "pipe"], detached: ownGroup,
    });
    // Drain the pipe even after the capture limit so a noisy CLI can still exit.
    const stderr = Buffer.alloc(maxDiagnosticInput);
    let stderrBytes = 0;
    child.stderr?.on("error", () => undefined);
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes < maxDiagnosticInput) stderrBytes += chunk.copy(stderr, stderrBytes);
    });
    // Descendants can inherit stderr and keep the child's close event waiting indefinitely.
    let drain: NodeJS.Timeout | undefined;
    child.once("exit", () => {
      drain = setTimeout(() => child.stderr?.destroy(), 250);
    });
    let error: unknown;
    let force: NodeJS.Timeout | undefined;
    const signalGroup = (signal: NodeJS.Signals) => {
      if (child.pid) {
        try { if (ownGroup) process.kill(-child.pid, signal); else child.kill(signal); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
    };
    const stop = (reason: unknown) => {
      if (error) return;
      error = reason;
      signalGroup("SIGTERM");
      force = setTimeout(() => signalGroup("SIGKILL"), 2500);
    };
    const aborted = () => stop(options.signal.reason ?? new RunnerError("The coding turn was stopped."));
    const timer = setTimeout(() => stop(new RunnerError("The coding turn exceeded its time limit.")), options.timeoutMs ?? 3_600_000);
    options.signal.addEventListener("abort", aborted, { once: true });
    if (options.signal.aborted) aborted();
    // Native stdout writes into the spool even if the service dies before decoding it.
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(32 * 1024);
    let offset = 0;
    const readOutput = () => {
      const length = fstatSync(file).size;
      if (length > maxOutput) throw new RunnerError("The native CLI exceeded the structured output limit.");
      if (length <= offset) return;
      fsyncSync(file);
      while (offset < length) {
        const count = readSync(file, buffer, 0, Math.min(length - offset, buffer.length), offset);
        if (!count) break;
        offset += count;
        output.push(decoder.write(buffer.subarray(0, count)));
      }
    };
    const reader = setInterval(() => {
      if (error) return;
      try { readOutput(); } catch (failure) { stop(failure); }
    }, 75);
    if (options.kind === "claude_code" && expected) child.once("spawn", () => {
      if (error) return;
      try { options.session(expected); } catch (failure) { stop(failure); }
    });
    child.once("error", () => stop(new RunnerError(`Could not start ${label(options.kind)} in the approved workspace.`)));
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.prompt);
    child.once("close", (code, signal) => {
      if (drain) clearTimeout(drain);
      clearTimeout(timer);
      clearInterval(reader);
      if (force) clearTimeout(force);
      // A CLI can exit with descendants still alive after SIGTERM.
      if (error) signalGroup("SIGKILL");
      options.signal.removeEventListener("abort", aborted);
      try {
        if (error) throw error;
        readOutput();
        output.push(decoder.end());
        const { finished, failure } = output.end();
        if (!finished) {
          // Ignore an incomplete UTF-8 character at the capture boundary.
          const stderrText = new StringDecoder("utf8").write(stderr.subarray(0, stderrBytes));
          throw new RunnerError(failure ?? diagnosticText(stderrText) ??
            `${label(options.kind)} exited without a structured result (${signal ?? code ?? "unknown status"}).`);
        }
        resolve();
      } catch (failure) { reject(failure); }
    });
  });
}

export function operatorEnv(options: Pick<TurnOptions, "path" | "instructionEnv"> & import("./authority.js").Authority) {
  const authority = authorityOf(options);
  return { ...cliEnv(options.path), ...options.instructionEnv,
    ...(Object.keys(authority).length && { CONTEXT_EXECUTION_AUTHORITY: JSON.stringify(authority) }) } as NodeJS.ProcessEnv;
}
