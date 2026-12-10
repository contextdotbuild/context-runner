#!/usr/bin/env node
// A stand-in for `systemctl --user` in tests: one supervisor process per unit restarts its ExecStart like Restart=always.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2).filter(arg => arg !== "--user");
const state = join(homedir(), ".fake-systemd");
mkdirSync(state, { recursive: true });
const file = (name, kind) => join(state, `${name}.${kind}`);
const read = (name, kind) => { try { return Number(readFileSync(file(name, kind), "utf8")); } catch { return 0; } };
const alive = pid => { try { return pid > 0 && (process.kill(pid, 0), true); } catch { return false; } };
const name = args.at(-1);
const until = async test => { for (let i = 0; i < 200 && !test(); i++) await new Promise(r => setTimeout(r, 25)); };

function execStart(unit) {
  const line = readFileSync(join(homedir(), ".config/systemd/user", unit), "utf8").split("\n").find(row => row.startsWith("ExecStart="));
  return JSON.parse("[" + line.slice(10).replaceAll('" "', '", "') + "]").map(arg => arg.replaceAll("%%", "%").replaceAll("$$", "$"));
}

async function supervise(unit) {
  writeFileSync(file(unit, "supervisor"), String(process.pid));
  let stopping = false;
  let child;
  const start = () => {
    const [program, ...rest] = execStart(unit);
    child = spawn(program, rest, { stdio: ["ignore", "inherit", "inherit"] });
    // Like systemd with Restart=always, a missing program is tried again until the unit is fixed.
    child.once("error", () => { if (!stopping) setTimeout(start, 300); });
    if (!child.pid) return;
    writeFileSync(file(unit, "pid"), String(child.pid));
    child.once("exit", () => {
      rmSync(file(unit, "pid"), { force: true });
      if (stopping) { rmSync(file(unit, "supervisor"), { force: true }); process.exit(0); }
      setTimeout(start, 300);
    });
  };
  process.on("SIGTERM", () => { stopping = true; child?.kill("SIGTERM"); });
  process.on("SIGUSR1", () => child?.kill("SIGTERM"));
  start();
}

const [verb] = args;
if (verb === "__supervise") await supervise(name);
else if (verb === "daemon-reload") process.exit(0);
else if (verb === "enable") {
  writeFileSync(file(name, "enabled"), "");
  if (!alive(read(name, "supervisor"))) {
    spawn(process.execPath, [process.argv[1], "__supervise", name], { stdio: ["ignore", "inherit", "inherit"], detached: true }).unref();
    await until(() => alive(read(name, "pid")));
  }
} else if (verb === "restart") {
  const before = read(name, "pid");
  process.kill(read(name, "supervisor"), "SIGUSR1");
  await until(() => { const now = read(name, "pid"); return now && now !== before && alive(now); });
} else if (verb === "is-enabled") process.exit(existsSync(file(name, "enabled")) ? 0 : 1);
else if (verb === "is-active") process.exit(alive(read(name, "pid")) ? 0 : 3);
else if (verb === "kill") { if (alive(read(name, "pid"))) process.kill(read(name, "pid"), "SIGHUP"); }
else if (verb === "disable") {
  rmSync(file(name, "enabled"), { force: true });
  const supervisor = read(name, "supervisor");
  if (alive(supervisor)) { process.kill(supervisor, "SIGTERM"); await until(() => !alive(supervisor)); }
} else if (verb === "show") console.log(read(name, "pid"));
else process.exit(1);
