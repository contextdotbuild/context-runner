import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { dirname, parse, resolve, sep, join } from "node:path";
import { promisify } from "node:util";
import { RunnerError } from "./protocol.js";

const run = promisify(execFile);
export const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const unsafe = () => new RunnerError("Context runner storage has an unsafe path or permissions.");
type ReadAccounts = (path: "/etc/passwd" | "/etc/group") => Promise<string>;

function accountEntries(contents: string) {
  return contents.split("\n").filter(line => line.trim() && !line.trimStart().startsWith("#"))
    .map(line => line.split(":"));
}

function isPrivateGroup(uid: number, gid: number, passwd: string, group: string) {
  const users = accountEntries(passwd);
  const groups = accountEntries(group);
  const accountId = /^-?\d+$/;
  if (users.some(([name, , id, primaryGid, ...rest]) =>
    !name || !accountId.test(id) || !accountId.test(primaryGid) || rest.length !== 3)) return false;
  if (groups.some(([name, , id, ...rest]) =>
    !name || !accountId.test(id) || rest.length !== 1)) return false;
  const primaryUsers = users.filter(entry => Number(entry[3]) === gid);
  const matchingGroups = groups.filter(entry => Number(entry[2]) === gid);
  if (primaryUsers.length !== 1 || Number(primaryUsers[0][2]) !== uid || matchingGroups.length !== 1) return false;
  const members = matchingGroups[0][3];
  return members === "" || members.split(",").every(member => member === primaryUsers[0][0]);
}

export async function privateDirectory(
  directory: string, create: boolean, readAccounts: ReadAccounts = path => readFile(path, "utf8"),
): Promise<boolean> {
  const destination = resolve(directory);
  const root = parse(destination).root;
  if (destination === root || !process.getuid || !process.getgid) throw unsafe();
  let path = root;
  let privateGroup: boolean | undefined;
  for (const component of destination.slice(root.length).split(sep)) {
    path = join(path, component);
    if (create) await mkdir(path, { mode: 0o700 }).catch(error => {
      if (error.code !== "EEXIST") throw error;
    });
    const info = await lstat(path).catch(error => { if (!missing(error)) throw error; });
    if (!info) return false;
    const owner = process.getuid();
    if (!info.isDirectory() || (info.uid !== owner && info.uid !== 0)) throw unsafe();
    if (path !== destination && info.uid === 0 && (info.mode & 0o1000)) continue;
    if (info.mode & 0o002) throw unsafe();
    if (info.mode & 0o020) {
      if (process.platform !== "linux" || info.uid !== owner || info.gid !== process.getgid()) throw unsafe();
      const { stdout } = await run("/bin/ls", ["-bdln", "--", path]).catch(() => { throw unsafe(); });
      if (!/^d[rwxstST-]{9}[.]? [^\r\n]+\n$/.test(stdout)) throw unsafe();
      if (privateGroup === undefined) {
        const [passwd, groups] = await Promise.all([
          readAccounts("/etc/passwd"), readAccounts("/etc/group"),
        ]).catch(() => { throw unsafe(); });
        privateGroup = isPrivateGroup(owner, info.gid, passwd, groups);
      }
      if (!privateGroup) throw unsafe();
    }
    if (path === destination) {
      if (info.uid !== owner) throw unsafe();
      if ((info.mode & 0o7777) !== 0o700) await chmod(path, 0o700);
    }
  }
  return true;
}

export async function readPrivate(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { if (!missing(error)) throw error; });
  if (!file) return undefined;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 ||
      (info.mode & 0o7777) !== 0o600 || info.size > 1_048_576) throw unsafe();
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

export async function writeAtomic(path: string, value: string) {
  const temporary = path + "." + randomUUID() + ".tmp";
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      await file.chmod(0o600);
      await file.writeFile(value, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    const directory = await open(dirname(path), constants.O_RDONLY);
    try {
      await directory.sync().catch(error => {
        if (process.platform !== "darwin" || !["EINVAL", "ENOTSUP"].includes(error.code)) throw error;
      });
    } finally { await directory.close(); }
  } finally {
    await removeFile(temporary);
  }
}

export async function removeFile(path: string) {
  await unlink(path).catch(error => { if (!missing(error)) throw error; });
}

export class Secrets {
  constructor(private root: string, private readAccounts?: ReadAccounts) {}

  async read() {
    if (await privateDirectory(this.root, false, this.readAccounts)) {
      return readPrivate(join(this.root, "credentials"));
    }
  }

  async write(value: string) {
    await privateDirectory(this.root, true, this.readAccounts);
    await writeAtomic(join(this.root, "credentials"), value);
  }

  async clear() {
    if (await privateDirectory(this.root, false, this.readAccounts)) {
      for (const name of await readdir(this.root)) {
        if (name === "credentials" || /^credentials\.[a-f0-9-]{36}\.tmp$/.test(name)) {
          await removeFile(join(this.root, name));
        }
      }
    }
  }
}
