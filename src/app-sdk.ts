import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { validateAppManifest, type AppKind, type AppManifest } from "./app-manifest.js";

export type GateRequest = Pick<IncomingMessage, "method" | "url" | "headers">;
export type GateConfig = { key: Uint8Array; firmId: string; appId: string; kind: AppKind };
export type BridgeConfig = Omit<GateConfig, "kind"> & {
  manifest: AppManifest;
  manifestId: string;
  bridgeUrl?: string;
};

function deny(): never {
  throw new Error("Invalid Context Auth Gate request");
}

function authenticate(req: GateRequest, config: GateConfig) {
  function header(name: string): string {
    const value = req.headers[name];
    if (typeof value !== "string" || /[\r\n,]/.test(value)) deny();
    return value;
  }
  const method = req.method?.toUpperCase();
  const path = req.url;
  const host = header("host").toLowerCase();
  const userId = header("x-context-user-id");
  const firmId = header("x-context-firm-id");
  const appId = header("x-context-app-id");
  const role = header("x-context-role");
  const ts = header("x-context-auth-ts");
  const theme = header("x-context-theme");
  const delegatedToken = header("x-context-delegated-token");
  const visitorKey = header("x-context-visitor-key");
  const publicOrigin = header("x-context-public-origin");
  const sig = header("x-context-auth-sig");
  if (!method || !path?.startsWith("/") || /[\r\n]/.test(method + path) || !host ||
      !firmId || firmId !== config.firmId || !appId || appId !== config.appId ||
      config.key.byteLength !== 32 || !/^[a-f0-9]{64}$/.test(sig) || !/^\d+$/.test(ts) ||
      !Number.isSafeInteger(Number(ts)) || Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) > 30) deny();

  // services/team-server-host/auth-gate.mjs signs the original request target, including query.
  const tuple = [method, path, host, userId, firmId, appId, role, ts, theme, delegatedToken, visitorKey, publicOrigin];
  const expected = createHmac("sha256", config.key).update(tuple.join("\n")).digest();
  if (!timingSafeEqual(expected, Buffer.from(sig, "hex"))) deny();
  if (config.kind === "public_website") {
    if (role !== "public" || userId || delegatedToken || theme) deny();
  } else if ((config.kind !== "internal_app" && config.kind !== "mobile_app") || !userId.trim() || !role.trim() || role === "public") deny();
  return { identity: { userId, firmId, appId, role, theme }, delegatedToken, visitorKey, publicOrigin };
}

// Keep credentials out of the object a server might serialize into a page.
export function verifyAuthGate(req: GateRequest, config: GateConfig) {
  return authenticate(req, config).identity;
}

export type Client = { id: string; name: string };
export type LeadInput = { name: string; email: string; message?: string };
export type Lead = LeadInput & { id: string };
export type WorkInput = { title: string; description?: string };
export type WorkItem = WorkInput & { id: string; status: string };
export type LibraryPage = { id: string; title: string };
export type TeamMember = { id: string; name: string };
export type Proposal = { title: string; description: string; approverId: string };
export type PageOptions = { cursor?: string; limit?: number };
export type Page<T> = { items: T[]; cursor?: string | null };

export class BridgeError extends Error {
  constructor(readonly status: number) {
    super("Context App Data Bridge returned HTTP " + status);
  }
}

export function createAppClient(req: GateRequest, options: BridgeConfig) {
  const { scopes, kind } = validateAppManifest(options.manifest);
  const { key, appId, firmId, manifestId } = options;
  const gate = { key, appId, firmId, kind };
  const identity = verifyAuthGate(req, gate);
  const base = new URL(options.bridgeUrl ?? process.env.CONTEXT_APP_BRIDGE_URL ?? "");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if (!manifestId?.trim() || base.username || base.password || base.search || base.hash ||
      !(base.protocol === "https:" || (local && base.protocol === "http:"))) {
    throw new Error("Expected a manifest ID and a secure Context App Data Bridge URL");
  }

  async function call<T>(allowed: boolean, route: string, args: object): Promise<T> {
    if (!allowed) throw new Error("Permission missing from context-app.json");
    const { delegatedToken, visitorKey, publicOrigin, identity: current } = authenticate(req, gate);
    if (current.userId !== identity.userId) deny();
    const headers: Record<string, string> = {
      "content-type": "application/json", "x-context-app-id": appId,
      "x-context-firm-id": firmId, "x-context-manifest-id": manifestId,
    };
    if (route === "public/leads") {
      if (kind !== "public_website" || !visitorKey.trim() || !publicOrigin.trim()) deny();
      headers["x-context-visitor-key"] = visitorKey;
      headers["x-context-public-origin"] = publicOrigin;
    } else {
      if ((kind !== "internal_app" && kind !== "mobile_app") || !delegatedToken.trim()) deny();
      headers.authorization = "Bearer " + delegatedToken;
    }
    const response = await fetch(base.href.replace(/\/$/, "") + "/" + route, {
      method: "POST", headers, body: JSON.stringify(args), redirect: "error", signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new BridgeError(response.status);
    return response.json() as Promise<T>;
  }

  return {
    identity: Object.freeze(identity),
    clients: {
      list: (args: PageOptions = {}) => call<Page<Client>>(scopes.read.includes("clients"), "clients/list", args),
      get: (id: string) => call<Client>(scopes.read.includes("clients"), "clients/get", { id }),
    },
    leads: {
      list: (args: PageOptions = {}) => call<Page<Lead>>(scopes.read.includes("leads"), "leads/list", args),
      get: (id: string) => call<Lead>(scopes.read.includes("leads"), "leads/get", { id }),
      create: (lead: LeadInput) => call<Lead>(scopes.writeInternal.includes("leads.create"), "leads/create", lead),
    },
    work: {
      list: (args: PageOptions = {}) => call<Page<WorkItem>>(scopes.read.includes("work"), "work/list", args),
      open: (work: WorkInput) => call<WorkItem>(scopes.writeInternal.includes("work.open"), "work/open", work),
      update: (id: string, changes: Partial<WorkInput & { status: string }>) =>
        call<WorkItem>(scopes.writeInternal.includes("work.update"), "work/update", { id, changes }),
    },
    library: {
      list: (args: PageOptions = {}) => call<Page<LibraryPage>>(scopes.read.includes("library"), "library/list", args),
      read: (id: string) => call<LibraryPage & { body: string }>(scopes.read.includes("library"), "library/read", { id }),
    },
    team: {
      list: (args: PageOptions = {}) => call<Page<TeamMember>>(scopes.read.includes("team"), "team/list", args),
    },
    approvals: {
      propose: (proposal: Proposal & ({ action: "work.update"; workId: string } | { action: "approvals.propose" })) =>
        call<{ id: string }>(scopes.proposeApprovals.includes(proposal.action), "approvals/propose", proposal),
    },
    publicIntake: {
      async submitLead({ name, email, message }: LeadInput) {
        const receipt = await call<{ accepted: boolean }>(
          scopes.publicIntake.includes("leads.create"), "public/leads", { name, email, message });
        return { accepted: receipt.accepted === true };
      },
    },
  };
}
