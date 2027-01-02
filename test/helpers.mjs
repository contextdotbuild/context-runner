import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";

export const exec = promisify(execFile);

export async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), "context-runner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

export async function binaries(root) {
  const folder = join(root, "fixture bin");
  await mkdir(folder, { recursive: true });
  for (const [name, file] of [["codex", "native.mjs"], ["claude", "native.mjs"], ["xdg-open", "xdg-open.mjs"]]) {
    const dest = join(folder, name);
    await copyFile(new URL("./fixtures/" + file, import.meta.url), dest);
    await chmod(dest, 0o700);
    // The fixture executables are ESM even though their command names have no extension.
  }
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(folder, "package.json"), '{"type":"module"}');
  return { folder, tape: join(folder, "invocations.jsonl"), path: folder + ":" + process.env.PATH };
}

export async function readTape(file) {
  const text = await readFile(file, "utf8").catch(error => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return text.trim() ? text.trim().split("\n").map(JSON.parse) : [];
}

export async function until(read, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await wait(50);
  }
  throw new Error("Timed out waiting for the expected receipt.");
}

export function command(targetId, fields = {}) {
  return {
    kind: "start", outboxId: randomUUID(), taskId: randomUUID(), idempotencyKey: randomUUID(),
    targetId, targetName: "Test project", title: "Test task", authorName: "Test owner",
    text: "Make the requested change.", workUrl: "https://example.test/work", ...fields,
  };
}

