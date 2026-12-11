import { realpath } from "node:fs/promises";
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

class ObsidianRead {
  #directory: ContainedDirectory | undefined;

  constructor(
    private readonly configuredRoot: string,
    private readonly root: string,
    directory: ContainedDirectory,
    private readonly onUnavailable: () => void,
  ) {
    this.#directory = directory;
  }

  async #rootIsCurrent() {
    const pinned = this.#directory;
    if (!pinned) return false;
    try {
      const currentPath = await realpath(this.configuredRoot);
      if (this.#directory !== pinned) return false;
      if (currentPath === this.root) {
        using current = new ContainedDirectory(currentPath);
        const { dev, ino } = current.identity();
        const original = pinned.identity();
        if (dev === original.dev && ino === original.ino) return true;
      }
    } catch {
      // The configured capability stays disabled until restart if the root changes.
    }
    if (this.#directory === pinned) {
      this[Symbol.dispose]();
      this.onUnavailable();
    }
    return false;
  }

  [Symbol.dispose]() {
    const directory = this.#directory;
    this.#directory = undefined;
    directory?.[Symbol.dispose]();
  }

  bind(isCurrent: () => boolean): OperatorToolBinding | undefined {
    if (!this.#directory) return;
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
          if (!(await this.#rootIsCurrent()) || !this.#directory) return unavailable;
          if (!current()) return stale;
          await using file = await this.#directory.openFile(input.data.path);
          const before = await file.stat();
          if (before.nlink !== 1 || before.size > MAX_NOTE_BYTES) return unavailable;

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
            after.nlink !== 1 ||
            after.size !== before.size ||
            after.mtimeMs !== before.mtimeMs ||
            after.ctimeMs !== before.ctimeMs
          )
            return unavailable;
          if (!current()) return stale;
          if (!(await this.#rootIsCurrent()) || !this.#directory) return unavailable;
          if (!current()) return stale;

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
    const directory = new ContainedDirectory(resolved);
    return new ObsidianRead(root, resolved, directory, onUnavailable);
  } catch {
    onUnavailable();
  }
}

export type ObsidianReadBinding = Pick<ObsidianRead, "bind">;
