import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { bounded, record, RunnerError } from "./protocol.js";

export const production = "https://app.context.build/mcp/runner";
export const staging = "https://staging.context.build/mcp/runner";
export type Fetch = typeof fetch;
type Tokens = { access_token: string; refresh_token?: string };
export type Connection = {
  runnerUrl: string;
  clientId: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  tokens: Tokens;
};

function endpoint(raw: unknown) {
  const url = bounded(raw, 2048) ? URL.parse(raw) : null;
  if (url && !url.username && !url.password && !url.hash &&
      (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))) return url;
  throw new RunnerError("Use an HTTPS Context runner URL or an HTTP loopback test endpoint.");
}

export function runnerEndpoint(raw: string) {
  const url = endpoint(raw);
  if (url.pathname !== "/mcp/runner" || url.search) {
    throw new RunnerError("The Context runner URL must end in /mcp/runner.");
  }
  return url.href;
}

function localEndpoint(raw: unknown, origin: string) {
  const url = endpoint(raw);
  if (url.origin !== origin) throw new RunnerError("Context OAuth metadata points to a different origin.");
  return url.href;
}

export async function request(fetcher: Fetch, url: string, init: RequestInit, signal: AbortSignal) {
  return fetcher(url, {
    ...init, redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
  }).catch(() => {
    throw new RunnerError("Could not reach Context. The runner will retry when the connection returns.");
  });
}

export async function responseJson(response: Response): Promise<unknown> {
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  if (!reader) return undefined;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(text) as unknown;
      text += value;
      if (text.length > 4_194_304) break;
    }
  } catch {
    // Response bodies can contain credentials and should never reach diagnostics.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return undefined;
}

async function metadata(fetcher: Fetch, url: string, init: RequestInit, signal: AbortSignal) {
  const response = await request(fetcher, url, init, signal);
  if (response.ok) return record(await responseJson(response));
  await response.body?.cancel();
  throw new RunnerError(`Context OAuth discovery or registration failed (HTTP ${response.status}).`);
}

function tokenFields(value: unknown): Tokens {
  const { access_token, refresh_token } = record(value);
  if (!bounded(access_token, 16_384) || (refresh_token !== undefined && !bounded(refresh_token, 16_384))) {
    throw new RunnerError("Context returned invalid OAuth tokens.");
  }
  return { access_token, refresh_token };
}

export function loadConnection(value: string): Connection {
  let body: unknown;
  try { body = JSON.parse(value); } catch { throw new RunnerError("The saved Context authorization is invalid."); }
  const { runnerUrl, clientId, tokenEndpoint, revocationEndpoint, tokens } = record(body);
  const resource = runnerEndpoint(typeof runnerUrl === "string" ? runnerUrl : "");
  const origin = new URL(resource).origin;
  if (!bounded(clientId, 1024)) throw new RunnerError("The saved Context authorization is invalid.");
  return {
    runnerUrl: resource, clientId, tokens: tokenFields(tokens),
    tokenEndpoint: localEndpoint(tokenEndpoint, origin),
    revocationEndpoint: revocationEndpoint === undefined ? undefined : localEndpoint(revocationEndpoint, origin),
  };
}

async function grant(
  fetcher: Fetch, tokenEndpoint: string, fields: Record<string, string>, signal: AbortSignal,
): Promise<Tokens> {
  const response = await request(fetcher, tokenEndpoint, { method: "POST", body: new URLSearchParams(fields) }, signal);
  const body = record(await responseJson(response));
  if (body.error === "invalid_grant" && [400, 401].includes(response.status)) {
    throw new RunnerError("Context authorization expired or was withdrawn. Disconnect and reconnect.", true);
  }
  if (!response.ok) throw new RunnerError(`Context OAuth request failed (HTTP ${response.status}).`);
  if (typeof body.token_type !== "string" || body.token_type.toLowerCase() !== "bearer") {
    throw new RunnerError("Context returned an unsupported OAuth token type.");
  }
  return tokenFields(body);
}

