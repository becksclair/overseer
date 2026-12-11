import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { ContainedDirectory } from "./contained-directory.ts";

const MAX_NOTE_BYTES = 16 * 1024;
export const obsidianReadNoteToolName = "obsidian_read_note";
const noteInput = z.strictObject({
  path: z
    .string()
    .max(1024)
    .refine(
      (path) =>
        path.endsWith(".md") &&
        !/^[a-z]:/i.test(path) &&
        !path.includes("\\") &&
        !path.includes("\0") &&
        path.split("/").every((part) => part.length > 0 && !part.startsWith(".")),
    ),
});

const stale = { kind: "denied", reason: "Tool binding is no longer active" } as const;
const unavailable = { kind: "unavailable", reason: "The Obsidian note could not be read" } as const;

type DirectoryIdentity = ReturnType<ContainedDirectory["identity"]>;

class ObsidianRead {
  #available = true;

  constructor(
    private readonly root: string,
    private readonly identity: DirectoryIdentity,
    private readonly onUnavailable: () => void,
  ) {}

  #openRoot() {
    if (!this.#available) return;
    let directory: ContainedDirectory | undefined;
    try {
      directory = new ContainedDirectory(this.root);
      const { dev, ino } = directory.identity();
      if (dev === this.identity.dev && ino === this.identity.ino) return directory;
    } catch {
      // The configured capability stays disabled until restart if the root changes.
    }
    directory?.[Symbol.dispose]();
    this.#available = false;
    this.onUnavailable();
  }

  bind(isCurrent: () => boolean): OperatorToolBinding | undefined {
    if (!this.#available) return;
    return {
      tools: [
        {
          name: obsidianReadNoteToolName,
          description:
            "Read one Markdown note by its exact path relative to the configured Obsidian directory.",
          inputSchema: noteInput,
        },
      ],
      invoke: async (name, args, { signal }) => {
        const current = () => !signal?.aborted && isCurrent() === true;
        if (!current()) return stale;
        const input = noteInput.safeParse(args);
        if (name !== obsidianReadNoteToolName || !input.success)
          return { kind: "denied", reason: "Invalid Obsidian read request" };

        try {
          using directory = this.#openRoot();
          if (!directory) return unavailable;
          await using file = await directory.openFile(input.data.path);
          const before = await file.stat();
          if (before.size > MAX_NOTE_BYTES) return unavailable;

          const bytes = Buffer.alloc(before.size);
          let offset = 0;
          while (offset < bytes.length) {
            if (!current()) return stale;
            const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
            if (bytesRead === 0) return unavailable;
            offset += bytesRead;
          }
          const after = await file.stat();
          if (
            after.size !== before.size ||
            after.mtimeMs !== before.mtimeMs ||
            after.ctimeMs !== before.ctimeMs
          )
            return unavailable;
          if (!current()) return stale;
          using verified = this.#openRoot();
          if (!verified) return unavailable;

          const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
          return { kind: "untrusted", source: "obsidian", data: { path: input.data.path, text } };
        } catch {
          return current() ? unavailable : stale;
        }
      },
    };
  }
}

export async function configureObsidianRead(root: string | undefined, onUnavailable: () => void) {
  if (root === undefined) return;
  try {
    if (!isAbsolute(root)) throw new Error("An absolute directory is required");
    const resolved = await realpath(root);
    const identity = await stat(resolved, { bigint: true });
    if (!identity.isDirectory()) throw new Error("An Obsidian directory is required");
    const { dev, ino } = identity;
    return new ObsidianRead(resolved, { dev, ino }, onUnavailable);
  } catch {
    onUnavailable();
  }
}

export type ObsidianReadBinding = Pick<ObsidianRead, "bind">;
