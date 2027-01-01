import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { runCanary } from "./canary.js";
import { record } from "./protocol.js";
import { removeFile } from "./secrets.js";
import type { Paths } from "./state.js";

const endpoint = (paths: Paths) => join(paths.root, "factory.sock");

async function read(socket: Socket) {
  socket.setTimeout(30_000, () => socket.destroy(new Error("Control request timed out.")));
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    let body = "";
    socket.on("data", chunk => {
      body += chunk;
      if (body.length > 16384) socket.destroy(new Error("Oversize control request."));
    });
    socket.once("error", reject);
    socket.once("end", () => {
      try { resolve(record(JSON.parse(body))); } catch (error) { reject(error); }
    });
  });
}

/** Only a managed foreground instance listens, inside the private state directory
 * while holding the service lock. Probation never reads the ordinary outbox. */
export async function control(paths: Paths, version: string, probation: boolean, signal: AbortSignal) {
  const enabled = Promise.withResolvers<void>();
  let passed = false;
  let busy = false;
  const pid = process.pid;
  const server = createServer({ allowHalfOpen: true }, async socket => {
    socket.on("error", () => {});
    try {
      const request = await read(socket);
      if (request.version !== version || request.pid !== pid || busy || signal.aborted) throw new Error();
      if (request.action === "enable" && passed) {
        enabled.resolve();
        socket.end(JSON.stringify({ ok: true, version, pid }));
        return;
      }
      const challenge = request.challenge;
      if (request.action !== "canary" || typeof challenge !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(challenge)) {
        throw new Error();
      }
      busy = true;
      passed = false;
      try {
        const receipt = await runCanary({ challenge, signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]) });
        passed = receipt.ok;
        socket.end(JSON.stringify({ ...receipt, pid }));
      } finally { busy = false; }
    } catch { socket.end(JSON.stringify({ ok: false, failedCheck: "identity" })); }
  });
  await removeFile(endpoint(paths));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint(paths), resolve);
  });
  if (!probation || signal.aborted) enabled.resolve();
  signal.addEventListener("abort", () => enabled.resolve(), { once: true });
  console.log(JSON.stringify({ version, pid, probation }));
  await enabled.promise;
  return () => server.close();
}

export async function requestControl(paths: Paths, action: string, args: string[]) {
  const [version, id, challenge] = args;
  const pid = Number(id);
  try {
    if (args.length !== (action === "canary" ? 3 : 2) || !Number.isSafeInteger(pid) || pid <= 1) throw new Error();
    const socket = createConnection(endpoint(paths));
    socket.end(JSON.stringify({ action, version, pid, challenge }));
    const result = await read(socket);
    if (result.version !== version || result.pid !== pid || result.challenge !== challenge) throw new Error();
    if (action === "canary" && result.ok === true && (result.claim !== true || result.followUp !== true ||
        result.cancel !== true || result.unauthorizedRefused !== true)) throw new Error();
    return result;
  } catch {
    return { ok: false, failedCheck: "identity", detail: "Could not verify the candidate instance or receipt." };
  }
}
