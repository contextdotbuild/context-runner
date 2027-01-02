#!/usr/bin/env node
import { registration } from "./harness.js";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdir, rm, rmdir } from "node:fs/promises";
import { delimiter, isAbsolute, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import { control, requestControl } from "./control.js";
import { runCanary } from "./canary.js";
import { buildDepth, executionProfile, type BuildDepth } from "./profile.js";
import { probeToolkit } from "./toolkit.js";
import { findBinary, label } from "./adapters.js";
import { workerPresent } from "./lane.js";
import { busy, Journal, lock } from "./journal.js";
import { authorize, loadConnection, production, revoke, runnerEndpoint, staging } from "./oauth.js";
import { nearby, nearbyLimit, project, restrictedBy, pruneWorktrees, type Project } from "./projects.js";
import { bounded, RunnerError, targetLimit, type RunnerKind } from "./protocol.js";
import { compareVersions, healthy, installRelease, packageVersion, readLauncher, releaseVersion } from "./release.js";
import { run } from "./runner.js";
import { missing, privateDirectory, removeFile } from "./secrets.js";
import { Service, system } from "./service.js";
import { readConfig, readHealth, saveConfig, statePaths, type Config, type Paths } from "./state.js";
import { releaseRepository } from "./updater.js";

const line = `npx --yes github:${releaseRepository}`;
const usage = `Run Factory locally or connect a project to Context.

  factory init
  factory craft list | show <name> | sync
  factory depth [--base <ref>] [--depth <tier>]
  factory verify [--base <ref>] [--depth <tier>]
  factory review [--provider <cli>...] [--preview <url>] [--base <ref>]
  factory mcp

  Tiers: instant, standard, verified, critical
  Providers: codex, claude, gemini, agy, acp:<command>

  factory connect <claude|codex> [--project <dir>...] [--name <label>]
                         [--url <mcp-runner-url> | --staging] [--full-access | --yolo]
                         [--build-depth <tier>|quick_change|verified_build] [--harness <id-or-json>...]
  factory recover --bundle <signed-mirror>
  factory canary [<version> <pid> <challenge>]
  factory enable <version> <pid>
  factory toolkit
  factory update
  factory status
  factory add <dir> (alias: add-project)
  factory remove-project <dir>
  factory auto-update <on|off>
  factory logs
  factory run --foreground [--probation | --live]
  factory disconnect

Run any of these with: ${line} <command>`;

const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());

process.once("SIGUSR2", () => controller.abort("upgrade_drain"));

function browser(url: string) {
  console.log("Authorize the runner in your browser. If it does not open, open this URL:\n" + url);
  const child = spawn(process.platform === "darwin" ? "/usr/bin/open" : "xdg-open", [url], { stdio: "ignore", detached: true });
  child.on("error", () => undefined);
  child.unref();
}

async function management<T>(paths: Paths, job: () => Promise<T>) {
  await privateDirectory(paths.root, true);
  const unlock = lock(paths.managementLock);
  if (!unlock) throw new RunnerError("Another Context runner setup or configuration change is in progress.");
  try { return await job(); } finally {
    try {
      if (!await readConfig(paths)) await cleanupEmptyRoot(paths);
    } finally {
      unlock();
    }
  }
}

async function cleanupEmptyRoot(paths: Paths) {
  await removeFile(paths.managementLock);
  await rmdir(paths.root).catch(error => {
    if (!missing(error) && error.code !== "ENOTEMPTY") throw error;
  });
}

function service(paths: Paths, config: Config) {
  return new Service(system(), config.id, paths);
}

