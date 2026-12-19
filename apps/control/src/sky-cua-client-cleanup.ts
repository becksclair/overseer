import { lstat, readdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { StartupError } from "./daemon-config.ts";

/** The overseerd command a cleanup child runs. */
const COMMAND = "sky-cua-cleanup";
const READY = "ready\n";
/** How long the service may still answer. Its own capture deadline is 50 seconds after queueing. */
export const RESPONSE_TIMEOUT_MS = 90_000;
/** Covers a capture that was still queued when its caller went away. */
const LATE_COPY_WATCH_MS = 2 * RESPONSE_TIMEOUT_MS;
const LATE_COPY_POLL_MS = 500;

const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
/** sky-cua names a copy `<request>-<uuid>.<format>`, and `.<request>-<uuid>.tmp` while writing. */
export const ownedCopy = new RegExp(
  `^(?:(overseer-${uuid})-${uuid}\\.(?:webp|jpg)|\\.(overseer-${uuid})-${uuid}\\.tmp)$`,
);
const ownedRequest = new RegExp(`^overseer-${uuid}$`);

type Owned = { uid: number; mode: number };
export const isOwn = ({ uid }: Owned) => uid === process.geteuid?.();
export const isPrivate = (entry: Owned) => isOwn(entry) && (entry.mode & 0o077) === 0;
export const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

async function serviceFolder(xdgRuntimeDir?: string) {
  if (xdgRuntimeDir) {
    if (!isAbsolute(xdgRuntimeDir)) throw new Error("The window capture folder is not private.");
    const runtimeRoot = await lstat(xdgRuntimeDir);
    if (!runtimeRoot.isDirectory() || !isPrivate(runtimeRoot))
      throw new Error("The window capture folder is not private.");
    const root = join(xdgRuntimeDir, "sky-cua");
    const parent = await lstat(root);
    if (!parent.isDirectory() || !isOwn(parent) || (parent.mode & 0o022) !== 0)
      throw new Error("The window capture folder is not private.");
    return { root, parent, xdgPrivate: true };
  }
  const root = join(tmpdir(), `sky-cua-uid-${process.geteuid?.()}`);
  const parent = await lstat(root);
  if (!parent.isDirectory() || !isOwn(parent) || (parent.mode & 0o022) !== 0)
    throw new Error("The window capture folder is not private.");
  return { root, parent, xdgPrivate: false };
}

/** Where the service puts pictures of a whole display. Nobody else may reach into it. */
export async function displayFolder(xdgRuntimeDir?: string) {
  const { root, parent, xdgPrivate } = await serviceFolder(xdgRuntimeDir);
  const folder = join(root, "captures");
  const entry = await lstat(folder);
  if (
    !entry.isDirectory() ||
    !isOwn(entry) ||
    (xdgPrivate ? (entry.mode & 0o022) !== 0 : !isPrivate(parent) && !isPrivate(entry))
  )
    throw new Error("The display capture folder is not private.");
  return folder;
}

/** The service's private folder, refused when it is a link or anyone else can change it. */
export async function copyFolder(xdgRuntimeDir?: string) {
  const { root } = await serviceFolder(xdgRuntimeDir);
  const folder = join(root, "appshots");
  const entry = await lstat(folder);
  if (!entry.isDirectory() || !isPrivate(entry))
    throw new Error("The window capture folder is not private.");
  return folder;
}

/** Unlinks the Overseer copies that `select` names, never following a link. */
export async function removeCopies(
  select: (requestId: string, path: string) => boolean | Promise<boolean>,
  xdgRuntimeDir?: string,
) {
  const folder = await copyFolder(xdgRuntimeDir);
  let removed = false;
  for (const name of await readdir(folder)) {
    const match = ownedCopy.exec(name);
    const requestId = match?.[1] ?? match?.[2];
    if (!requestId) continue;
    const path = join(folder, name);
    try {
      if (!(await select(requestId, path))) continue;
      await unlink(path);
      removed = true;
    } catch (error) {
      // Another process, or the service renaming a finished copy, got there first.
      if (!isMissing(error)) throw error;
    }
  }
  return removed;
}

/**
 * Starts a child of this executable that outlives it and removes the late copy of one request. It
 * waits until `handOver` or the end of this process closes its pipe; `dismiss` ends it when no copy
 * can follow. It resolves once the child is watching, so a capture never starts without one.
 */
export async function startSkyCuaCleanup(
  requestId: string,
  stop: AbortSignal,
  xdgRuntimeDir?: string,
) {
  stop.throwIfAborted();
  // A compiled overseerd is its own entry point; from source, Bun needs the file.
  const compiled = import.meta.dir.startsWith("/$bunfs/");
  const entry = compiled ? [] : ["--no-env-file", join(import.meta.dir, "main.ts")];
  const child = Bun.spawn([process.execPath, ...entry, COMMAND, requestId], {
    cwd: "/",
    // Nothing else is inherited: the daemon's environment holds credentials.
    env: xdgRuntimeDir
      ? { TMPDIR: tmpdir(), XDG_RUNTIME_DIR: xdgRuntimeDir }
      : { TMPDIR: tmpdir() },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    // Its own process group, so stopping the daemon's does not stop the cleanup.
    detached: true,
  });
  const dismiss = () => child.kill("SIGKILL");
  stop.addEventListener("abort", dismiss, { once: true });
  try {
    const { value } = await child.stdout.getReader().read();
    if (!value || Buffer.from(value).toString() !== READY)
      throw new Error("The window capture cleanup did not start.");
  } catch (error) {
    dismiss();
    throw error;
  } finally {
    stop.removeEventListener("abort", dismiss);
  }
  child.unref();
  return { dismiss, handOver: () => void child.stdin.end() };
}

/**
 * The cleanup child. It knows one request ID and the temporary folder, and only lists names and
 * unlinks: it opens no image and no socket. It always ends, even if its pipe never closes.
 */
export async function skyCuaCleanupCommand([requestId, ...rest]: string[]): Promise<void> {
  if (!requestId || !ownedRequest.test(requestId) || rest.length > 0)
    throw new StartupError("sky-cua-cleanup needs one request ID");
  const closed = Promise.withResolvers<void>();
  process.stdin.once("end", closed.resolve);
  process.stdin.once("error", closed.resolve);
  process.stdin.resume();
  process.stdout.write(READY);
  await Promise.race([closed.promise, delay(RESPONSE_TIMEOUT_MS)]);

  const xdgRuntimeDir =
    process.platform === "linux" &&
    process.env.XDG_RUNTIME_DIR &&
    isAbsolute(process.env.XDG_RUNTIME_DIR)
      ? process.env.XDG_RUNTIME_DIR
      : undefined;
  // Counted rather than timed by the clock, so a Mac that sleeps meanwhile does not end the watch.
  for (let polls = LATE_COPY_WATCH_MS / LATE_COPY_POLL_MS; polls > 0; polls--) {
    if (await removeCopies((owner) => owner === requestId, xdgRuntimeDir).catch(() => false)) break;
    await delay(LATE_COPY_POLL_MS);
  }
  process.exit(0);
}
