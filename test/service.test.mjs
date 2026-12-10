import assert from "node:assert/strict";
import { lstat, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Service, stableNode } from "../dist/service.js";
import { statePaths } from "../dist/state.js";
import { temporary } from "./helpers.mjs";

test("Linux enables a per-user service, reports its state and disables it on disconnect", async t => {
  const root = await temporary(t);
  const paths = statePaths(join(root, "work % dir $d"));
  const id = "332211ffee0099887766";
  const calls = [];
  let enabled = false;
  const service = new Service("linux", id, paths, "/fixed node/bin/node", async (program, args) => {
    calls.push([program, ...args]);
    const verb = args[1];
    if (verb === "enable") enabled = true;
    if (verb === "disable") enabled = false;
    return { ok: verb.startsWith("is-") ? enabled : true, stdout: program === "loginctl" ? "yes\n" : "" };
  }, root);
  await service.install();
  const text = await readFile(service.file, "utf8");
  assert.match(text, /Restart=always\nRestartSec=5/);
  assert.match(text, /WantedBy=default.target/);
  assert.match(text, /ExecStart="\/fixed node\/bin\/node" ".*work %% dir \$\$d\/launch.mjs" "_service"/);
  assert.deepEqual(calls.slice(0, 2), [
    ["systemctl", "--user", "daemon-reload"],
    ["systemctl", "--user", "enable", "--now", service.name],
  ]);
  assert.equal(await service.running(), true);
  assert.equal(await service.linger(), true);
  await service.uninstall();
  assert.deepEqual(calls.find(call => call.includes("disable")), ["systemctl", "--user", "disable", "--now", service.name]);
  await assert.rejects(lstat(service.file), { code: "ENOENT" });
});

test("macOS installs a correctly escaped persistent LaunchAgent and uninstalls by service label", async t => {
  const root = await temporary(t);
  const paths = statePaths(join(root, "work & <directory>"));
  const id = "332211ffee0099887766";
  const calls = [];
  let enabled = false;
  const service = new Service("darwin", id, paths, "/fixed node/bin/node", async (program, args) => {
    calls.push([program, ...args]);
    const [verb] = args;
    if (verb === "bootstrap") enabled = true;
    if (verb === "bootout") enabled = false;
    return { ok: verb !== "print" || enabled, stdout: enabled ? "state = running" : "" };
  }, root, 501);
  await service.install();
  const text = await readFile(service.file, "utf8");
  assert.match(text, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(text, /<key>KeepAlive<\/key><true\/>/);
  assert.match(text, /work &amp; &lt;directory&gt;\/launch.mjs/);
  assert.deepEqual(calls[0], ["/bin/launchctl", "bootstrap", "gui/501", service.file]);
  assert.equal(await service.running(), true);
  await service.uninstall();
  assert.ok(calls.some(call => call[1] === "bootout" && call[2] === `gui/501/${service.name}`));
  assert.ok(calls.every(call => call[1] !== "bootout" || !call[2].endsWith(".plist")));
  await assert.rejects(lstat(service.file), { code: "ENOENT" });
});

async function brew(root, version) {
  // <prefix>/Cellar/node/<version>/bin/node, with <prefix>/opt/node pointing at the current version.
  const prefix = join(root, "homebrew");
  await mkdir(join(prefix, "Cellar", "node", version, "bin"), { recursive: true });
  await writeFile(join(prefix, "Cellar", "node", version, "bin", "node"), "");
  await mkdir(join(prefix, "opt"), { recursive: true });
  await rm(join(prefix, "opt", "node"), { force: true });
  await symlink(join("..", "Cellar", "node", version), join(prefix, "opt", "node"));
  return { prefix, cellar: join(prefix, "Cellar", "node", version, "bin", "node"), opt: join(prefix, "opt", "node", "bin", "node") };
}

test("a Homebrew Node.js is named by its lasting opt path, and other paths stay as they are", async t => {
  const root = await realpath(await temporary(t));
  const { prefix, cellar, opt } = await brew(root, "23.1.0");
  assert.equal(stableNode(cellar), opt);
  // An opt path that points at another version is not the same program.
  await mkdir(join(prefix, "Cellar", "node", "22.0.0", "bin"), { recursive: true });
  await writeFile(join(prefix, "Cellar", "node", "22.0.0", "bin", "node"), "");
  assert.equal(stableNode(join(prefix, "Cellar", "node", "22.0.0", "bin", "node")), join(prefix, "Cellar", "node", "22.0.0", "bin", "node"));
  assert.equal(stableNode(join(root, "Cellar-less", "bin", "node")), join(root, "Cellar-less", "bin", "node"));
  assert.equal(stableNode(process.execPath), process.execPath);
});

for (const platform of ["linux", "darwin"]) {
  test(`${platform}: connect names the opt path, and an update moves a Cellar or vanished Node.js to a lasting one`, async t => {
    const root = await realpath(await temporary(t));
    const paths = statePaths(join(root, "state & %$ dir"));
    const id = "332211ffee0099887766";
    const calls = [];
    const run = async (program, args) => { calls.push([program, ...args]); return { ok: args[0] !== "print", stdout: "" }; };
    const { cellar, opt } = await brew(root, "23.1.0");
    const service = node => new Service(platform, id, paths, node, run, root, 501);

    // connect: the service is created with the Node.js this command runs on, in its lasting form.
    await service(stableNode(cellar)).install();
    assert.equal(await service(stableNode(cellar)).installedNode(), opt);
    assert.equal(await service(stableNode(cellar)).repairTarget(), undefined);

    // A service written by 0.3.0 names the Cellar folder. An update moves it to opt.
    await rm(service(opt).file);
    await service(cellar).install();
    const current = service(stableNode(cellar));
    assert.equal(await current.repairTarget(), opt);
    calls.length = 0;
    await current.repair(opt);
    assert.equal(await current.installedNode(), opt);
    assert.ok(calls.some(call => call.includes(platform === "linux" ? "daemon-reload" : "bootout")));
    assert.equal(await current.repairTarget(), undefined);

    // A Node.js that is gone from any other place is replaced by the one this update runs on.
    await rm(current.file);
    const gone = join(root, "fnm", "node-versions", "v22.1.0", "bin", "node & <old>");
    await service(gone).install();
    assert.equal(await service(gone).installedNode(), gone);
    assert.equal(await service(process.execPath).repairTarget(), process.execPath);
    assert.equal(await service(gone).repairTarget(), undefined, "nothing better to write than the same missing path");
  });
}

test("macOS disconnect waits for launchd to finish taking the service down after bootout", async t => {
  const root = await temporary(t);
  const paths = statePaths(join(root, "state"));
  let loaded = false;
  let lingering = 0;
  const run = async (program, args) => {
    const [verb] = args;
    if (verb === "bootstrap") loaded = true;
    // launchd keeps listing the service for a few checks after bootout returns.
    if (verb === "bootout") { loaded = false; lingering = 3; }
    if (verb === "print") return { ok: loaded || lingering-- > 0, stdout: "" };
    return { ok: true, stdout: "" };
  };
  const service = new Service("darwin", "332211ffee0099887766", paths, "/fixed/node", run, root, 501);
  await service.install();
  await service.uninstall();
  await assert.rejects(lstat(service.file), { code: "ENOENT" });
});