async function clearInstallation(paths: Paths, config: Config) {
  await saveConfig(paths, { ...config, disconnecting: true });
  let stopError: unknown;
  try { await service(paths, config).uninstall(); } catch (error) { stopError = error; }
  let unlock: (() => void) | undefined;
  for (let attempt = 0; !unlock && attempt < 60; attempt++) {
    unlock = lock(paths.serviceLock);
    if (!unlock) await wait(250);
  }
  if (!unlock) throw new RunnerError("The runner is still stopping. Run disconnect again.");
  try {
    // The service may already have drained, leaving no parent to stop these workers.
    if (busy(paths.journal)) {
      const journal = new Journal(paths.journal);
      try {
        const active = journal.unfinished().filter(claim => journal.lane(claim.spoolId)?.status === "running");
        for (const claim of active) journal.requestStop(claim.spoolId, "withdrawn");
        const deadline = Date.now() + 10_000;
        while (active.some(claim => workerPresent(resolve(paths.spool, claim.spoolId)))) {
          if (Date.now() >= deadline) throw new RunnerError("A worker is still stopping. Run disconnect again.");
          await wait(100);
        }
      } finally { journal.close(); }
    }
    let revoked = false;
    const raw = await paths.secrets.read();
    try {
      if (raw) revoked = await revoke(fetch, loadConnection(raw), AbortSignal.timeout(5000));
    } catch { /* Local disconnect remains effective if the server cannot be reached. */ }
    await paths.secrets.clear();
    if (stopError) throw stopError;
    const preserved = await pruneWorktrees(paths.worktrees);
    for (const path of [paths.launcher, paths.journal, paths.journal + "-wal", paths.journal + "-shm", paths.status, paths.updates, paths.logs, resolve(paths.root, "factory.sock")]) {
      await removeFile(path);
    }
    for (const directory of [paths.installed, paths.spool]) await rm(directory, { recursive: true, force: true });
    await rmdir(resolve(paths.root, "secrets")).catch(error => { if (!missing(error)) throw error; });
    for (const entry of await readdir(paths.root)) {
      if (/^(config\.json|status\.json|updates\.json|launch\.mjs)\.[a-f0-9-]{36}\.tmp$/.test(entry)) {
        await removeFile(resolve(paths.root, entry));
      }
    }
    await removeFile(paths.config);
    return { revoked, preserved, hadAuthorization: Boolean(raw) };
  } finally {
    unlock();
    await removeFile(paths.serviceLock);
  }
}

function executablePath() {
  const platformPath = process.platform === "darwin" ? "/usr/bin:/bin:/usr/sbin:/sbin" : "/usr/local/bin:/usr/bin:/bin";
  return [...new Set([process.env.PATH ?? "", platformPath].join(delimiter).split(delimiter).filter(isAbsolute))].join(delimiter);
}

async function connect(paths: Paths, args: string[]) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      harness: { type: "string", multiple: true }, project: { type: "string", multiple: true }, name: { type: "string" },
      url: { type: "string" }, staging: { type: "boolean" }, "full-access": { type: "boolean" },
      yolo: { type: "boolean" }, "build-depth": { type: "string" },
    },
  });
  if (positionals.length !== 1 || !["claude", "codex"].includes(positionals[0])) throw new RunnerError("Choose claude or codex.");
  if (values.url && values.staging) throw new RunnerError("Choose either --url or --staging.");
  const kind: RunnerKind = positionals[0] === "claude" ? "claude_code" : "codex";
  const harnesses = values.harness?.map(registration);
  if (harnesses && (harnesses.length > 32 || new Set(harnesses.map(h => h.id)).size !== harnesses.length)) {
    throw new RunnerError("Choose distinct harness IDs.");
  }
  const name = (values.name ?? label(kind)).trim();
  if (!bounded(name)) throw new RunnerError("Use a runner name between 1 and 256 characters.");
  const url = runnerEndpoint(values.url ?? (values.staging ? staging : production));
  const fullAccess = values["full-access"] || values.yolo;
  const depth = values["build-depth"] === undefined ? undefined : buildDepth(values["build-depth"]);
  const existing = await readConfig(paths);
  if (existing) {
    // Connecting again keeps the sign-in and updates the runner in place.
    if (existing.disconnecting) throw new RunnerError("Finish removing the runner with factory disconnect.");
    if (existing.kind !== kind && !harnesses) {
      throw new RunnerError(`This computer is connected with ${label(existing.kind)}. Use --harness to register additional providers.`);
    }
    const raw = await paths.secrets.read();
    if (raw && (values.url || values.staging) && loadConnection(raw).runnerUrl !== url) {
      throw new RunnerError("This runner is connected to another Context address. To switch, run disconnect first.");
    }
    if (fullAccess && !existing.fullAccess) {
      throw new RunnerError("This runner has workspace access. To give full access, run disconnect, then connect with --full-access.");
    }
    const here = values.project ? undefined : await project(process.cwd()).catch(() => undefined);
    const named = values.project ? await Promise.all(values.project.map(project)) : here?.git ? [here] : [];
    return update(paths, { named, depth, harnesses, name: values.name === undefined ? undefined : name });
  }
  const path = executablePath();
  system();
  if (!harnesses) await findBinary(kind, path);
  const projects = [...new Map((await Promise.all((values.project ?? [process.cwd()]).map(project)))
    .map(item => [item.id, item])).values()];
  for (const item of projects) checkProjectScope(paths, item.path);
  if (projects.length > targetLimit) throw new RunnerError(`A runner supports up to ${targetLimit} projects.`);
  const config: Config = { id: randomBytes(10).toString("hex"), kind, name, path, projects, harnesses,
    ...executionProfile({ provisioned: process.env.CONTEXT_RUNNER_PROVISIONED, fullAccess, depth }) };
  await management(paths, async () => {
    if (await readConfig(paths)) throw new RunnerError("A runner is already configured. Run connect again to update it.");
    const found = await share(paths, config, []);
    console.log("Context will see the names of these projects and the titles of the coding sessions it starts:");
    shared(config, found);
    if (config.fullAccess) console.log(`${label(kind)} will have full access to this user account's files and commands.`);
    const connection = await authorize(fetch, url, name, browser, controller.signal);
    const manager = service(paths, config);
    try {
      await saveConfig(paths, config);
      await paths.secrets.write(JSON.stringify(connection));
      const { version, release } = await installRelease(paths);
      await manager.install();
      if (!await checkedIn(paths, manager, config.id, version, release, 0)) {
        const health = await readHealth(paths);
        throw new RunnerError(health?.error ? `The background runner could not check in. ${health.error}` :
          "The background service did not check in with Context.");
      }
    } catch (error) {
      if (await readConfig(paths)) await clearInstallation(paths, config);
      else await revoke(fetch, connection, AbortSignal.timeout(5000)).catch(() => false);
      throw error;
    }
    console.log(`${label(kind)} is connected. The background service checked in with Context. You can close this terminal.`);
    console.log(`To stop sharing a project: ${line} remove-project <folder>`);
    if (!await manager.linger()) {
      console.log("To keep the runner available after logging out and across reboot, run loginctl enable-linger.");
    }
  });
}

