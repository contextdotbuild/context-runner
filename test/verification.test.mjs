import assert from "node:assert/strict";
import { mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { authorize } from "../dist/oauth.js";
import { healthy, installRelease, markHealthy, readLauncher, writeLauncher } from "../dist/release.js";
import { privateDirectory } from "../dist/secrets.js";
import { readHealth, saveConfig, statePaths } from "../dist/state.js";
import { rollback, verificationDeadline, verificationWindow } from "../dist/verification.js";
import { exec, mock, temporary, until } from "./helpers.mjs";

async function candidate(t) {
  const paths = statePaths(join(await realpath(await temporary(t)), "state"));
  await privateDirectory(paths.installed, true);
  const previous = "0.1.0";
  const fallback = join(paths.installed, previous, "dist", "cli.js");
  await mkdir(join(paths.installed, previous, "dist"), { recursive: true });
  await writeFile(join(paths.installed, previous, "package.json"), JSON.stringify({ type: "module", version: previous }));
  await writeFile(fallback, 'console.log("fallback");');
  await markHealthy(paths, previous);
  await writeLauncher(paths, { release: previous });
  const { release } = await installRelease(paths);
  const folder = join(paths.installed, release);
  const id = "428516cfcb2f178407af";
  const start = () => exec(process.execPath, [paths.launcher, "_service", paths.root, id], { timeout: 20_000 });
  const pending = join(folder, "pending_verification");
  const checkFallback = async reason => {
    assert.deepEqual(await readLauncher(paths), { release: previous });
    assert.equal(await healthy(paths, release), false);
    const event = JSON.parse(await readFile(join(folder, "rollback.json"), "utf8"));
    assert.ok(event.at > 0);
    assert.deepEqual(event, { event: "release_rollback", candidate: release, previous, reason, at: event.at });
    assert.equal((await start()).stdout, "fallback\n");
  };
  assert.equal(await readFile(pending, "utf8"), "");
  return { paths, release, previous, folder, fallback, pending, start, id, checkFallback };
}

async function connected(t) {
  const fixture = await candidate(t);
  const { paths, id } = fixture;
  const { state, url } = await mock(t);
  await saveConfig(paths, { id, name: "Verification fixture", kind: "codex", projects: [], fullAccess: false,
    path: process.env.PATH, autoUpdate: false });
  const connection = await authorize(fetch, url, "Fixture", uri => { void fetch(uri).catch(() => {}); }, AbortSignal.timeout(8000));
  await paths.secrets.write(JSON.stringify(connection));
  return { ...fixture, state };
}

test("a partial tick keeps the fallback and all older copies until a full authenticated tick and writable runtime", async t => {
  const { paths, id, folder, release, previous, state, fallback, pending } = await connected(t);
  const old = join(paths.installed, "older");
  await mkdir(old);
  await markHealthy(paths, "older");
  state.rejectClaims = true;
  const { run } = await import(pathToFileURL(join(folder, "dist", "runner.js")));
  const stop = new AbortController();
  const service = run(paths, "service", id, stop.signal);
  try {
    await until(async () => (await readHealth(paths))?.error);
    assert.deepEqual(state.syncs.map(sync => sync.claimLimit), [0, 4]);
    assert.equal(await healthy(paths, release), false);
    assert.ok(Number(await readFile(pending, "utf8")) > Date.now());
    assert.equal(await healthy(paths, "older"), true);
    assert.equal(await readFile(fallback, "utf8"), 'console.log("fallback");');
    state.rejectClaims = false;
    await until(() => healthy(paths, release));
    await until(async () => !(await readdir(paths.installed)).includes("older"));
    const health = await readHealth(paths);
    assert.equal(health.connectionId, "fixture-connection");
    assert.equal(health.error, undefined);
    assert.ok(health.checkedAt);
    assert.deepEqual(await readLauncher(paths), { release, previous });
    assert.equal(await readFile(fallback, "utf8"), 'console.log("fallback");');
    assert.deepEqual(await readdir(paths.spool), []);
    await assert.rejects(readFile(pending), { code: "ENOENT" });
  } finally {
    stop.abort();
    await service;
  }
});

test("repeated failed check-ins roll back at the original deadline, even during a retry delay", async t => {
  const { state, pending, start, checkFallback } = await connected(t);
  state.rejectClaims = true;
  await writeFile(pending, String(Date.now() + 9000));
  const { stderr } = await start();
  assert.ok(state.syncs.filter(sync => sync.claimLimit > 0).length >= 2);
  assert.match(stderr, /"reason":"verification_timeout"/);
  await checkFallback("verification_timeout");
});

test("a fatal import failure restores the launcher without relying on the candidate's code", async t => {
  const { folder, start, checkFallback } = await candidate(t);
  await writeFile(join(folder, "dist", "cli.js"), 'throw new Error("broken release");');
  await assert.rejects(start(), error => error.code === 1 && error.stderr.includes('"reason":"startup_failed"'));
  await checkFallback("startup_failed");
});

test("a crash leaving a start marker restores the fallback on the next service start", async t => {
  const { folder, start, checkFallback } = await candidate(t);
  await writeFile(join(folder, "starts"), "1");
  await start();
  await checkFallback("interrupted");
});

test("a service that cannot write status rolls back despite an authenticated check-in", async t => {
  const { paths, state, start, checkFallback } = await connected(t);
  await mkdir(paths.status);
  await start();
  assert.deepEqual(state.syncs.map(sync => sync.claimLimit), [0, 4]);
  await checkFallback("runtime_check_failed");
});

test("verification is bounded across restarts and a superseded candidate cannot undo a later install", async t => {
  const { paths, folder, release, previous } = await candidate(t);
  const before = Date.now();
  const deadline = verificationDeadline(folder);
  assert.ok(deadline >= before + verificationWindow && deadline <= Date.now() + verificationWindow);
  assert.equal(verificationDeadline(folder), deadline);
  const newer = await installRelease(paths);
  rollback(paths.root, release, previous, "startup_failed");
  assert.deepEqual(await readLauncher(paths), { release: newer.release, previous });
});

test("a journal that can be read but rejects writes prevents verification", async t => {
  const { paths, state, start, checkFallback } = await connected(t);
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(paths.journal);
  db.exec(`
    CREATE TABLE scope (connectionId TEXT PRIMARY KEY);
    INSERT INTO scope VALUES ('fixture-connection');
    CREATE TRIGGER refuse BEFORE UPDATE ON scope BEGIN SELECT RAISE(ABORT, 'write refused'); END;
  `);
  db.close();
  await start();
  assert.deepEqual(state.syncs.map(sync => sync.claimLimit), [0, 4]);
  await checkFallback("runtime_check_failed");
});

test("a broken spool at startup rolls back before the first request", async t => {
  const { paths, state, start, checkFallback } = await connected(t);
  await writeFile(paths.spool, "not a directory");
  await start();
  assert.deepEqual(state.syncs, []);
  await checkFallback("startup_failed");
});

test("a definitive connection mismatch rolls back immediately", async t => {
  const { paths, start, checkFallback } = await connected(t);
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(paths.journal);
  db.exec("CREATE TABLE scope (connectionId TEXT PRIMARY KEY); INSERT INTO scope VALUES ('other');");
  db.close();
  await start();
  await checkFallback("check_in_refused");
});

test("a requested service restart resumes the same deadline, while an unexpected exit rolls back", async t => {
  const { paths, folder, release, previous, start, checkFallback } = await candidate(t);
  const cli = join(folder, "dist", "cli.js");
  await writeFile(cli, 'process.emit("SIGTERM");');
  await start();
  assert.deepEqual(await readLauncher(paths), { release, previous });
  const deadline = verificationDeadline(folder);
  await start();
  assert.equal(verificationDeadline(folder), deadline);
  await writeFile(cli, "process.exit(0);");
  await start();
  await checkFallback("interrupted");
});
