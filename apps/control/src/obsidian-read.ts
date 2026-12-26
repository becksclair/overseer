import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { ContainedDirectory } from "./contained-directory.ts";

const MAX_NOTE_BYTES = 16 * 1024;
const MAX_DISCOVERY_CONFIG_BYTES = 64 * 1024;
const MAX_CANDIDATES = 32;
const MAX_MATCHES = 5;
const MAX_DISCOVERY_RESULT_BYTES = 8 * 1024;
export const obsidianReadNoteToolName = "obsidian_read_note";
export const obsidianFindNotesToolName = "obsidian_find_notes";
const notePath = z
  .string()
  .max(1024)
  .refine(
    (path) =>
      path.endsWith(".md") &&
      !/^[a-z]:/i.test(path) &&
      !path.includes("\\") &&
      !path.includes("\0") &&
      path.split("/").every((part) => part.length > 0 && !part.startsWith(".")),
  );
const noteInput = z.strictObject({ path: notePath });
// With the Unicode flag, valid surrogate pairs are a single code point outside this class.
const loneSurrogate = /\p{Surrogate}/u;
const findInput = z.strictObject({
  query: z
    .string()
    .refine(
      (value) =>
        !loneSurrogate.test(value) && Buffer.byteLength(value) <= 128 && value.trim() !== "",
    ),
});
const candidatesSchema = z
  .array(notePath.refine((path) => !loneSurrogate.test(path)))
  .min(1)
  .max(MAX_CANDIDATES)
  .refine((paths) => new Set(paths).size === paths.length);

const stale = { kind: "denied", reason: "Tool binding is no longer active" } as const;
const unavailable = { kind: "unavailable", reason: "The Obsidian note could not be read" } as const;
const invalid = { kind: "denied", reason: "Invalid Obsidian read request" } as const;

type DiscoveryConfig = { pathsJson: string | undefined; onInvalid: () => void };

export type ObsidianBindOptions = {
  /** Exclude matching candidate paths BEFORE discovery opens or searches them. */
  excludeDiscoveryPath?: (path: string) => boolean;
  /** Transform/scrub note text BEFORE discovery checks `text.includes(query)`. */
  sanitizeDiscoveryText?: (path: string, text: string) => string;
  /** Find the phrase in upper and lower case alike. */
  ignoreCase?: boolean;
};

function parseCandidates(raw: string) {
  if (Buffer.byteLength(raw) > MAX_DISCOVERY_CONFIG_BYTES) return;
  try {
    const parsed = candidatesSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // The operator gets a generic diagnostic without the supplied paths.
  }
}

class ObsidianRead {
  #directory: ContainedDirectory | undefined;