/** Waits for a service process other than `replaced` to check in with this version. */
async function checkedIn(paths: Paths, manager: Service, id: string, version: string, release: string, since: number, replaced?: number) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline && !controller.signal.aborted) {
    const health = await readHealth(paths);
    if (health?.id === id && health.mode === "service" && health.version === version && (health.checkedAt ?? 0) >= since &&
        health.pid !== replaced && !health.error && health.connectionId && await healthy(paths, release) && await manager.running()) return true;
    await wait(250);
  }
  return false;
}

/** Brings the shared projects up to date and adds the repositories beside them. */
async function share(paths: Paths, config: Config, named: Project[]) {
  const removed = config.removed ?? [];
  // Projects shared by release 0.1.x gain the GitHub name Context matches them by.
  config.projects = await Promise.all(config.projects.map(async item => {
    const fresh = await project(item.path).catch(() => undefined);
    if (!fresh || fresh.id !== item.id) return item;
    if (item.repositoryId !== undefined && item.repo !== fresh.repo)
      throw new RunnerError("A pinned repository changed. Remove the project and approve it again.");
    return { ...item, ...fresh };
  }));
  for (const item of named) {
    checkProjectScope(paths, item.path);
    if (removed.some(entry => restrictedBy(item, entry))) continue;
    if (!config.projects.some(existing => existing.id === item.id)) config.projects.push(item);
  }
  if (config.projects.length > targetLimit) throw new RunnerError(`A runner supports up to ${targetLimit} projects.`);
  const found = await nearby(config.projects, item => removed.some(entry => restrictedBy(item, entry)) || !separate(paths, item.path));
  const added = found.slice(0, Math.max(0, nearbyLimit - config.projects.length));
  config.projects.push(...added);
  return { added: added.length, left: found.length - added.length };
}

function shared(config: Config, { added, left }: { added: number; left: number }) {
  for (const item of config.projects) {
    console.log(`  ${item.path}${item.description ? ` (${item.description})` : ""}`);
  }
  if (added) console.log(`${added === 1 ? "One repository was" : `${added} repositories were`} found beside your projects and shared.`);
  if (left) {
    console.log(`${left} more ${left === 1 ? "was" : "were"} found and not shared, to keep the list to ${nearbyLimit}. ` +
      `To share one: ${line} add <folder>`);
  }
}

