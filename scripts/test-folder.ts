/**
 * Runs before every test file, after `test-preload.ts` (see `bunfig.toml`).
 *
 * Each process of a run keeps its temporary files in one folder and removes it at the end. A run
 * that is killed cannot, so the next one removes the folders of processes that are gone. The name
 * is short because a socket's path has little room. On macOS it has none left: the path of the
 * temporary folder is long there, and the system clears it by itself. So this is for Linux.
 */
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll } from "bun:test";

function isRunning(pid: number) {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

if (process.platform === "linux") {
  const name = `ovt-${process.pid}`;
  // A worker of a parallel run loads this again for each file, and by then has a folder of its own.
  const shared = basename(tmpdir()) === name ? dirname(tmpdir()) : tmpdir();
  const own = join(shared, name);

  for (const left of readdirSync(shared)) {
    const pid = Number(/^ovt-(\d+)$/u.exec(left)?.[1]);
    // A folder with this process's number is from an earlier process that had it.
    if (!pid || (pid !== process.pid && isRunning(pid))) continue;
    try {
      rmSync(join(shared, left), { recursive: true, force: true });
    } catch {
      // It is another account's, or another process of this run is removing it.
    }
  }

  mkdirSync(own, { mode: 0o700 });
  process.env.TMPDIR = own;
  afterAll(() => rmSync(own, { recursive: true, force: true }));
}
