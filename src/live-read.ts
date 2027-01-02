import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { redactContent, redactDiagnostic } from "./diagnostics.js";
import type { ReadRequest, ReadResult } from "./controls.js";
import type { Journal, Session } from "./journal.js";
import { checkSessionDirectory, type Project } from "./projects.js";

async function diff(cwd: string, path?: string) {
  const git = async (...args: string[]) =>
    (
      await promisify(execFile)(
        "git",
        ["--literal-pathspecs", "-c", "core.fsmonitor=false", "-C", cwd, "diff", "--no-ext-diff", "--no-textconv", ...args],
        { timeout: 5000, maxBuffer: 1048576, env: { PATH: process.env.PATH } },
      )
    ).stdout;
  const files = (await git("--name-only", "-z", "HEAD", "--")).split("\0").filter(Boolean);
  if (!path) return { files: files.slice(0, 100).map((path) => ({ path })) };
  if (!files.includes(path)) throw new Error();
  const patch = redactContent(await git("HEAD", "--", path));
  return { patch: { path, content: patch.slice(0, 16000), truncated: patch.length > 16000 } };
}

export async function liveRead(
  request: ReadRequest,
  journal: Journal,
  projects: Map<string, Project>,
  root: string,
  signal: AbortSignal,
): Promise<ReadResult> {
  const base = { contractVersion: 1 as const, requestId: request.requestId };
  const visible = (s: Session) =>
    projects.has(s.targetId) &&
    (!request.targetId || s.targetId === request.targetId) &&
    (!request.targetIds || request.targetIds.includes(s.targetId));
  const thread = (s: Session) => {
    const t = journal.thread(s.id);
    return {
      externalThreadId: s.id,
      title: s.title,
      targetId: s.targetId,
      targetName: projects.get(s.targetId)!.name,
      status: s.state === "blocked" ? "failed" : t.interaction ? "waiting_for_input" : s.state,
      archived: !!t.archived,
      updatedAt: s.updatedAt,
    };
  };
  try {
    let result: Record<string, unknown>;
    const limit = request.maxBytes ?? 32768;
    const fits = () => Buffer.byteLength(JSON.stringify(result)) <= limit;
    if (request.kind === "search") {
      const threads = journal
        .sessions(!!request.includeFailed)
        .filter(visible)
        .map(thread)
        .filter(
          (t) => (request.includeArchived || !t.archived) && t.title.toLowerCase().includes(request.query?.toLowerCase() ?? ""),
        );
      const offset = Number(request.cursor ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error();
      const page = threads.slice(offset, offset + (request.limit ?? 50));
      result = {
        kind: "search",
        threads: page,
        nextCursor: offset + page.length < threads.length ? String(offset + page.length) : undefined,
      };
      while (page.length > 1 && !fits()) {
        page.pop();
        result.nextCursor = String(offset + page.length);
        result.truncated = true;
      }
    } else {
      const s = journal.session(request.externalThreadId!);
      if (!s || !visible(s)) throw new Error();
      const t = journal.thread(s.id);
      const sections = new Set(request.sections ?? ["summary"]);
      result = {
        kind: "inspect",
        thread: {
          ...thread(s),
          turnId: t.turnId || undefined,
          providerId: t.harness,
          model: t.receipt?.actualModel,
          reasoningLevel: t.options?.reasoningLevel,
        },
      };
      const showOutput = sections.has("output") || sections.has("summary");
      const events = showOutput || sections.has("timeline") || sections.has("outline") ? journal.timeline(s.id) : [];
      if (showOutput) {
        const output = t.output ?? "";
        const last = events.findLast(e => e.status === "idle" || e.status === "pr_opened" || e.status === "failed");
        const redact = last && last.status !== "failed" ? redactContent : redactDiagnostic;
        result.output = { text: redact(output), truncated: output.length === 32000 };
      }
      if (sections.has("timeline") || sections.has("outline")) {
        // Older workers could persist partially normalized failures.
        const timeline = events.map(e => ({
          seq: e.seq, status: e.status, at: e.at,
          summary: e.status === "failed" && typeof e.summary === "string" ? redactDiagnostic(e.summary) : e.summary,
        }));
        if (sections.has("timeline")) {
          const items = timeline.filter(e => !request.timelineCursor || Number(e.seq) < Number(request.timelineCursor));
          result.timeline = {
            items: items.slice(-10),
            truncated: items.length > 10,
            nextCursor: items.length > 10 ? String(items.at(-10)!.seq) : undefined,
          };
        }
        if (sections.has("outline"))
          result.outline = timeline.slice(-5).map(e => ({ seq: e.seq, summary: e.summary ?? e.status }));
      }
      if (sections.has("interactions")) result.interactions = t.interaction ? [t.interaction] : [];
      if (sections.has("queue"))
        result.queue = journal
          .queued(s.id)
          .map((q) => ({ id: q.id, text: redactContent(q.command.text), createdAt: q.createdAt }));
      if (sections.has("context")) result.context = { receipt: t.receipt, compact: t.compact };
      if (sections.has("diff")) {
        const target = projects.get(s.targetId)!;
        await checkSessionDirectory(target, s.cwd, root, signal);
        result.diff = target.git ? await diff(s.cwd, request.diffPath) : { files: [] };
      }
    }
    // Measure the actual encoded response, including JSON escaping and multibyte characters.
    const output = result.output as { text: string; truncated: boolean } | undefined;
    const text = output?.text;
    if (output) output.text = "";
    for (const section of ["timeline", "outline", "diff", "queue", "interactions"]) {
      if (fits()) break;
      if (section in result) {
        delete result[section];
        result.truncated = true;
      }
    }
    if (output && text) output.text = text;
    if (output && !fits()) {
      const chars = Array.from(output.text);
      output.truncated = true;
      let lo = 0, hi = chars.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        output.text = chars.slice(chars.length - mid).join("");
        if (fits()) lo = mid;
        else hi = mid - 1;
      }
      output.text = chars.slice(chars.length - lo).join("");
    }
    if (!fits()) throw new Error();
    return { ...base, ok: true, result };
  } catch {
    return { ...base, ok: false, errorCode: "unavailable", errorMessage: "The requested session detail is unavailable." };
  }
}
