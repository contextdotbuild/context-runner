import assert from "node:assert/strict";
import { chmod, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { fullReportLimit, outputDecoder, reportText, summaryLimit } from "../dist/adapters.js";
import { McpClient } from "../dist/mcp.js";
import { authorize } from "../dist/oauth.js";
import { checkSessionDirectory, githubName, nearby, restrictedBy, disabledProjects, nearbyLimit, project, remoteKey, writableGitDirectories } from "../dist/projects.js";
import { compareVersions, installRelease, readLauncher, releaseVersion, writeLauncher } from "../dist/release.js";
import { privateDirectory } from "../dist/secrets.js";
import { statePaths } from "../dist/state.js";
import { newestRelease, npxInstall, releaseRepository, releaseTags, SelfUpdate } from "../dist/updater.js";

/** A Git smart-HTTP reference list, as GitHub sends it for `info/refs?service=git-upload-pack`. */
function advertisement(refs) {
  const line = text => (text.length + 5).toString(16).padStart(4, "0") + text + "\n";
  const sha = "a".repeat(40);
  return line("# service=git-upload-pack") + "0000" +
    refs.map((ref, index) => line(`${sha} ${ref}${index === 0 ? "\0multi_ack side-band-64k" : ""}`)).join("") + "0000";
}
const gitRefs = refs => new Response(advertisement(refs), { headers: { "content-type": "application/x-git-upload-pack-advertisement" } });
import { exec, mock, temporary } from "./helpers.mjs";

const git = (cwd, ...args) => exec("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args]);

async function repo(path, remote) {
  await mkdir(path, { recursive: true });
  await git(path, "init", "-q", "-b", "main");
  await git(path, "commit", "-q", "--allow-empty", "-m", "fixture");
  if (remote) await git(path, "remote", "add", "origin", remote);
  return path;
}

test("a long report keeps its opening and end in 7,500 characters, says it was cut, and is sent whole", () => {
  const text = "Opening line.\n" + "a".repeat(20_000) + "\nFinal verdict: 21 rules checked.";
  const { summary, fullReport } = reportText(text);
  assert.ok(summary.length <= summaryLimit);
  assert.ok(summary.startsWith("Opening line."));
  assert.ok(summary.endsWith("Final verdict: 21 rules checked."));
  assert.match(summary, /\[This report was cut\. [\d,]+ of its 20,047 characters are left out here\.\]/);
  assert.equal(fullReport, text);
  assert.deepEqual(reportText("Short report."), { summary: "Short report." });
  const exact = "b".repeat(summaryLimit);
  assert.deepEqual(reportText(exact), { summary: exact });

  const huge = reportText("c".repeat(fullReportLimit + 10));
  assert.equal(huge.fullReport.length, fullReportLimit);
  assert.match(huge.fullReport, /This report was cut at 200,000 of its 200,010 characters\.\]$/);
  // A cut never splits an emoji into half a character.
  const emoji = reportText("😀".repeat(5000)).summary;
  assert.doesNotMatch(emoji, /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);

  let outcome;
  const decoder = outputDecoder("claude_code", "11111111-1111-4111-8111-111111111111", { session() {}, result: value => { outcome = value; } });
  decoder.push(JSON.stringify({ type: "result", subtype: "success", session_id: "11111111-1111-4111-8111-111111111111",
    result: "x".repeat(9000) + " https://github.com/sample-lab/sample-api/pull/12" }));
  assert.equal(outcome.status, "pr_opened");
  assert.equal(outcome.prUrl, "https://github.com/sample-lab/sample-api/pull/12");
  assert.equal(outcome.fullReport.length, 9049);
});

for (const refusal of ["tool", "rpc"]) {
  test(`a long report still arrives, cut, when Context refuses the whole report (${refusal})`, async t => {
    const { url, state } = await mock(t);
    const connection = await authorize(fetch, url, "Fixture", uri => { void fetch(uri).catch(() => {}); }, AbortSignal.timeout(4000));
    const client = new McpClient(fetch, connection, async () => assert.fail());
    const { summary, fullReport } = reportText("d".repeat(9000));
    const report = { contractVersion: 1, outboxId: "o1", taskId: "t1", reportId: "r1", externalThreadId: "s1", status: "idle", summary, fullReport };
    state.rejectFullReport = refusal;
    await client.report(report, AbortSignal.timeout(4000));
    assert.equal(state.reports.length, 1);
    assert.equal(state.reports[0].summary, summary);
    assert.equal("fullReport" in state.reports[0], false);
    // The runner does not offer the whole report again for a while.
    const before = state.attempts.length;
    await client.report({ ...report, reportId: "r2", outboxId: "o2", taskId: "t2" }, AbortSignal.timeout(4000));
    assert.equal(state.attempts.length, before + 1);

    state.rejectFullReport = null;
    const fresh = new McpClient(fetch, connection, async () => assert.fail());
    await fresh.report({ ...report, reportId: "r3", outboxId: "o3", taskId: "t3" }, AbortSignal.timeout(4000));
    assert.equal(state.reports.at(-1).fullReport, fullReport);
  });
}

test("GitHub names come from the remote without credentials, and other hosts give none", () => {
  assert.equal(githubName("git@github.com:sample-lab/sample-api.git"), "sample-lab/sample-api");
  assert.equal(githubName("https" + "://user:secret@github.com/Sample-Lab/sample.api"), "Sample-Lab/sample.api");
  assert.equal(githubName("ssh://git@github.com:22/sample-lab/sample-api.git/"), "sample-lab/sample-api");
  assert.equal(githubName("https://gitlab.com/sample-lab/sample-api.git"), undefined);
  assert.equal(githubName("https://github.com.evil.test/sample-lab/sample-api"), undefined);
  assert.equal(githubName("git@github.com:sample-lab/sample-api/extra.git"), undefined);
});

test("nearby repositories are shared once each, never from the home folder, and never when removed", async t => {
  const root = await realpath(await temporary(t));
  const home = join(root, "home");
  const work = join(home, "Code", "work");
  const anchor = await project(await repo(join(work, "sample-mobile"), "git@github.com:sample-lab/sample-mobile.git"));
  assert.equal(anchor.description, "GitHub repository sample-lab/sample-mobile");
  const api = await repo(join(work, "sample-api"), "https://github.com/sample-lab/sample-api.git");
  await exec("git", ["clone", "-q", api, join(work, "sample-api-copy")]);
  await git(join(work, "sample-api-copy"), "remote", "set-url", "origin", "git@github.com:Sample-Lab/sample-api.git");
  await git(api, "worktree", "add", "-q", "--detach", join(work, "zz-sample-api-fix"));
  const local = await repo(join(work, "notes"));
  await git(local, "worktree", "add", "-q", "--detach", join(work, "notes-two"));
  await mkdir(join(work, "scratch"));
  await repo(join(work, ".hidden"));
  await repo(join(home, "dotfiles"));

  const found = await nearby([anchor], () => false, home);
  assert.deepEqual(found.map(item => item.name).sort(), ["notes", "sample-api"]);
  assert.equal(found.find(item => item.name === "sample-api").description, "GitHub repository sample-lab/sample-api");
  assert.equal(found.find(item => item.name === "notes").description, undefined);

  // A removed repository stays out, whichever copy is found.
  const removed = [{ path: api, repo: "github:sample-lab/sample-api" }];
  const kept = await nearby([anchor], item => removed.some(entry => entry.path === item.path || entry.repo === item.repo), home);
  assert.deepEqual(kept.map(item => item.name), ["notes"]);

  // A project directly in the home folder, or in its parent, shares nothing beside it.
  const inHome = await project(await repo(join(home, "loose"), "git@github.com:someone/loose.git"));
  assert.deepEqual(await nearby([inHome], () => false, home), []);
  assert.deepEqual(await nearby([await project(home)], () => false, join(home, "Code")), []);
  assert.ok(nearbyLimit < 100);
});

test("copies cloned through an SSH host alias or another host count once, keyed without credentials", async t => {
  const root = await realpath(await temporary(t));
  const work = join(root, "home", "Code", "work");
  const anchor = await project(await repo(join(work, "sample-mobile"), "git@github.com:sample-lab/sample-mobile.git"));
  await repo(join(work, "sample-api"), "git@github-work:sample-lab/sample-api.git");
  await repo(join(work, "sample-api-2"), "github-work:sample-lab/sample-api");
  await repo(join(work, "ledger"), "https" + "://deploy:fixture-token@gitlab.example.test/sample/ledger.git");
  await repo(join(work, "ledger-copy"), "https://gitlab.example.test/sample/ledger/");
  await repo(join(work, "scratch"));
  const found = await nearby([anchor], () => false, join(root, "home"));
  assert.equal(found.length, 3);
  assert.deepEqual(found.map(item => item.name.replace(/-(2|copy)$/, "")).sort(), ["ledger", "sample-api", "scratch"]);
  assert.ok(found.every(item => item.description === undefined), "only github.com remotes get a GitHub name");
  for (const item of found) assert.doesNotMatch(item.repo, /fixture-token|deploy|gitlab|github-work/);
  assert.equal(remoteKey("https" + "://deploy:fixture-token@gitlab.example.test/sample/ledger.git"), remoteKey("https://GitLab.example.test/sample/ledger"));
  assert.equal(remoteKey(""), undefined);
});

test("projects work with a Git older than 2.31, which echoes --path-format back instead of failing", async t => {
  const root = await realpath(await temporary(t));
  const bin = join(root, "old-git");
  await mkdir(bin);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  // Git 2.25 prints an unknown rev-parse option back as a line and carries on.
  await writeFile(join(bin, "git"), `#!/bin/sh\nfor arg in "$@"; do case "$arg" in --path-format*) echo "$arg"; echo "used --path-format" >> "${join(root, "calls")}";; esac; done\nexec "${realGit}" "$@"\n`);
  await chmod(join(bin, "git"), 0o700);
  const previous = process.env.PATH;
  process.env.PATH = bin + ":" + previous;
  t.after(() => { process.env.PATH = previous; });
  const work = join(root, "home", "Code", "work");
  const mobile = await repo(join(work, "sample-mobile"), "git@github.com:sample-lab/sample-mobile.git");
  const api = await repo(join(work, "sample-api"), "git@github-work:sample-lab/sample-api.git");
  await git(api, "worktree", "add", "-q", "--detach", join(root, "linked"));
  const anchor = await project(mobile);
  assert.equal(anchor.path, mobile);
  assert.equal(anchor.git, true);
  assert.deepEqual((await nearby([anchor], () => false, join(root, "home"))).map(item => item.path), [api]);
  const dirs = await writableGitDirectories(join(root, "linked"), join(root, "state"));
  assert.deepEqual(dirs, [join(api, ".git"), join(api, ".git", "worktrees", "linked")]);
  await checkSessionDirectory(await project(api), join(root, "linked"), root, AbortSignal.timeout(4000));
  await assert.rejects(readFile(join(root, "calls"), "utf8"), { code: "ENOENT" }, "the runner never asks Git for --path-format");
});

test("versions compare as releases and self-update only ever picks a newer plain release tag", () => {
  assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
  assert.equal(compareVersions("0.3.0", "0.3.0-beta.1"), 1);
  assert.equal(compareVersions("0.3.0", "0.3.0"), 0);
  assert.equal(newestRelease(["v0.1.0", "v0.2.0", "v0.3.0"], "0.3.0"), undefined);
  assert.equal(newestRelease(["v0.3.1", "v0.2.0", "v0.4.0-beta.1", "v0.3.2", "latest", "v1.0.0 --registry=x", "v0.9.0#evil"], "0.3.0"), "0.3.2");
});

test("release tags are read from GitHub's Git reference list, and nothing but plain release tags counts", () => {
  const tags = releaseTags(advertisement(["HEAD", "refs/heads/main", "refs/heads/v9.9.9", "refs/tags/v0.3.0", "refs/tags/v0.3.0^{}",
    "refs/tags/v0.3.1", "refs/tags/v0.4.0-beta.1", "refs/tags/v1.0.0 --registry=x", "refs/pull/7/head", "refs/tags/latest"]));
  assert.deepEqual(tags, ["v0.3.0", "v0.3.1"]);
  assert.throws(() => releaseTags("<html>rate limited</html>"), /unexpected/);
  assert.throws(() => releaseTags("0000"), /unexpected/, "a list without the service line is not GitHub's");
});

async function fakeRelease(paths, name, version, body = 'console.log("ran");') {
  await mkdir(join(paths.installed, name, "dist"), { recursive: true });
  await writeFile(join(paths.installed, name, "package.json"), JSON.stringify({ type: "module", version }));
  await writeFile(join(paths.installed, name, "dist", "cli.js"), body);
}

test("an install keeps the release that ran as a fallback, and the launcher returns to it after three failed starts", async t => {
  const root = await realpath(await temporary(t));
  const paths = statePaths(join(root, "state"));
  await privateDirectory(paths.installed, true);
  // The layout a 0.1.0 or 0.1.1 connect leaves behind.
  await fakeRelease(paths, "0.1.0", "0.1.0", 'console.log("old release");');
  await writeFile(paths.launcher, '#!/usr/bin/env node\nimport "./installed/0.1.0/dist/cli.js";\n');
  assert.deepEqual(await readLauncher(paths), { release: "0.1.0" });

  const { version, release } = await installRelease(paths);
  assert.equal(await releaseVersion(paths, release), version);
  const installed = join(paths.installed, release, "dist", "cli.js");
  const { stdout } = await exec(process.execPath, [installed, "craft", "show", "reality-probes"], { cwd: root });
  assert.match(stdout, /builder_authored_oracle/);
  assert.deepEqual(await readLauncher(paths), { release, previous: "0.1.0" });

  // Swap in a release that fails to start.
  await writeFile(join(paths.installed, release, "dist", "cli.js"), 'throw new Error("broken release");');
  const start = () => exec(process.execPath, [paths.launcher]).then(result => result.stdout, () => "failed");
  assert.deepEqual([await start(), await start(), await start()], ["failed", "failed", "failed"]);
  assert.equal(await start(), "old release\n");
  assert.equal(await start(), "old release\n");

  // A release that checked in is the next fallback, and one still on trial is not.
  await fakeRelease(paths, "0.3.0-aaaa", "0.3.0");
  await writeFile(join(paths.installed, "0.3.0-aaaa", "healthy"), "");
  await writeLauncher(paths, { release: "0.3.0-aaaa", previous: "0.1.0" });
  const second = await installRelease(paths);
  assert.deepEqual(await readLauncher(paths), { release: second.release, previous: "0.3.0-aaaa" });
  const third = await installRelease(paths);
  assert.deepEqual(await readLauncher(paths), { release: third.release, previous: "0.3.0-aaaa" });
});

test("self-update reads only the fixed repository, installs exactly the newest tag, and backs off after a failure", async t => {
  const root = await realpath(await temporary(t));
  const paths = statePaths(join(root, "state"));
  await privateDirectory(paths.installed, true);
  await fakeRelease(paths, "0.3.0-aaaa", "0.3.0");
  await writeLauncher(paths, { release: "0.3.0-aaaa" });
  let now = 1_000_000;
  const requests = [];
  const fetcher = async url => {
    requests.push(url);
    return gitRefs(["refs/heads/main", "refs/tags/v0.3.0", "refs/tags/v0.2.0", "refs/tags/v0.3.1", "refs/tags/v0.3.1^{}"]);
  };
  const installs = [];
  let behaviour = "fail";
  const install = async (version, target) => {
    installs.push(version);
    if (behaviour === "fail") return false;
    // A release whose package does not match its tag, or one that leaves the launcher half changed.
    await fakeRelease(target, "0.3.1-bbbb", behaviour === "mismatch" ? "0.2.9" : version);
    await writeLauncher(target, { release: "0.3.1-bbbb", previous: "0.3.0-aaaa" });
    return true;
  };
  const updater = new SelfUpdate(paths, "0.3.0", fetcher, install, () => now, () => 0.5);
  assert.equal(await updater.due(), true);
  await updater.begin();
  assert.equal(await updater.due(), false);
  now += 41 * 60_000;
  assert.equal(await updater.due(), true);

  assert.equal(await updater.check(AbortSignal.timeout(4000)), false);
  assert.deepEqual(requests, [`https://github.com/${releaseRepository}.git/info/refs?service=git-upload-pack`]);
  assert.equal(releaseRepository, "contextdotbuild/factory");
  assert.deepEqual(installs, ["0.3.1"]);
  assert.deepEqual(await readLauncher(paths), { release: "0.3.0-aaaa" });
  const first = JSON.parse(await readFile(paths.updates, "utf8"));
  assert.equal(first.failures, 1);
  assert.equal(first.nextCheckAt, now + 6 * 3_600_000);

  now = first.nextCheckAt;
  behaviour = "mismatch";
  assert.equal(await updater.check(AbortSignal.timeout(4000)), false);
  assert.deepEqual(await readLauncher(paths), { release: "0.3.0-aaaa" }, "the launcher goes back to the running release");
  const second = JSON.parse(await readFile(paths.updates, "utf8"));
  assert.equal(second.failures, 2);
  assert.equal(second.nextCheckAt, now + 12 * 3_600_000);

  now = second.nextCheckAt;
  behaviour = "ok";
  assert.equal(await updater.check(AbortSignal.timeout(4000)), true);
  assert.equal((await readLauncher(paths)).release, "0.3.1-bbbb");
  assert.equal(JSON.parse(await readFile(paths.updates, "utf8")).failures, 0);

  // GitHub refusing or failing counts as a failure and installs nothing.
  const refused = new SelfUpdate(paths, "0.3.0", async () => new Response("{}", { status: 403 }), install, () => now, () => 0.5);
  const html = new SelfUpdate(paths, "0.3.0", async () => new Response("<html></html>", { headers: { "content-type": "text/html" } }), install, () => now, () => 0.5);
  assert.equal(await html.check(AbortSignal.timeout(4000)), false);
  const count = installs.length;
  assert.equal(await refused.check(AbortSignal.timeout(4000)), false);
  assert.equal(installs.length, count);
});

test("self-update runs the same update command from exactly the release tag of the fixed repository", async t => {
  const root = await realpath(await temporary(t));
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "npx"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(root, "args")}"\nprintf '%s' "$CONTEXT_RUNNER_HOME" > "${join(root, "home")}"\n`);
  await chmod(join(bin, "npx"), 0o700);
  const previous = process.env.PATH;
  process.env.PATH = bin + ":" + previous;
  t.after(() => { process.env.PATH = previous; });
  const paths = statePaths(join(root, "state"));
  assert.equal(await npxInstall("0.3.1", paths, AbortSignal.timeout(4000), join(bin, "node")), true);
  assert.deepEqual((await readFile(join(root, "args"), "utf8")).trim().split("\n"),
    ["--yes", "github:contextdotbuild/factory#v0.3.1", "update", "--from-service", "0.3.1"]);
  assert.equal(await readFile(join(root, "home"), "utf8"), paths.root);
});

