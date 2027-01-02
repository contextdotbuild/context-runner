// The proof that a connected runner installs a newer release by itself, on real launchd and systemd. CI runs it on
// Linux on our own runner, never on a person's computer: connect from PROOF_FROM against a stand-in Context, make the update
// check due, and check that the background service moves to the newest release tag on the same connection.
//   PROOF_FROM=github:contextdotbuild/factory#v0.3.0 node --test test/self-update-proof.mjs
//   PROOF_FROM=head:0.3.0 node --test test/self-update-proof.mjs   (this checkout's code, labelled as an older version)
import assert from "node:assert/strict";
import { copyRuntime } from "../dist/runtime.js";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { binaries, exec, mock, until } from "./helpers.mjs";

const from = process.env.PROOF_FROM;
const repository = "https://github.com/contextdotbuild/factory.git";
const fromVersion = /(?:#v|^head:)(\d+\.\d+\.\d+)$/.exec(from ?? "")?.[1];
const fromHead = from?.startsWith("head:");

/** The newest plain release tag, read from Git rather than the API the runner itself uses. */
async function newestTag() {
  const { stdout } = await exec("git", ["ls-remote", "--tags", "--refs", repository, "v*"]);
  const versions = stdout.split("\n").map(line => /refs\/tags\/v(\d+)\.(\d+)\.(\d+)$/.exec(line)).filter(Boolean)
    .map(match => match.slice(1).map(Number));
  versions.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  return versions.at(-1)?.join(".");
}

/** This checkout's code as a package that says it is `version`, so a newer release tag exists for it to install. */
async function labelled(version) {
  const folder = await mkdtemp(join(tmpdir(), "context-runner-head-"));
  await cp(new URL("../dist", import.meta.url), join(folder, "dist"), { recursive: true });
  await cp(new URL("../craft", import.meta.url), join(folder, "craft"), { recursive: true });
  await copyRuntime(folder);
  await writeFile(join(folder, "package.json"), JSON.stringify({ type: "module", version }));
  return join(folder, "dist", "cli.js");
}

function npx(spec, args, env, cwd) {
  return new Promise((resolve, reject) => {
    const child = spec.endsWith("cli.js") ? spawn(process.execPath, [spec, ...args], { env, cwd, stdio: ["ignore", "pipe", "pipe"] })
      : spawn("npx", ["--yes", spec, ...args], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let opened = false;
    const read = data => {
      output += data;
      const link = /^(http:\/\/127\.0\.0\.1:\d+\/authorize\?\S+)$/m.exec(output)?.[1];
      if (link && !opened) {
        opened = true;
        fetch(link).then(response => response.text()).catch(() => undefined);
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve(output) : reject(new Error(`npx ${args[0]} exited ${code}:\n${output}`)));
  });
}

test("a connected runner installs the newest release tag by itself and keeps its connection", { skip: !fromVersion, timeout: 900_000 }, async t => {
  const newest = await newestTag();
  const start = fromHead ? await labelled(fromVersion) : from;
  assert.ok(newest && newest !== fromVersion, `This proof needs a release tag newer than v${fromVersion}.`);
  // Disconnect first, while the stand-in Context still answers, then remove the files.
  const root = await realpath(await mkdtemp(join(tmpdir(), "context-runner-self-update-")));
  let env = process.env;
  t.after(async () => {
    // The newest release disconnects: it waits for launchd to finish taking the service down.
    await npx(`github:contextdotbuild/factory#v${newest}`, ["disconnect"], env, tmpdir()).catch(error => t.diagnostic(String(error)));
    await rm(root, { recursive: true, force: true });
  });
  const project = join(root, "Code", "work", "sample-mobile");
  await mkdir(project, { recursive: true });
  await exec("git", ["-C", project, "init", "-q", "-b", "main"]);
  await exec("git", ["-C", project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-q", "--allow-empty", "-m", "fixture"]);
  const shim = await binaries(root);
  const { state, url } = await mock(t);
  env = { ...process.env, PATH: shim.path };
  const runner = process.env.CONTEXT_RUNNER_HOME ?? join(homedir(), ".context-runner");
  const health = async () => JSON.parse(await readFile(join(runner, "status.json"), "utf8").catch(() => "{}"));
  const grant = async () => createHash("sha256").update(await readFile(join(runner, "secrets", "credentials"))).digest("hex");

  const connected = await npx(start, ["connect", "claude", "--name", "Self-update proof", "--url", url], env, project);
  assert.match(connected, /background service checked in with Context/);
  const { id } = JSON.parse(await readFile(join(runner, "config.json"), "utf8"));
  const label = process.platform === "darwin" ? `build.context.runner.${id}` : `context-runner-${id}.service`;
  const before = await until(async () => { const value = await health(); return value.version === fromVersion && value.checkedAt && value; }, 60_000);
  const sign = await grant();
  const registrations = state.clients.size;

  // The service waits at least ten minutes after it starts before checking. Make that check due now.
  await writeFile(join(runner, "updates.json"), JSON.stringify({ nextCheckAt: 0, failures: 0 }), { mode: 0o600 });
  if (process.platform === "darwin") await exec("/bin/launchctl", ["kill", "SIGHUP", `gui/${process.getuid()}/${label}`]);
  else await exec("systemctl", ["--user", "kill", "--kill-whom=main", "--signal=HUP", label]);

  const after = await until(async () => { const value = await health(); return value.version === newest && value.checkedAt && value; }, 600_000)
    .catch(async error => {
      // Say what the service was doing when the wait ran out: its own log, its update state and its last check-in.
      const log = process.platform === "darwin" ? await readFile(join(runner, "runner.log"), "utf8").catch(() => "")
        : (await exec("journalctl", ["--user", "--unit", label, "--lines", "200", "--no-pager"]).catch(() => ({ stdout: "" }))).stdout;
      t.diagnostic("service log (last lines):\n" + log.split("\n").slice(-60).join("\n").replace(/http:\/\/127\.0\.0\.1:\S+/g, "[stand-in Context]"));
      t.diagnostic("updates.json: " + await readFile(join(runner, "updates.json"), "utf8").catch(() => "missing"));
      t.diagnostic("status.json: " + JSON.stringify(await health()));
      t.diagnostic("GitHub API allowance for this machine: " + await fetch("https://api.github.com/rate_limit", { headers: { "user-agent": "context-runner-proof" } })
        .then(response => response.json()).then(body => JSON.stringify(body.resources?.core ?? body)).catch(error => String(error)));
      t.diagnostic("launch.mjs release: " + ((await readFile(join(runner, "launch.mjs"), "utf8").catch(() => "")).match(/release = "([^"]+)"/)?.[1] ?? "unknown"));
      throw error;
    });
  assert.notEqual(after.pid, before.pid);
  assert.equal(after.connectionId, before.connectionId);
  assert.equal(await grant(), sign, "the stored sign-in is the same");
  assert.equal(state.clients.size, registrations, "no new authorization");
  const launcher = await readFile(join(runner, "launch.mjs"), "utf8");
  assert.match(launcher, new RegExp(`const release = "${newest.replaceAll(".", "\\.")}-[a-f0-9]{8}";`));
  const updates = JSON.parse(await readFile(join(runner, "updates.json"), "utf8"));
  assert.equal(updates.failures, 0);
  assert.ok(updates.nextCheckAt > Date.now() + 60 * 60_000, "the next check is hours away");
  t.diagnostic("GitHub API allowance for this machine: " + await fetch("https://api.github.com/rate_limit", { headers: { "user-agent": "context-runner-proof" } })
    .then(response => response.json()).then(body => JSON.stringify(body.resources?.core ?? body)).catch(error => String(error)));
  t.diagnostic(JSON.stringify({ platform: process.platform, from: fromVersion, to: newest, service: label,
    before: before.pid, after: after.pid, sameConnection: true, sameSignIn: true }));
});