  constructor(
    private readonly configuredRoot: string,
    private readonly root: string,
    directory: ContainedDirectory,
    private readonly onUnavailable: () => void,
    private readonly candidates: readonly string[] | undefined,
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

  async briefingRevision(path: string) {
    if (!(await this.#rootIsCurrent())) return undefined;
    return this.#directory?.fileRevision(path);
  }

  [Symbol.dispose]() {
    const directory = this.#directory;
    this.#directory = undefined;
    directory?.[Symbol.dispose]();
  }

  async #readNote(path: string, current: () => boolean) {
    try {
      if (!(await this.#rootIsCurrent()) || !this.#directory || !current()) return;
      await using file = await this.#directory.openFile(path);
      if (!current()) return;
      const before = await file.stat();
      if (!current() || before.nlink !== 1 || before.size > MAX_NOTE_BYTES) return;

      const bytes = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!current() || bytesRead === 0) return;
        offset += bytesRead;
      }
      const after = await file.stat();
      if (
        !current() ||
        after.nlink !== 1 ||
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs
      )
        return;
      if (!(await this.#rootIsCurrent()) || !current()) return;

      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      // Missing, changed, unreadable, or invalid text. The path and error stay local.
    }
  }

  async #findNotes(
    candidates: readonly string[],
    query: string,
    current: () => boolean,
    bindOptions?: ObsidianBindOptions,
  ) {
    const scopedCandidates = bindOptions?.excludeDiscoveryPath
      ? candidates.filter((path) => !bindOptions.excludeDiscoveryPath!(path))
      : candidates;
    const data = {
      coverage: "configured-paths" as const,
      paths: [] as string[],
      incomplete: false,
    };
    const folded = (text: string) => (bindOptions?.ignoreCase ? text.toLowerCase() : text);
    const wanted = folded(query);
    for (const [index, path] of scopedCandidates.entries()) {
      const rawText = await this.#readNote(path, current);
      if (!current()) return stale;
      if (!this.#directory) return unavailable;
      if (rawText === undefined) {
        data.incomplete = true;
        continue;
      }
      const text = bindOptions?.sanitizeDiscoveryText
        ? bindOptions.sanitizeDiscoveryText(path, rawText)
        : rawText;
      if (!folded(text).includes(wanted)) continue;

      data.paths.push(path);
      // Pi escapes '<' when fencing the JSON, so budget those bytes too.
      const resultBytes = Buffer.byteLength(JSON.stringify(data).replaceAll("<", "\\u003c"));
      if (resultBytes > MAX_DISCOVERY_RESULT_BYTES) {
        data.paths.pop();
        data.incomplete = true;
        break;
      }
      if (data.paths.length === MAX_MATCHES && index + 1 < scopedCandidates.length) {
        data.incomplete = true;
        break;
      }
    }
    const rootCurrent = await this.#rootIsCurrent();
    if (!current()) return stale;
    if (!rootCurrent) return unavailable;
    return { kind: "untrusted", source: "obsidian", data } as const;
  }

  bind(
    isCurrent: () => boolean,
    bindOptions?: ObsidianBindOptions,
  ): OperatorToolBinding | undefined {
    if (!this.#directory) return;
    const candidates = this.candidates;
    let discoveryStarted = false;
    return {
      tools: [
        {
          name: obsidianReadNoteToolName,
          description:
            "Read one Markdown note by its exact path relative to the configured Obsidian directory.",
          inputSchema: noteInput,
        },
        ...(candidates
          ? [
              {
                name: obsidianFindNotesToolName,
                description:
                  `Find configured Obsidian notes containing an exact ${bindOptions?.ignoreCase ? "" : "case-sensitive "}phrase. ` +
                  "Returns only relative paths. Covers the configured list, with incomplete results possible. " +
                  "Each request gets one search, and what the other notes hold is unknown, not absent.",
                inputSchema: findInput,
                validateRawArguments: true as const,
              },
            ]
          : []),
      ],
      invoke: async (name, args, { signal }) => {
        const current = () => !signal?.aborted && isCurrent() === true;
        if (!current()) return stale;
        if (name === obsidianFindNotesToolName && candidates) {
          const input = findInput.safeParse(args);
          if (!input.success) return invalid;
          if (discoveryStarted)
            return { kind: "denied", reason: "Obsidian discovery already attempted" };
          discoveryStarted = true;
          return await this.#findNotes(candidates, input.data.query, current, bindOptions);
        }
        if (name !== obsidianReadNoteToolName) return invalid;
        const input = noteInput.safeParse(args);
        if (!input.success) return invalid;
        const { path } = input.data;
        const text = await this.#readNote(path, current);
        if (!current()) return stale;
        if (!this.#directory || text === undefined) return unavailable;
        return { kind: "untrusted", source: "obsidian", data: { path, text } };
      },
    };
  }
}

export async function configureObsidianRead(
  root: string | undefined,
  onUnavailable: () => void,
  discovery?: DiscoveryConfig,
) {
  if (root === undefined) return;
  const raw = discovery?.pathsJson;
  const candidates = raw === undefined ? undefined : parseCandidates(raw);
  if (raw !== undefined && !candidates) discovery?.onInvalid();
  try {
    if (!isAbsolute(root)) throw new Error("An absolute directory is required");
    const resolved = await realpath(root);
    const directory = new ContainedDirectory(resolved);
    return new ObsidianRead(root, resolved, directory, onUnavailable, candidates);
  } catch {
    onUnavailable();
  }
}

export type ObsidianReadBinding = Pick<ObsidianRead, "bind"> &
  Partial<Pick<ObsidianRead, "briefingRevision">>;
