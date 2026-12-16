import { closeSync, constants, fstatSync } from "node:fs";
import { visibleName } from "./desktop-files-tools.ts";

// Darwin <sys/fcntl.h> and <sys/stdio.h>. Never retry with weaker resolution.
const AT_FDCWD = -2;
const O_CLOEXEC = 0x01000000;
const O_NOFOLLOW_ANY = 0x20000000;
const O_RESOLVE_BENEATH = 0x1000;
const O_EVTONLY = 0x8000;
const RENAME_EXCL = 0x04;
const RENAME_NOFOLLOW_ANY = 0x10;
const RENAME_RESOLVE_BENEATH = 0x20;
const flags = O_CLOEXEC | O_NOFOLLOW_ANY | constants.O_NONBLOCK;
const cString = (name: string) => Buffer.from(name + "\0");

function darwin() {
  const { dlopen, read, toBuffer } = require("bun:ffi") as typeof import("bun:ffi");
  const readdir = process.arch === "x64" ? "readdir$INODE64" : "readdir";
  const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
    openat: { args: ["i32", "ptr", "i32"], returns: "i32" },
    fgetattrlist: { args: ["i32", "ptr", "ptr", "u64", "u64"], returns: "i32" },
    fdopendir: { args: ["i32"], returns: "ptr" },
    [readdir]: { args: ["ptr"], returns: "ptr" },
    closedir: { args: ["ptr"], returns: "i32" },
    renameatx_np: { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" },
    __error: { args: [], returns: "ptr" },
  });
  const next = symbols[readdir]!;
  const errorLocation = symbols["__error"];
  const errno = () => read.i32(errorLocation()!);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  // ATTR_CMN_NAME, ATTR_CMN_FNDRINFO and ATTR_CMN_FLAGS. Darwin packs the name
  // reference, 32 Finder bytes and BSD flags after a 4-byte length.
  const attributes = new Uint32Array([5, 0x0001 | 0x4000 | 0x40000, 0, 0, 0, 0]);
  function describeEntry(fd: number) {
    const stat = fstatSync(fd, { bigint: true });
    const info = Buffer.alloc(1100);
    if (symbols.fgetattrlist(fd, attributes, info, info.length, 0) !== 0) throw new Error();
    const start = 4 + info.readInt32LE(4);
    const end = start + info.readUInt32LE(8);
    if (start < 48 || end <= start || end > info.length || info[end - 1] !== 0) throw new Error();
    if (info.readUInt16BE(20) & 0x4000) return "hidden" as const; // kIsInvisible
    if (info.readUInt32LE(44) & 0x8000) return "hidden" as const; // UF_HIDDEN
    if (info.readUInt16BE(20) & 0x8000) return "omitted" as const; // kIsAlias
    const type = stat.isDirectory()
      ? ("folder" as const)
      : stat.isFile() && stat.nlink === 1n
        ? ("file" as const)
        : undefined;
    if (!type) return "omitted" as const;
    const name = decoder.decode(info.subarray(start, end - 1));
    if (!visibleName(name)) return "omitted" as const;
    return {
      name,
      type,
      dev: stat.dev,
      ino: stat.ino,
      birth: stat.birthtimeNs,
      size: stat.size,
      modified: stat.mtimeNs,
      changed: stat.ctimeNs,
    };
  }
  function describe(fd: number) {
    const entry = describeEntry(fd);
    return typeof entry === "object" ? entry : undefined;
  }

  function openRoot(path: string) {
    const fd = symbols.openat(AT_FDCWD, cString(path), flags | constants.O_DIRECTORY);
    if (fd < 0) throw new Error();
    return fd;
  }

  return (path: string) => {
    const root = openRoot(path);
    const open = (relative: string, mode: number) =>
      symbols.openat(root, cString(relative), flags | O_RESOLVE_BENEATH | mode);
    return {
      // Reopen the host anchor as well as resolving descendants under the original descriptor.
      inspect(relative: string) {
        const fd = relative ? open(relative, O_EVTONLY) : openRoot(path);
        if (fd < 0) {
          if (errno() === 2) return "absent" as const; // ENOENT only
          return;
        }
        try {
          return describe(fd);
        } finally {
          closeSync(fd);
        }
      },
      inspectEntry(relative: string) {
        const fd = relative ? open(relative, O_EVTONLY) : openRoot(path);
        if (fd < 0) {
          if (errno() === 2) return "absent" as const; // ENOENT only
          return "omitted" as const;
        }
        try {
          return describeEntry(fd);
        } catch {
          return "omitted" as const;
        } finally {
          closeSync(fd);
        }
      },
      pinned: () => describe(root),
      *names(relative: string, expected: NonNullable<ReturnType<typeof describe>>) {
        // Independent streams, including their offsets. Never enumerate a whole tree.
        const fd = open(relative || ".", constants.O_DIRECTORY);
        if (fd < 0) throw new Error();
        let stream;
        try {
          // Check the actual stream descriptor. A directory can be substituted
          // between validation of a handle and opening it for enumeration.
          const current = describe(fd);
          if (
            !current ||
            current.dev !== expected.dev ||
            current.ino !== expected.ino ||
            current.birth !== expected.birth ||
            current.name !== expected.name
          )
            throw new Error();
          stream = symbols.fdopendir(fd);
          if (!stream) throw new Error();
          const error = toBuffer(errorLocation()!, 0, 4);
          for (;;) {
            error.writeInt32LE(0);
            const record = next(stream);
            if (!record) {
              if (error.readInt32LE()) throw new Error();
              return;
            }
            // Darwin 64-bit struct dirent: d_namlen at 18, d_type at 20, d_name at 21.
            const length = read.u16(record, 18);
            if (!length || length > 1023 || length + 21 >= read.u16(record, 16)) throw new Error();
            yield decoder.decode(toBuffer(record, 21, length));
          }
        } finally {
          if (stream) symbols.closedir(stream);
          else closeSync(fd);
        }
      },
      // Only a second desktop root can use this descriptor. Never a path or a model handle.
      sourceDescriptor: () => root,
      rename(from: string, to: string, source?: { sourceDescriptor(): number }) {
        // The destination is always beneath the original anchor. A browser export
        // can contribute a single source under its independently opened directory.
        const result = symbols.renameatx_np(
          source ? source.sourceDescriptor() : root,
          cString(from),
          root,
          cString(to),
          RENAME_EXCL | RENAME_NOFOLLOW_ANY | RENAME_RESOLVE_BENEATH,
        );
        return result === 0 ? 0 : errno();
      },
      close: () => closeSync(root),
    };
  };
}

let native: ReturnType<typeof darwin> | undefined;
export function openDesktopRoot(path: string) {
  if (
    process.platform !== "darwin" ||
    !path.startsWith("/") ||
    path
      .slice(1)
      .split("/")
      .some((part) => !part || part === "." || part === ".." || /[\0\p{Cs}]/u.test(part))
  )
    return;
  return (native ??= darwin())(path);
}

export type DesktopRoot = NonNullable<ReturnType<typeof openDesktopRoot>>;
export type FileIdentity = NonNullable<ReturnType<DesktopRoot["pinned"]>>;