async function body(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

export async function mock(t) {
  const state = {
    syncs: [], reports: [], attempts: [], commands: [], disabled: [], revoked: false,
    clients: new Map(), codes: new Map(), pkce: false, refreshes: 0, terminal: new Map(),
    offline: false, legacy: false, sse: false, rotate: false, blockedReports: false, rejectRunOptions: null, rejectFullReport: null, rejectIdentity: false, tooLarge: false,
  };
  const server = createServer(async (req, res) => {
    const origin = "http://127.0.0.1:" + server.address().port;
    const url = new URL(req.url, origin);
    const json = (status, value, headers) => res.writeHead(status, {
      "content-type": "application/json", ...headers,
    }).end(JSON.stringify(value));
    try {
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp/runner") {
        return json(200, { resource: origin + "/mcp/runner", authorization_servers: [origin], scopes_supported: ["offline_access"] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json(200, { issuer: origin, authorization_endpoint: origin + "/authorize",
          registration_endpoint: origin + "/register", token_endpoint: origin + "/token",
          revocation_endpoint: origin + "/revoke", code_challenge_methods_supported: ["S256"] });
      }
      if (url.pathname === "/register") {
        const params = JSON.parse(await body(req));
        const id = randomUUID();
        state.clients.set(id, params);
        return json(201, { client_id: id, redirect_uris: params.redirect_uris, token_endpoint_auth_method: "none" });
      }
      if (url.pathname === "/authorize") {
        const id = url.searchParams.get("client_id");
        const redirect = new URL(url.searchParams.get("redirect_uri"));
        if (!state.clients.get(id)?.redirect_uris.includes(redirect.href) ||
          url.searchParams.get("code_challenge_method") !== "S256" ||
          url.searchParams.get("scope") !== "offline_access" ||
          url.searchParams.get("resource") !== origin + "/mcp/runner") return json(400, {});
        const code = randomUUID();
        state.codes.set(code, { id, challenge: url.searchParams.get("code_challenge"), redirect: redirect.href });
        redirect.searchParams.set("code", code);
        redirect.searchParams.set("state", url.searchParams.get("state"));
        res.writeHead(302, { location: redirect.href }).end();
        return;
      }
      if (url.pathname === "/token") {
        const params = new URLSearchParams(await body(req));
        if (params.get("grant_type") === "refresh_token") {
          if (params.get("refresh_token") !== "fixture-refresh") return json(400, { error: "invalid_grant" });
          state.refreshes++;
          return json(200, { access_token: "fixture-rotated", refresh_token: "fixture-rotated-refresh", token_type: "Bearer" });
        }
        const code = state.codes.get(params.get("code"));
        const challenge = createHash("sha256").update(params.get("code_verifier") ?? "").digest("base64url");
        state.pkce = Boolean(code && code.id === params.get("client_id") &&
          code.challenge === challenge && params.get("redirect_uri") === code.redirect &&
          params.get("resource") === origin + "/mcp/runner");
        if (!state.pkce) return json(400, { error: "invalid_grant" });
        state.codes.delete(params.get("code"));
        return json(200, { access_token: "fixture-access", refresh_token: "fixture-refresh", token_type: "Bearer" });
      }
      if (url.pathname === "/revoke") {
        const params = new URLSearchParams(await body(req));
        state.revoked = ["fixture-refresh", "fixture-rotated-refresh"].includes(params.get("token"));
        return json(state.revoked ? 200 : 400, {});
      }
      if (url.pathname !== "/mcp/runner") return json(404, {});
      if (state.offline) return json(503, {});
      if (state.retryAfter) return json(429, {}, { "retry-after": state.retryAfter });
      if (req.headers.authorization !== "Bearer " + (state.rotate ? "fixture-rotated" : "fixture-access")) {
        return json(401, { error: "invalid_token" });
      }
      const { id, method, params } = JSON.parse(await body(req));
      const rpc = result => {
        const data = { jsonrpc: "2.0", id, result };
        return state.sse ? res.writeHead(200, { "content-type": "text/event-stream" })
          .end("event: message\ndata: " + JSON.stringify(data) + "\n\n") : json(200, data);
      };
      if (method === "initialize") return rpc({ protocolVersion: "2025-11-25" });
      if (method === "notifications/initialized") return res.writeHead(202).end();
      if (params.name === "coding_runner_sync") {
        const input = params.arguments;
        state.syncs.push(input);
        if (state.rejectClaims && input.claimLimit > 0) return json(503, {});
        // A Context from before runner versions refuses both fields, as its strict schema does.
        if (state.rejectIdentity && ("runnerVersion" in input || "abilities" in input)) {
          return rpc({ isError: true, structuredContent: { code: "runner_input_invalid" } });
        }
        if (input.runOptions?.supportsModel && state.rejectRunOptions === "model") {
          return rpc({ isError: true, structuredContent: { code: "runner_input_invalid" } });
        }
        if (input.runOptions && state.rejectRunOptions === "tool") {
          return rpc({ isError: true, structuredContent: { code: "runner_input_invalid" } });
        }
        if (input.runOptions && state.rejectRunOptions === "rpc") {
          return json(200, { jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown field" } });
        }
        return rpc({ structuredContent: {
          contractVersion: 1, connectionId: "fixture-connection", runnerName: input.runnerName,
          ...(state.legacy ? {} : { disabledTargetIds: state.disabled }),
          commands: state.commands.splice(0, input.claimLimit),
        } });
      }
      if (params.name === "coding_runner_report") {
        const report = params.arguments;
        state.attempts.push(report);
        if (state.blockedReports === true || state.blockedReports === report.reportId) return json(503, {});
        // The runner route refuses a request over its 1 MiB cap before reading it.
        if (state.tooLarge === "always" || (state.tooLarge && "fullReport" in report)) return json(413, {});
        // A Context from before the whole report refuses the unknown field, as its strict schema does.
        if (state.rejectFullReport && "fullReport" in report) {
          return state.rejectFullReport === "rpc"
            ? json(200, { jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown field" } })
            : rpc({ isError: true, structuredContent: { code: "runner_input_invalid" } });
        }
        const refusal = state.terminal.get(report.outboxId);
        if (refusal) return rpc({ isError: true, structuredContent: { code: refusal } });
        if (!state.reports.some(item => item.reportId === report.reportId)) state.reports.push(report);
        return rpc({ structuredContent: { contractVersion: 1, taskId: report.taskId } });
      }
      return json(400, {});
    } catch {
      return json(500, {});
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { state, url: "http://127.0.0.1:" + server.address().port + "/mcp/runner" };
}