/** Installs this version, keeps the sign-in and connection, and restarts the service between tasks. */
async function update(paths: Paths, { named = [], name, depth, fromService, harnesses }: { harnesses?: Config["harnesses"]; depth?: BuildDepth; named?: Project[]; name?: string; fromService?: string }) {
  const version = await packageVersion();
  if (fromService !== undefined && fromService !== version) {
    throw new RunnerError(`This copy of the runner is version ${version}, not ${fromService}.`);
  }
  await management(paths, async () => {
    const config = await requiredConfig(paths);
    const launcher = await readLauncher(paths);
    const installed = launcher && await releaseVersion(paths, launcher.release);
    if (installed && compareVersions(installed, version) > 0) {
      throw new RunnerError(`This runner already has version ${installed}, which is newer than ${version}.`);
    }
    if (name !== undefined) config.name = name;
    if (harnesses) config.harnesses = harnesses;
    if (depth !== undefined) config.buildDepth = depth;
    const found = await share(paths, config, named);
    const { release } = await installRelease(paths);
    await saveConfig(paths, config);
    if (fromService !== undefined) {
      console.log(`Installed Context Runner ${version}. The service restarts when no task is running.`);
      return;
    }
    const manager = service(paths, config);
    const repair = await manager.repairTarget();
    const health = await readHealth(paths);
    const since = Date.now();
    const running = await manager.running();
    let waiting = false;
    if (running && busy(paths.journal)) {
      waiting = true;
      // Recent releases can hand off live workers. Older releases wait until idle.
      // A 0.1.x service, or a service file to repair, waits for a small process that acts once no task runs.
      if (health?.version && !repair) await manager.wake();
      else await restartWhenIdle(paths, config.id, version, repair !== undefined);
    } else {
      if (repair) await manager.repair(repair);
      if (!running || (repair && manager.platform === "darwin")) await manager.start();
      else if (health?.version && !repair) await manager.wake();
      else await manager.restart();
    }
    if (repair) console.log("The background service now starts Node.js from a path that lasts across Node.js upgrades.");
    if (waiting && health?.detachedLanes && !repair) {
      console.log(`A coding task is running. It will keep running while the service moves to version ${version}.`);
    } else if (waiting) {
      console.log(`A coding task is running. The runner moves to version ${version} when it finishes. You can close this terminal.`);
    } else if (await checkedIn(paths, manager, config.id, version, release, since, running ? health?.pid : undefined)) {
      console.log(`Context Runner ${version} is running and checked in with Context. You stay connected. You can close this terminal.`);
    } else {
      const latest = await readHealth(paths);
      throw new RunnerError(latest?.error ? `The background runner could not check in. ${latest.error}` :
        `The background service did not check in with version ${version}. Run ${line} logs to see why.`);
    }
    console.log(`Automatic updates are ${config.autoUpdate === false ? "off" : "on"}.`);
    console.log("Shared with Context:");
    shared(config, found);
    console.log(`To stop sharing a project: ${line} remove-project <folder>`);
  });
}

/** A service from release 0.1.x cannot finish its turns before a restart, so a small process waits for it. */
async function restartWhenIdle(paths: Paths, id: string, version: string, repair: boolean) {
  const launcher = await readLauncher(paths);
  if (!launcher) throw new RunnerError("The runner's launcher is missing. Run the update again.");
  const child = spawn(process.execPath, [resolve(paths.installed, launcher.release, "dist", "cli.js"),
    "_restart-when-idle", paths.root, id, version, ...(repair ? ["--repair"] : [])], { stdio: "ignore", detached: true });
  child.on("error", () => undefined);
  child.unref();
}

async function waitAndRestart(paths: Paths, id: string, version: string, repair: boolean) {
  const deadline = Date.now() + 2 * 3_600_000;
  while (Date.now() < deadline) {
    const config = await readConfig(paths);
    if (!config || config.id !== id || config.disconnecting) return;
    if (!repair && (await readHealth(paths))?.version === version) return;
    if (!busy(paths.journal)) {
      const manager = service(paths, config);
      const target = repair ? await manager.repairTarget() : undefined;
      if (target) await manager.repair(target);
      // launchd starts a service again from its file; kickstart only restarts one it still has.
      if (target || (await readHealth(paths))?.version !== version) {
        await (manager.platform === "darwin" ? manager.start() : manager.restart());
      }
      return;
    }
    await wait(5_000);
  }
}

