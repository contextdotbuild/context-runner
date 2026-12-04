import assert from "node:assert/strict";
import { chmod, link, lstat, mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { McpClient, TargetWithdrawn } from "../dist/mcp.js";
import { authorize, loadConnection, revoke, runnerEndpoint } from "../dist/oauth.js";
import { Secrets } from "../dist/secrets.js";
import { command, mock, temporary } from "./helpers.mjs";

const signal = () => AbortSignal.timeout(5000);
const syncInput = { contractVersion: 1, runnerKind: "codex", runnerName: "Test", workspaces: [], claimLimit: 0 };

async function connected(t) {
  const { state, url } = await mock(t);
  let opened;
  const connection = await authorize(fetch, url, "Fixture", uri => { opened = fetch(uri); }, signal());
  assert.equal((await opened).status, 200);
  return { connection, state, url };
}

test("OAuth registers a loopback redirect and exchanges a valid S256 PKCE code", async t => {
  const { connection, state, url } = await connected(t);
  assert.equal(state.pkce, true);
  assert.equal(loadConnection(JSON.stringify(connection)).runnerUrl, url);
  assert.equal(state.codes.size, 0);
  assert.equal(await revoke(fetch, connection, signal()), true);
  assert.equal(state.revoked, true);
});

test("OAuth ignores an invalid or duplicate state and accepts the legitimate callback", async t => {
  const { state, url } = await mock(t);
  let browser;
  await authorize(fetch, url, "Fixture", uri => {
    browser = (async () => {
      const auth = new URL(uri);
      const redirect = new URL(auth.searchParams.get("redirect_uri"));
      redirect.searchParams.set("state", "wrong");
      redirect.searchParams.set("code", "synthetic");
      assert.equal((await fetch(redirect)).status, 400);
      redirect.searchParams.set("state", auth.searchParams.get("state"));
      redirect.searchParams.append("state", auth.searchParams.get("state"));
      assert.equal((await fetch(redirect)).status, 400);
      assert.equal((await fetch(auth)).status, 200);
    })();
    browser.catch(() => undefined);
  }, signal());
  await browser;
  assert.equal(state.pkce, true);
});

test("OAuth refuses cross-origin metadata and insecure remote runner URLs", async t => {
  const { url } = await mock(t);
  assert.throws(() => runnerEndpoint("http://example.com/mcp/runner"), /HTTPS/);
  assert.throws(() => runnerEndpoint("https://username@example.com/mcp/runner"), /HTTPS/);
  assert.throws(() => runnerEndpoint("https://example.com/mcp/runner?other=1"), /end in/);
  let requests = 0;
  const mismatched = async () => {
    requests++;
    return Response.json({ resource: url, authorization_servers: ["https://unexpected.example"] });
  };
  await assert.rejects(authorize(mismatched, url, "Fixture", () => assert.fail(), signal()), /different origin/);
  assert.equal(requests, 1);
});

test("MCP negotiates SSE, rotates an expired token, and saves the new grant", async t => {
  const { connection, state } = await connected(t);
  state.rotate = true;
  state.sse = true;
  const saved = [];
  const mcp = new McpClient(fetch, connection, async value => { saved.push(value); });
  assert.equal((await mcp.sync(syncInput, signal())).connectionId, "fixture-connection");
  assert.equal(state.refreshes, 1);
  assert.equal(saved.length, 1);
  assert.equal(await revoke(fetch, saved[0], signal()), true);
});

for (const refusal of ["model", "tool", "rpc"]) {
  test(`MCP downgrades run options after a legacy ${refusal} schema refusal without dropping claims`, async t => {
    const { connection, state } = await connected(t);
    const mcp = new McpClient(fetch, connection, async () => assert.fail());
    const runOptions = { supportsModel: true, supportsReasoningLevel: true, supportsBaseBranch: true };
    const input = { ...syncInput, claimLimit: 1, runOptions };
    const claimed = command("target");
    state.commands.push(claimed);
    state.rejectRunOptions = refusal;
    assert.equal((await mcp.sync(input, signal())).commands[0].outboxId, claimed.outboxId);
    assert.deepEqual(state.syncs[0].runOptions, runOptions);
    const originalOptions = { supportsReasoningLevel: true, supportsBaseBranch: true };
    assert.deepEqual(state.syncs[1].runOptions, originalOptions);
    const accepted = refusal === "model" ? originalOptions : undefined;
    assert.deepEqual(state.syncs.at(-1).runOptions, accepted);
    assert.equal(state.syncs.at(-1).claimLimit, 1);
    await mcp.sync(input, signal());
    assert.equal(state.syncs.length, refusal === "model" ? 3 : 4);
    assert.deepEqual(state.syncs.at(-1).runOptions, accepted);
  });
}

test("MCP refuses legacy sync replies without disabled targets", async t => {
  const { connection, state } = await connected(t);
  state.legacy = true;
  const mcp = new McpClient(fetch, connection, async () => assert.fail());
  await assert.rejects(mcp.sync(syncInput, signal()), /does not support runner project privacy/);
  assert.equal(state.syncs.length, 1);
  assert.equal("openThreads" in state.syncs[0], false);
});

test("MCP classifies all three permanent report refusals and preserves Retry-After", async t => {
  const { connection, state } = await connected(t);
  const mcp = new McpClient(fetch, connection, async () => assert.fail());
  const report = { contractVersion: 1, outboxId: "test", taskId: "task", reportId: "receipt", status: "failed", summary: "Test" };
  for (const code of ["runner_report_unavailable", "runner_command_required", "runner_access_withdrawn"]) {
    state.terminal.set("test", code);
    await assert.rejects(mcp.report(report, signal()), error =>
      error.definitive && (code !== "runner_access_withdrawn" || error instanceof TargetWithdrawn));
  }
  state.retryAfter = "25";
  await assert.rejects(mcp.report(report, signal()), error => !error.definitive && error.retryAfterMs === 25_000);
});

test("secret rotation is atomic and every readable version is owner-only", async t => {
  const root = await temporary(t);
  const location = join(root, "secrets");
  const secrets = new Secrets(location);
  await secrets.write("synthetic-first");
  const file = join(location, "credentials");
  const first = await stat(file);
  await secrets.write("synthetic-second");
  const second = await lstat(file);
  assert.notEqual(first.ino, second.ino);
  assert.equal(second.mode & 0o777, 0o600);
  assert.equal((await stat(location)).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(location), ["credentials"]);
  assert.equal(await secrets.read(), "synthetic-second");
  await secrets.clear();
  assert.equal(await secrets.read(), undefined);
});

test("a verified Ubuntu 0775 user-private group is accepted", { skip: process.platform !== "linux" }, async t => {
  const root = await temporary(t);
  await chmod(root, 0o775);
  const uid = process.getuid();
  const gid = process.getgid();
  const readAccounts = file => Promise.resolve(file === "/etc/passwd"
    ? `owner:x:${uid}:${gid}:Owner:/home/owner:/bin/sh\n` : `owner:x:${gid}:owner\n`);
  const secrets = new Secrets(join(root, "secrets"), readAccounts);
  await secrets.write("synthetic");
  assert.equal(await secrets.read(), "synthetic");
  assert.equal((await stat(root)).mode & 0o777, 0o775);
});

test("a group-writable path with a shared primary or supplemental group is rejected", { skip: process.platform !== "linux" }, async t => {
  const root = await temporary(t);
  await chmod(root, 0o775);
  const uid = process.getuid();
  const gid = process.getgid();
  const own = `owner:x:${uid}:${gid}:Owner:/home/owner:/bin/sh\n`;
  const another = `other:x:${uid + 1}:${gid}:Other:/home/other:/bin/sh\n`;
  for (const [users, groups] of [[own + another, `owner:x:${gid}:\n`], [own, `owner:x:${gid}:other\n`]]) {
    const secrets = new Secrets(join(root, "secrets"), file => Promise.resolve(file === "/etc/passwd" ? users : groups));
    await assert.rejects(secrets.write("synthetic"), /unsafe/);
  }
});

test("symlink ancestors, symlink files, hard links, and group-readable credentials are rejected", async t => {
  const root = await temporary(t);
  const real = join(root, "real");
  await mkdir(real, { mode: 0o700 });
  const alias = join(root, "alias");
  await symlink(real, alias, "dir");
  await assert.rejects(new Secrets(join(alias, "secrets")).write("synthetic"), /unsafe/);
  const host = join(root, "outside");
  await writeFile(host, "outside", { mode: 0o600 });
  const store = new Secrets(real);
  const target = join(real, "credentials");
  await symlink(host, target);
  await assert.rejects(store.read());
  await store.clear();
  await link(host, target);
  await assert.rejects(store.read(), /unsafe/);
  await store.clear();
  await writeFile(target, "bad mode", { mode: 0o640 });
  await assert.rejects(store.read(), /unsafe/);
  assert.equal(await readFile(host, "utf8"), "outside");
});

test("MCP retries saving a rotated grant before sending any request with it", async t => {
  const { connection, state } = await connected(t);
  state.rotate = true;
  let saves = 0;
  const client = new McpClient(fetch, connection, async () => {
    if (++saves === 1) throw new Error("fixture: storage temporarily unavailable");
  });
  await assert.rejects(client.sync(syncInput, signal()), /storage temporarily unavailable/);
  assert.equal(state.syncs.length, 0);
  await client.sync(syncInput, signal());
  assert.equal(saves, 2);
  assert.equal(state.refreshes, 1);
});
