import { dlopen, read } from "bun:ffi";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { open } from "node:fs/promises";
import { getSystemErrorName } from "node:util";

// Directory handles need search permission. Bun does not expose O_SEARCH (macOS) or O_PATH (Linux).
const searchOnly = process.platform === "darwin" ? 0x40000000 : 0x200000;
const directoryFlags = searchOnly | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
const cString = (value: string) => Buffer.from(`${value}\0`);

export class ContainedFileError extends Error {}

function unixFileOperations() {
  const mac = process.platform === "darwin";
  if (!mac && process.platform !== "linux")
    throw new ContainedFileError("Contained file access requires macOS or Linux.");

  const rename = mac ? "renameatx_np" : "renameat2";
  const errno = mac ? "__error" : "__errno_location";
  const { symbols } = dlopen(mac ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    openat: { args: ["i32", "ptr", "i32"], returns: "i32" },
    [rename]: { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" },
    [errno]: { args: [], returns: "ptr" },
  });
  const renameAt = symbols[rename]!;
  const errorLocation = symbols[errno]!;
  // Both APIs refuse to replace even an empty directory when this flag is set.
  const noReplace = mac ? 0x4 : 0x1; // RENAME_EXCL / RENAME_NOREPLACE
  const failure = (message: string) =>
    Object.assign(new ContainedFileError(message), {
      code: getSystemErrorName(-read.i32(errorLocation()!)),
    });

  return {
    openAt(directory: number, name: string, flags: number) {
      const fd = symbols.openat(directory, cString(name), flags);
      if (fd < 0) throw failure("Could not open a file inside the selected directory.");
      return fd;
    },
    publish(directory: number, staging: string, name: string) {
      if (renameAt(directory, cString(staging), directory, cString(name), noReplace) !== 0)
        throw failure("Could not publish the plugin without replacing an existing entry.");
    },
  };
}

let operations: ReturnType<typeof unixFileOperations> | undefined;

/** Hold the directory selected by the operator. Every descendant lookup is relative to that fd. */
export class ContainedDirectory {
  readonly #operations = (operations ??= unixFileOperations());
  readonly #fd: number;

  constructor(path: string) {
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

  publish(staging: string, name: string) {
    this.#operations.publish(this.#fd, staging, name);
  }

  [Symbol.dispose]() {
    closeSync(this.#fd);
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