function separate(paths: Paths, selected: string) {
  return [paths.root, paths.worktrees].every(privatePath =>
    privatePath !== selected && !privatePath.startsWith(selected + "/") && !selected.startsWith(privatePath + "/"));
}

function checkProjectScope(paths: Paths, selected: string) {
  if (!separate(paths, selected)) throw new RunnerError("Choose a project directory separate from the runner's local storage.");
}

async function changeProject(paths: Paths, action: "add-project" | "remove-project", dir: string) {
  await management(paths, async () => {
    const config = await requiredConfig(paths);
    const selected = await project(dir).catch(error => {
      if (action === "remove-project") return config.projects.find(item => item.path === resolve(dir));
      throw error;
    });
    if (!selected) throw new RunnerError("That project is not shared with Context.");
    const existing = config.projects.find(item => item.id === selected.id);
    if (action === "add-project") {
      checkProjectScope(paths, selected.path);
      if (existing) {
        console.log(`Already sharing ${existing.path}.`);
        return;
      }
      if (config.projects.length >= targetLimit) throw new RunnerError(`A runner supports up to ${targetLimit} projects.`);
      config.projects.push(selected);
      // Explicit approval covers this checkout only. Keep exclusions for other copies.
    } else {
      if (!existing) throw new RunnerError("That project is not shared with Context.");
      config.projects = config.projects.filter(item => item.id !== selected.id);
      // Updates and nearby discovery never share it, or another copy of its repository, again.
      const repo = existing.repo ?? selected.repo;
      config.removed = [...(config.removed ?? []),
        { path: existing.path, repo, repositoryId: existing.repositoryId }];
    }
    await saveConfig(paths, config);
    await service(paths, config).wake();
    console.log(`${action === "add-project" ? "Sharing" : "Stopped sharing"} ${selected.path}.` +
      (action === "remove-project" ? " Updates will not share it again." : ""));
  });
}

async function requiredConfig(paths: Paths) {
  const config = await readConfig(paths);
  if (!config) throw new RunnerError("Run factory connect first.");
  if (config.disconnecting) throw new RunnerError("Finish removing the runner with factory disconnect.");
  return config;
}