function matchesState(values: string[], state: string) {
  if (values.length !== 1) return false;
  const actual = Buffer.from(values[0]);
  const expected = Buffer.from(state);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function callbackListener(state: string, signal: AbortSignal) {
  const reply = Promise.withResolvers<string>();
  // The callback may time out while OAuth discovery is still in progress.
  void reply.promise.catch(() => undefined);
  const server = createServer((req, res) => {
    const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    const callback = URL.parse(req.url ?? "", `http://${host}`);
    if (req.method !== "GET" || req.headers.host !== host || callback?.host !== host || callback.pathname !== "/callback") {
      res.writeHead(404).end();
      return;
    }
    res.setHeader("cache-control", "no-store");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("content-type", "text/plain; charset=utf-8");
    if (!matchesState(callback.searchParams.getAll("state"), state)) {
      res.writeHead(400).end("This link does not match the current Context connection attempt.");
      return;
    }
    const codes = callback.searchParams.getAll("code");
    if (callback.searchParams.has("error") || codes.length !== 1 || !bounded(codes[0], 4096)) {
      res.writeHead(400).end("Context authorization was declined or expired.");
      reply.reject(new RunnerError("Context did not grant authorization."));
      return;
    }
    res.end("Authorization received. Return to your terminal for setup status.");
    reply.resolve(codes[0]);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const abort = () => reply.reject(new RunnerError("Context authorization ended. Run connect again."));
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  return {
    uri: `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`,
    code: reply.promise,
    close() {
      signal.removeEventListener("abort", abort);
      server.close();
      server.closeAllConnections();
    },
  };
}

export async function authorize(
  fetcher: Fetch, runnerUrl: string, name: string, openBrowser: (url: string) => void, shutdown: AbortSignal,
): Promise<Connection> {
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(300_000)]);
  const resource = runnerEndpoint(runnerUrl);
  const origin = new URL(resource).origin;
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const callback = await callbackListener(state, signal);
  try {
    const discovery = await metadata(fetcher, origin + "/.well-known/oauth-protected-resource/mcp/runner", {}, signal);
    if (discovery.resource !== resource || !Array.isArray(discovery.authorization_servers)) {
      throw new RunnerError("Context OAuth discovery returned a different runner resource.");
    }
    const issuer = new URL(localEndpoint(discovery.authorization_servers[0], origin));
    const auth = await metadata(fetcher, origin + "/.well-known/oauth-authorization-server" +
      issuer.pathname.replace(/\/$/, ""), {}, signal);
    if ((auth.issuer !== undefined && endpoint(auth.issuer).href !== issuer.href) ||
      !Array.isArray(auth.code_challenge_methods_supported) || !auth.code_challenge_methods_supported.includes("S256")) {
      throw new RunnerError("Context OAuth metadata does not match the issuer or support PKCE S256.");
    }
    const authorization = new URL(localEndpoint(auth.authorization_endpoint, origin));
    const registration = localEndpoint(auth.registration_endpoint, origin);
    const tokenEndpoint = localEndpoint(auth.token_endpoint, origin);
    const revocationEndpoint = auth.revocation_endpoint === undefined ? undefined : localEndpoint(auth.revocation_endpoint, origin);
    const client = await metadata(fetcher, registration, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: name, redirect_uris: [callback.uri], token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
      }),
    }, signal);
    if (!bounded(client.client_id, 1024) ||
      (client.token_endpoint_auth_method !== undefined && client.token_endpoint_auth_method !== "none") ||
      (client.redirect_uris !== undefined && (!Array.isArray(client.redirect_uris) || !client.redirect_uris.includes(callback.uri)))) {
      throw new RunnerError("Context returned an incompatible OAuth client registration.");
    }
    const scopes = discovery.scopes_supported ?? auth.scopes_supported;
    if (Array.isArray(scopes) && !scopes.includes("offline_access")) {
      throw new RunnerError("Context does not offer persistent runner authorization.");
    }
    for (const [key, value] of Object.entries({
      response_type: "code", client_id: client.client_id, redirect_uri: callback.uri, state,
      scope: "offline_access", resource, code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    })) authorization.searchParams.set(key, value);
    openBrowser(authorization.href);
    const tokens = await grant(fetcher, tokenEndpoint, {
      grant_type: "authorization_code", client_id: client.client_id, redirect_uri: callback.uri,
      code: await callback.code, code_verifier: verifier, resource,
    }, signal);
    if (!tokens.refresh_token) throw new RunnerError("Context did not grant persistent runner authorization.");
    return { runnerUrl: resource, clientId: client.client_id, tokenEndpoint, revocationEndpoint, tokens };
  } finally {
    callback.close();
  }
}

export async function refresh(fetcher: Fetch, connection: Connection, signal: AbortSignal) {
  const previous = connection.tokens.refresh_token;
  if (!previous) throw new RunnerError("Context authorization expired. Disconnect and reconnect.", true);
  const tokens = await grant(fetcher, connection.tokenEndpoint, {
    grant_type: "refresh_token", client_id: connection.clientId,
    refresh_token: previous, resource: connection.runnerUrl,
  }, signal);
  return { ...connection, tokens: { ...tokens, refresh_token: tokens.refresh_token ?? previous } };
}

export async function revoke(fetcher: Fetch, connection: Connection, signal: AbortSignal) {
  if (!connection.revocationEndpoint) return false;
  const refreshToken = connection.tokens.refresh_token;
  const response = await request(fetcher, connection.revocationEndpoint, {
    method: "POST", body: new URLSearchParams({
      token: refreshToken ?? connection.tokens.access_token, client_id: connection.clientId,
      token_type_hint: refreshToken ? "refresh_token" : "access_token",
    }),
  }, signal);
  await response.body?.cancel();
  return response.ok;
}
