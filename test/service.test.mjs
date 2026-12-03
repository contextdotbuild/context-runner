import assert from "node:assert/strict";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Service } from "../dist/service.js";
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
