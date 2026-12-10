import { execFile, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { RunnerError } from "./protocol.js";
import { missing, removeFile, writeAtomic } from "./secrets.js";
import type { Paths } from "./state.js";

export type System = "linux" | "darwin";
type Result = { ok: boolean; stdout: string };
export type Run = (program: string, args: string[]) => Promise<Result>;

const exec = promisify(execFile);
const systemRun: Run = async (program, args) => {
  try {
    const output = await exec(program, args, { timeout: 15_000, maxBuffer: 64 * 1024 });
    return { ok: true, stdout: output.stdout };
  } catch (failure) {
    return { ok: false, stdout: (failure as { stdout?: string }).stdout ?? "" };
  }
};

function xml(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function systemdArg(text: string) {
  // systemd expands specifiers and variables even though ExecStart does not use a shell.
  return JSON.stringify(text.replaceAll("%", "%%").replaceAll("$", () => "$$"));
}

export class Service {
  readonly name: string;
  readonly file: string;
  private readonly domain: string;

  constructor(
    readonly platform: System,
    readonly id: string,
    private paths: Paths,
    private node = stableNode(process.execPath),
    private run: Run = systemRun,
    home = homedir(),
    uid = process.getuid?.(),
  ) {
    if (!/^[a-f0-9]{20}$/.test(id)) throw new RunnerError("Invalid local service ID.");
    this.domain = `gui/${uid}`;
    this.name = platform === "linux" ? `context-runner-${id}.service` : `build.context.runner.${id}`;
    this.file = platform === "linux" ? join(home, ".config", "systemd", "user", this.name) :
      join(home, "Library", "LaunchAgents", this.name + ".plist");
  }

  render(node = this.node) {
    const args = [node, this.paths.launcher, "_service", this.paths.root, this.id];
    if (this.platform === "linux") {
      return [
        "[Unit]", "Description=Context coding runner", "StartLimitIntervalSec=0", "",
        "[Service]", "Type=simple", "UMask=0077", "Restart=always", "RestartSec=5", "TimeoutStopSec=12", "KillMode=control-group",
        "ExecStart=" + args.map(systemdArg).join(" "), "", "[Install]", "WantedBy=default.target", "",
      ].join("\n");
    }
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      `<key>Label</key><string>${this.name}</string>`,
      "<key>ProgramArguments</key><array>", ...args.map(arg => `<string>${xml(arg)}</string>`), "</array>",
      "<key>RunAtLoad</key><true/>", "<key>KeepAlive</key><true/>", "<key>ThrottleInterval</key><integer>5</integer>",
      "<key>AbandonProcessGroup</key><false/>",
      "<key>Umask</key><integer>63</integer>",
      `<key>StandardOutPath</key><string>${xml(this.paths.logs)}</string>`,
      `<key>StandardErrorPath</key><string>${xml(this.paths.logs)}</string>`,
      "</dict></plist>", "",
    ].join("\n");
  }

  /** launchd can still be taking the service down when bootout returns, more so mid-task. Wait for it to let go. */
  private async bootout() {
    await this.launchctl("bootout", `${this.domain}/${this.name}`);
    for (let attempt = 0; attempt < 40 && await this.enabled(); attempt++) await wait(250);
  }

  private systemctl(...args: string[]) { return this.run("systemctl", ["--user", ...args]); }
  private launchctl(...args: string[]) { return this.run("/bin/launchctl", args); }

  async install() {
    // Preserve OS ownership/mode conventions for the platform's service directory.
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    if (await lstat(this.file).then(() => true, error => { if (!missing(error)) throw error; return false; })) {
      throw new RunnerError("The runner service file already exists.");
    }
    await writeAtomic(this.file, this.render());
    if (this.platform === "linux") {
      if ((await this.systemctl("daemon-reload")).ok && (await this.systemctl("enable", "--now", this.name)).ok) return;
      throw new RunnerError("Could not start the systemd user service. Run systemctl --user status and check that a user session is available.");
    }
    if (!(await this.launchctl("bootstrap", this.domain, this.file)).ok) {
      throw new RunnerError("Could not start the macOS LaunchAgent. Run connect in a signed-in macOS desktop session.");
    }
  }

  /** The Node.js program the installed service file starts. */
  async installedNode() {
    const text = await readFile(this.file, "utf8").catch(error => { if (!missing(error)) throw error; });
    if (!text) return undefined;
    if (this.platform === "linux") {
      const quoted = /^ExecStart=("(?:[^"\\]|\\.)*")/m.exec(text)?.[1];
      return quoted ? (JSON.parse(quoted) as string).replaceAll("%%", "%").replaceAll("$$", "$") : undefined;
    }
    const raw = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(text)?.[1];
    return raw?.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");
  }

  /**
   * The Node.js the service file should start instead of the one it names, if any: Homebrew's lasting `opt` path
   * for a versioned Cellar path, or this Node.js when the one it names is gone.
   */
  async repairTarget() {
    const node = await this.installedNode();
    if (!node) return undefined;
    if (!await lstat(node).then(() => true, () => false)) return node === this.node ? undefined : this.node;
    const lasting = stableNode(node);
    return lasting === node ? undefined : lasting;
  }

  /**
   * Writes the service file again to start `node`. On macOS this takes the service out of launchd, which stops
   * a process still running from a deleted program, so call it only when no task is running.
   */
  async repair(node: string) {
    if (this.platform === "darwin") await this.bootout();
    await writeAtomic(this.file, this.render(node));
    if (this.platform === "linux" && !(await this.systemctl("daemon-reload")).ok) {
      throw new RunnerError("systemd could not reload the runner's service. Run the update again.");
    }
  }

  /** Starts the service, writing its file again if it is gone. */
  async start() {
    if (!await lstat(this.file).then(() => true, error => { if (!missing(error)) throw error; return false; })) return this.install();
    if (this.platform === "linux") {
      if ((await this.systemctl("daemon-reload")).ok && (await this.systemctl("enable", "--now", this.name)).ok) return;
      throw new RunnerError("Could not start the systemd user service. Run systemctl --user status and check that a user session is available.");
    }
    if (await this.enabled()) return this.restart();
    if (!(await this.launchctl("bootstrap", this.domain, this.file)).ok) {
      throw new RunnerError("Could not start the macOS LaunchAgent. Run this in a signed-in macOS desktop session.");
    }
  }

  /** Stops the running process and starts the installed release in its place. */
  async restart() {
    const result = this.platform === "linux" ? await this.systemctl("restart", this.name)
      : await this.launchctl("kickstart", "-k", `${this.domain}/${this.name}`);
    if (!result.ok) throw new RunnerError("Could not restart the background service. Run the update again.");
  }

  async enabled() {
    if (this.platform === "darwin") {
      const result = await this.launchctl("print", `${this.domain}/${this.name}`);
      return result.ok;
    }
    return (await this.systemctl("is-enabled", this.name)).ok;
  }

  async running() {
    if (this.platform === "linux") return (await this.systemctl("is-active", this.name)).ok;
    const result = await this.launchctl("print", `${this.domain}/${this.name}`);
    return result.ok && /state = running/.test(result.stdout);
  }

  async uninstall() {
    if (this.platform === "linux") {
      await this.systemctl("disable", "--now", this.name);
      if (await this.running() || await this.enabled()) {
        throw new RunnerError("The systemd user service could not be stopped and disabled. Run disconnect again.");
      }
      await removeFile(this.file);
      if (!(await this.systemctl("daemon-reload")).ok) {
        throw new RunnerError("systemd could not reload its user units. Run disconnect again.");
      }
      return;
    }
    await this.bootout();
    if (await this.enabled()) throw new RunnerError("The macOS LaunchAgent could not be stopped. Run disconnect again.");
    await removeFile(this.file);
  }

  async wake() {
    if (this.platform === "linux") await this.systemctl("kill", "--kill-whom=main", "--signal=HUP", this.name);
    else await this.launchctl("kill", "SIGHUP", `${this.domain}/${this.name}`);
  }

  async linger() {
    if (this.platform !== "linux") return true;
    const result = await this.run("loginctl", ["show-user", String(process.getuid?.()), "--property=Linger", "--value"]);
    return result.ok && result.stdout.trim() === "yes";
  }

  async logs() {
    if (this.platform === "linux") {
      const child = spawn("journalctl", ["--user", "--unit", this.name, "--lines", "80", "--no-pager"],
        { stdio: "inherit" });
      const code = await new Promise<number | null>((ok, no) => { child.once("error", no); child.once("close", ok); });
      if (code) throw new RunnerError("Could not read the runner's systemd journal.");
    } else {
      const file = await readFile(this.paths.logs, "utf8").catch(error => { if (!missing(error)) throw error; return ""; });
      console.log(file.trimEnd().split("\n").slice(-80).join("\n") || "No runner logs yet.");
    }
  }
}

export function system() {
  if (process.platform !== "linux" && process.platform !== "darwin") {
    throw new RunnerError("The background runner supports Linux and macOS.");
  }
  if (process.platform === "linux" && !process.env.XDG_RUNTIME_DIR && process.getuid) {
    process.env.XDG_RUNTIME_DIR = `/run/user/${process.getuid()}`;
  }
  return process.platform;
}

/**
 * Homebrew deletes a Node.js version's Cellar folder when it upgrades, and keeps `<prefix>/opt/<formula>` pointing at
 * the current version. A service that names the `opt` path survives the upgrade. Other paths are kept as they are.
 */
export function stableNode(node: string) {
  const cellar = /^(.+)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(node);
  if (!cellar) return node;
  const lasting = `${cellar[1]}/opt/${cellar[2]}/bin/node`;
  try {
    return realpathSync(lasting) === realpathSync(node) ? lasting : node;
  } catch {
    return node;
  }
}
