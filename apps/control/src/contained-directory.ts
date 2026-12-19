import { dlopen, read } from "bun:ffi";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { open } from "node:fs/promises";
import { getSystemErrorName } from "node:util";

// Directory handles need search permission. Bun does not expose O_SEARCH (macOS), O_PATH, or O_CLOEXEC.
const searchOnly = process.platform === "darwin" ? 0x40000000 : 0x200000;
const cloexec = process.platform === "darwin" ? 0x01000000 : 0x80000;
const directoryFlags = searchOnly | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
const createExclusiveFlags =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | cloexec;
const cString = (value: string) => Buffer.from(`${value}\0`);

export class ContainedFileError extends Error {}

function unixFileOperations() {
  const mac = process.platform === "darwin";
  if (!mac && process.platform !== "linux")
    throw new ContainedFileError("Contained file access requires macOS or Linux.");

  const libPath = mac ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
  const rename = mac ? "renameatx_np" : "renameat2";
  const errno = mac ? "__error" : "__errno_location";
  const { symbols } = dlopen(libPath, {
    openat: { args: ["i32", "ptr", "i32"], returns: "i32" },
    fchmod: { args: ["i32", "u32"], returns: "i32" },
    renameat: { args: ["i32", "ptr", "i32", "ptr"], returns: "i32" },
    unlinkat: { args: ["i32", "ptr", "i32"], returns: "i32" },
    [rename]: { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" },
    [errno]: { args: [], returns: "ptr" },
  });
  const renameAt = symbols[rename]!;
  const errorLocation = symbols[errno]!;
  // Both APIs refuse to replace even an empty directory when this flag is set.
  const noReplace = mac ? 0x4 : 0x1; // RENAME_EXCL / RENAME_NOREPLACE
  const failure = (message: string) => {
    const err = read.i32(errorLocation()!);
    const error = new ContainedFileError(message);
    return err > 0 ? Object.assign(error, { code: getSystemErrorName(-err) }) : error;
  };

  // Prefer the non-variadic `__openat` kernel stub on macOS (passes all 4 args in registers on arm64/x64),
  // falling back to `openat` + immediate `fchmod` before any write if `__openat` is absent.
  let openAtCreate: (dir: number, path: Buffer, flags: number, mode: number) => number;
  if (mac) {
    const macOpenAt = "__openat";
    try {
      const macStub = dlopen(libPath, {
        [macOpenAt]: { args: ["i32", "ptr", "i32", "u32"], returns: "i32" },
      });
      const stub = macStub.symbols[macOpenAt]!;
      openAtCreate = (dir, path, flags, mode) => stub(dir, path, flags, mode);
    } catch {
      const macFallback = dlopen(libPath, {
        openat: { args: ["i32", "ptr", "i32", "u32"], returns: "i32" },
      });
      openAtCreate = (dir, path, flags, mode) => macFallback.symbols.openat(dir, path, flags, mode);
    }
  } else {
    const linuxCreateLib = dlopen(libPath, {
      openat: { args: ["i32", "ptr", "i32", "u32"], returns: "i32" },
    });
    openAtCreate = (dir, path, flags, mode) =>
      linuxCreateLib.symbols.openat(dir, path, flags, mode);
  }

  return {
    openAt(directory: number, name: string, flags: number) {
      const fd = symbols.openat(directory, cString(name), flags);
      if (fd < 0) throw failure("Could not open a file inside the selected directory.");
      return fd;
    },
    createExclusiveAt(directory: number, name: string, mode: number) {
      const safeMode = mode & 0o777;
      const fd = openAtCreate(directory, cString(name), createExclusiveFlags, safeMode);
      if (fd < 0) throw failure("Could not create a staging file inside the selected directory.");
      if (symbols.fchmod(fd, safeMode) !== 0) {
        const err = failure("Could not set permissions on the staging file.");
        closeSync(fd);
        symbols.unlinkat(directory, cString(name), 0);
        throw err;
      }
      return fd;
    },
    publish(directory: number, staging: string, name: string) {
      if (renameAt(directory, cString(staging), directory, cString(name), noReplace) !== 0)
        throw failure("Could not publish the plugin without replacing an existing entry.");
    },
    replace(directory: number, staging: string, name: string) {
      if (symbols.renameat(directory, cString(staging), directory, cString(name)) !== 0)
        throw failure("Could not atomically replace the file inside the selected directory.");
    },
    unlink(directory: number, name: string) {
      if (symbols.unlinkat(directory, cString(name), 0) !== 0)
        throw failure("Could not remove the file inside the selected directory.");
    },
  };
}

let operations: ReturnType<typeof unixFileOperations> | undefined;
const PINNED_FD = Symbol("pinnedFd");

/** Hold the directory selected by the operator. Every descendant lookup is relative to that fd. */
export class ContainedDirectory {
  readonly #operations = (operations ??= unixFileOperations());
  readonly #fd: number;

  constructor(path: string);
  constructor(marker: typeof PINNED_FD, pinnedFd: number);
  constructor(pathOrMarker: string | typeof PINNED_FD, pinnedFd?: number) {
    if (pathOrMarker === PINNED_FD) {
      this.#fd = pinnedFd!;
      return;
    }
    const path = pathOrMarker;
    const root = openSync("/", directoryFlags);
    if (path === "/") {
      this.#fd = root;
      return;
    }
    try {
      this.#fd = this.#openBelow(root, path.slice(1), directoryFlags);
    } finally {
      closeSync(root);
    }
  }

  identity() {
    const { dev, ino } = fstatSync(this.#fd, { bigint: true });
    return { dev, ino };
  }

  requirePrivate() {
    const info = fstatSync(this.#fd);
    if (info.uid !== process.getuid!() || (info.mode & 0o077) !== 0)
      throw new ContainedFileError("Expected an owner-private directory.");
  }

  /** Open a descendant directory relative to this pinned descriptor without following links. */
  openDirectory(path: string): ContainedDirectory {
    const fd = this.#openBelow(this.#fd, path, directoryFlags);
    return new ContainedDirectory(PINNED_FD, fd);
  }

  /** Inspect a direct regular-file child via `openat(..., O_NOFOLLOW)` without leaking the fd. */
  statRegularFile(name: string) {
    this.#assertDirectName(name);
    const fd = this.#operations.openAt(this.#fd, name, fileFlags);
    try {
      const info = fstatSync(fd, { bigint: true });
      if (!info.isFile() || info.nlink !== 1n)
        throw new ContainedFileError("Cannot access a linked or non-regular file.");
      return info;
    } finally {
      closeSync(fd);
    }
  }

  /** Revalidate a cached local summary through the same pinned directory and link checks as reads. */
  async fileRevision(path: string) {
    await using file = await this.openFile(path);
    const info = await file.stat({ bigint: true });
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
  }

  async openFile(path: string) {
    const fd = this.#openBelow(this.#fd, path, fileFlags);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1)
        throw new ContainedFileError("Cannot import a linked or non-regular file.");
      // Hand Bun a duplicate of the verified descriptor, never the source pathname.
      return await open(`${process.platform === "darwin" ? "/dev/fd" : "/proc/self/fd"}/${fd}`);
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Create a new exclusive regular file directly inside this pinned directory via `openat`
   * (`O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC`) on both Linux and macOS, setting
   * permissions via `fchmod` before returning a descriptor-backed handle (never a pathname open).
   */
  async createExclusiveFile(name: string, mode: number) {
    this.#assertDirectName(name);
    const fd = this.#operations.createExclusiveAt(this.#fd, name, mode);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1)
        throw new ContainedFileError("Created staging file is not a unique regular file.");
      return await open(
        `${process.platform === "darwin" ? "/dev/fd" : "/proc/self/fd"}/${fd}`,
        constants.O_WRONLY,
      );
    } catch (error) {
      try {
        this.#operations.unlink(this.#fd, name);
      } catch {
        // Best-effort cleanup of newly created staging entry.
      }
      throw error;
    } finally {
      closeSync(fd);
    }
  }

  publish(staging: string, name: string) {
    this.#assertDirectName(staging);
    this.#assertDirectName(name);
    this.#operations.publish(this.#fd, staging, name);
  }

  /** Atomically replace `name` with `staging` inside this pinned directory. */
  replaceFile(staging: string, name: string) {
    this.#assertDirectName(staging);
    this.#assertDirectName(name);
    this.#operations.replace(this.#fd, staging, name);
  }

  /** Unlink a direct file entry inside this pinned directory. */
  unlinkFile(name: string) {
    this.#assertDirectName(name);
    this.#operations.unlink(this.#fd, name);
  }

  [Symbol.dispose]() {
    closeSync(this.#fd);
  }

  #assertDirectName(name: string) {
    if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0"))
      throw new ContainedFileError("Expected a direct filename inside the selected directory.");
  }

  #openBelow(root: number, path: string, flags: number) {
    const parts = path.split("/");
    if (parts.some((part) => !part || part === "." || part === ".." || part.includes("\0")))
      throw new ContainedFileError("Cannot import a file outside the selected package.");

    let parent = root;
    try {
      for (let i = 0; i < parts.length - 1; i++) {
        const next = this.#operations.openAt(parent, parts[i]!, directoryFlags);
        if (parent !== root) closeSync(parent);
        parent = next;
      }
      return this.#operations.openAt(parent, parts.at(-1)!, flags);
    } finally {
      if (parent !== root) closeSync(parent);
    }
  }
}
