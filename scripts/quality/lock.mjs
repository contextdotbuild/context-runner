import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

function readOwner(lockFile) {
  let contents;
  try { contents = fs.readFileSync(lockFile, "utf8"); }
  catch (error) { return error.code === "ENOENT" ? null : { kind: "ambiguous" }; }

  if (/^\s*\d+\s*$/.test(contents)) {
    const pid = Number(contents.trim());
    return Number.isSafeInteger(pid) && pid > 0 ? { kind: "owner", pid, contents } : { kind: "ambiguous" };
  }

  try {
    const value = JSON.parse(contents);
    if (value && typeof value === "object" && !Array.isArray(value)
      && Number.isSafeInteger(value.pid) && value.pid > 0) {
      return { kind: "owner", pid: value.pid, contents };
    }
  } catch { /* malformed or partially written lock files are ambiguous */ }
  return { kind: "ambiguous" };
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

function parentPid(pid) {
  const result = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" });
  const parent = Number.parseInt(result.stdout, 10);
  return Number.isInteger(parent) && parent > 0 ? parent : null;
}

function heldByAncestor(holder, pid, getParentPid) {
  const seen = new Set();
  for (let current = pid; current && current > 1 && !seen.has(current);) {
    if (current === holder) return true;
    seen.add(current);
    current = getParentPid(current);
  }
  return false;
}

function waitBriefly() {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
}

export function acquireLock({
  lockFile,
  pid = process.pid,
  isAlive = pidAlive,
  getParentPid = parentPid,
  wait = waitBriefly,
  onAcquired = ownerPid => console.log("Acquired typecheck lock for pid " + ownerPid),
  onWaiting = ownerPid => console.log("Waiting for typecheck lock held by pid " + ownerPid),
}) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  let waiting = false;
  for (;;) {
    const existing = readOwner(lockFile);
    if (existing?.kind === "owner" && existing.pid === pid) return () => {};
    if (existing?.kind === "owner" && isAlive(existing.pid)
      && heldByAncestor(existing.pid, pid, getParentPid)) return () => {};

    let fd;
    try {
      fd = fs.openSync(lockFile, "wx");
      const contents = String(pid) + "\n";
      fs.writeFileSync(fd, contents);
      onAcquired(pid);
      // Hold the descriptor so an unlinked inode cannot be recycled while
      // this owner is alive. Matching PID text alone is not ownership.
      const ownedFd = fd;
      const owned = fs.fstatSync(ownedFd);
      fd = undefined;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          const current = readOwner(lockFile);
          const stat = fs.lstatSync(lockFile);
          if (stat.isFile() && stat.dev === owned.dev && stat.ino === owned.ino
            && current?.kind === "owner" && current.pid === pid && current.contents === contents) {
            fs.unlinkSync(lockFile);
          }
        } catch { /* already released or replaced */ }
        finally { fs.closeSync(ownedFd); }
      };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd); } catch { /* already closed */ }
    }

    const holder = readOwner(lockFile);
    if (holder?.kind === "owner" && !isAlive(holder.pid)) {
      const unchanged = readOwner(lockFile);
      if (unchanged?.kind === "owner" && unchanged.pid === holder.pid
        && unchanged.contents === holder.contents && !isAlive(unchanged.pid)) {
        try { fs.unlinkSync(lockFile); } catch { /* retry create */ }
        continue;
      }
    }
    if (holder?.kind === "owner" && isAlive(holder.pid)
      && heldByAncestor(holder.pid, pid, getParentPid)) return () => {};
    if (!waiting && holder?.kind === "owner") {
      onWaiting(holder.pid);
      waiting = true;
    }
    wait();
  }
}