test("the legacy smart-HTTP address serves the canonical tags without redirects", async () => {
  async function read(name) {
    const response = await fetch("https://github.com/" + name + ".git/info/refs?service=git-upload-pack", {
      headers: { "user-agent": "git/2.0 (context-runner)" }, redirect: "error", signal: AbortSignal.timeout(20000),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/x-git-upload-pack-advertisement");
    const body = await response.text();
    assert.ok(releaseTags(body).includes("v0.3.5"));
    return body.match(/[a-f0-9]{40} refs\/tags\/v0\.3\.5\b/)[0];
  }
  assert.equal(await read("contextdotbuild/context-runner"), await read(releaseRepository));
});

test("the real GitHub reference list of the runner's repository gives its release tags", async t => {
  const response = await fetch(`https://github.com/${releaseRepository}.git/info/refs?service=git-upload-pack`, {
    headers: { "user-agent": "git/2.0 (context-runner)" }, redirect: "error", signal: AbortSignal.timeout(20_000),
  }).catch(() => undefined);
  if (!response) return t.skip("GitHub is not reachable from here.");
  assert.equal(response.headers.get("content-type"), "application/x-git-upload-pack-advertisement");
  const tags = releaseTags(await response.text());
  assert.ok(tags.includes("v0.3.0") && tags.includes("v0.3.1"));
  assert.ok(tags.every(tag => /^v\d+\.\d+\.\d+$/.test(tag)));
});

test("self-update rejects a matching version that did not retain the running release", async t => {
  const paths = statePaths(join(await realpath(await temporary(t)), "state"));
  await privateDirectory(paths.installed, true);
  await fakeRelease(paths, "current", "0.3.0");
  await writeLauncher(paths, { release: "current" });
  const updater = new SelfUpdate(paths, "0.3.0", async () => gitRefs(["refs/tags/v0.3.1"]), async version => {
    await fakeRelease(paths, "candidate", version);
    await writeLauncher(paths, { release: "candidate" });
    return true;
  });
  assert.equal(await updater.check(AbortSignal.timeout(4000)), false);
  assert.deepEqual(await readLauncher(paths), { release: "current" });
  assert.equal(await releaseVersion(paths, "current"), "0.3.0");
  assert.equal(JSON.parse(await readFile(paths.updates, "utf8")).failures, 1);
});

test("a removal excludes another checkout across both GitHub names, even after name reuse", async t => {
  const root = await temporary(t);
  const anchor = await project(await repo(join(root, "anchor")));
  const names = ["context-runner", "factory"];
  const copies = await Promise.all(names.map(name =>
    repo(join(root, name), "git@github.com:ContextDotBuild/" + name + ".git").then(project)));
  for (const [index, copy] of copies.entries()) {
    const removed = { ...copies[1 - index], repositoryId: 1482908004 };
    assert.notEqual(removed.path, copy.path);
    for (const repositoryId of [undefined, 1482908004, 999]) {
      const other = { ...copy, repositoryId };
      const excluded = await nearby([anchor], item => restrictedBy({ ...item, repositoryId }, removed), join(root, "home"));
      assert.deepEqual(excluded, []);
      assert.ok(disabledProjects([removed, other], [removed.id]).has(other.id));
    }
    assert.ok(restrictedBy(copy, { path: "gone", repo: "github:1482908004" }));
    assert.ok(restrictedBy({ path: "moved", repositoryId: "1482908004" }, removed));
  }
});