async function main([command, ...args]: string[]) {
  if (!command || command === "--help" || command === "-h" || args[0] === "--help") {
    console.log(usage);
    return;
  }
  if (command === "craft") {
    console.log((await import("./craft.js")).craft(args));
    return;
  }
  if (command === "depth" || command === "verify" || command === "review") {
    const { values } = parseArgs({ args, options: {
      base: { type: "string" }, depth: { type: "string" },
      provider: { type: "string", multiple: true }, preview: { type: "string" },
    } });
    const { inspect, verifyLocal } = await import("./depth.js");
    const result = inspect(values.base, values.depth);
    if (command === "review") {
      await (await import("./review.js")).review(result.revision, values.provider, values.preview, controller.signal);
      return;
    }
    if (command === "verify") verifyLocal(result);
    const { depth, floor, reasons, critical } = result;
    console.log(JSON.stringify({ depth, floor, reasons, critical }));
    return;
  }
  if (command === "recover") {
    if (args.length !== 2 || args[0] !== "--bundle" || !args[1]) throw new RunnerError("Use factory recover --bundle <signed-mirror>.");
    console.log(JSON.stringify(await (await import("./recovery.js")).recover(statePaths(),resolve(args[1]))));
    return;
  }
  if (command === "mcp" && !args.length) {
    return (await import("./mcp-server.js")).serveFactory(controller.signal);
  }
  if (command === "init" && !args.length) {
    console.log(JSON.stringify((await import("./init.js")).initProject()));
    return;
  }
  if (command === "_service") {
    const installed = statePaths(resolve(args[0]));
    const config = await readConfig(installed);
    if (!config || config.disconnecting || config.id !== args[1]) return;
    // The service manager starts the newly installed release when this process exits.
    if (await run(installed, "service", config.id, controller.signal) === "restart") process.exit(0);
    return;
  }
  if (command === "_restart-when-idle" && (args.length === 3 || (args.length === 4 && args[3] === "--repair"))) {
    return waitAndRestart(statePaths(resolve(args[0])), args[1], args[2], args.length === 4);
  }
  const paths = statePaths();
  if (command === "canary" || command === "enable") {
    const receipt = command === "canary" && !args.length
      ? await runCanary({ signal: AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]) })
      : await requestControl(paths, command, args);
    console.log(JSON.stringify(receipt));
    if (receipt.ok !== true) process.exitCode = 1;
    return;
  }
  if (command === "toolkit" && !args.length) {
    console.log(JSON.stringify(await probeToolkit((await readConfig(paths))?.path ?? executablePath(), controller.signal)));
    return;
  }
  if (command === "connect") return connect(paths, args);
  if (command === "update") {
    const { values } = parseArgs({ args, options: { "from-service": { type: "string" } } });
    return update(paths, { fromService: values["from-service"] });
  }
  if (command === "auto-update") {
    if (args.length !== 1 || !["on", "off"].includes(args[0])) throw new RunnerError("Usage: factory auto-update <on|off>");
    return management(paths, async () => {
      const config = await requiredConfig(paths);
      if (args[0] === "off") config.autoUpdate = false;
      else delete config.autoUpdate;
      await saveConfig(paths, config);
      console.log(args[0] === "off" ? "Automatic updates are off. The runner stays on its version until you run update."
        : "Automatic updates are on. The runner installs new releases when no task is running.");
    });
  }
  if (command === "add" || command === "add-project" || command === "remove-project") {
    if (args.length !== 1) throw new RunnerError(`Usage: factory ${command} <dir>`);
    return changeProject(paths, command === "add" ? "add-project" : command, args[0]);
  }
  if (command === "run" && args[0] === "--foreground" &&
      (args.length === 1 || (args.length === 2 && ["--probation", "--live"].includes(args[1])))) {
    const config = await requiredConfig(paths);
    await run(paths, "foreground", config.id, controller.signal, undefined, args[1] ?
      (paths, version, signal) => control(paths, version, args[1] === "--probation", signal) : undefined);
    return;
  }
  if (args.length) throw new RunnerError("Run factory --help for available commands.");
  if (command === "status") {
    const config = await readConfig(paths);
    if (!config) { console.log("No runner connected."); return; }
    const manager = service(paths, config);
    const health = await readHealth(paths);
    console.log(`${config.name} · ${label(config.kind)} · ${config.fullAccess ? "full access" : "workspace access"}`);
    const running = await manager.running();
    console.log(`Background service ${running ? "running" : "stopped"} (${manager.name})` +
      (running && health?.version ? `, version ${health.version}.` : "."));
    console.log(`Automatic updates ${config.autoUpdate === false ? "off" : "on"}.`);
    if (health?.checkedAt) console.log(`Last Context check-in ${new Date(health.checkedAt).toISOString()}.`);
    if (health?.error) console.log(health.error);
    if (config.disconnecting) console.log("Disconnect is in progress.");
    for (const item of config.projects) console.log(`  ${item.path}${item.description ? ` (${item.description})` : ""}`);
    return;
  }
  if (command === "logs") return service(paths, await requiredConfig(paths)).logs();
  if (command === "disconnect") {
    if (!await readConfig(paths)) { console.log("No runner connected."); return; }
    return management(paths, async () => {
      const config = await readConfig(paths);
      if (!config) return;
      const result = await clearInstallation(paths, config);
      console.log("Runner disconnected. The background service and local authorization were removed.");
      if (result.hadAuthorization && !result.revoked) {
        console.log("To remove the server-side connection, disconnect it in Context Integrations.");
      }
      if (result.preserved) console.log(`Worktrees with local changes were kept in ${paths.worktrees}.`);
    });
  }
  throw new RunnerError("Run factory --help for available commands.");
}

main(process.argv.slice(2)).catch(error => {
  console.error(error instanceof RunnerError ? error.message : error instanceof Error &&
    ["ERR_PARSE_ARGS_UNKNOWN_OPTION", "ERR_PARSE_ARGS_INVALID_OPTION_VALUE"].includes(String((error as NodeJS.ErrnoException).code))
    ? "Check the command options with factory --help." : "Context runner could not complete the command.");
  process.exitCode = 1;
});
