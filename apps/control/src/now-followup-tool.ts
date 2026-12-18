import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { ContainedDirectory } from "./contained-directory.ts";
import {
  findClosedFenceLineIndices,
  scrubPersonalData,
  type PersonalDataScrubOptions,
} from "./personal-data-scrubber.ts";

export const appendNowFollowupToolName = "append_now_followup";
export const NOW_FOLLOWUP_DIRECTORY = "00 System";
export const NOW_FOLLOWUP_FILENAME = "Now.md";
export const NOW_FOLLOWUP_NOTE_PATH = `${NOW_FOLLOWUP_DIRECTORY}/${NOW_FOLLOWUP_FILENAME}`;
export const NOW_FOLLOWUP_SECTIONS = ["Needs review", "Assistant Tasks", "Waiting"] as const;

export type NowFollowupSection = (typeof NOW_FOLLOWUP_SECTIONS)[number];

const MAX_NOW_BYTES = 256 * 1024;
const loneSurrogate = /\p{Surrogate}/u;
const safeSingleText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !loneSurrogate.test(value) && !value.includes("\0"));

const inputSchema = z.strictObject({
  section: z.enum(NOW_FOLLOWUP_SECTIONS),
  entry: safeSingleText(500),
  caller: safeSingleText(120).optional(),
  phoneNumber: safeSingleText(40).optional(),
});

const stale = { kind: "denied", reason: "Tool binding is no longer active" } as const;
const unavailable = {
  kind: "unavailable",
  reason: "The Now.md follow-up note could not be updated",
} as const;
const invalid = { kind: "denied", reason: "Invalid Now.md follow-up request" } as const;

// Strictly linear O(n) CommonMark ATX heading pattern (only up to 3 ASCII spaces, never tabs).
const ATX_HEADING_RE = /^ {0,3}(#{1,6})[ \t\u00A0]+(.+)$/;

function stripClosingHashesLinear(value: string): string {
  let end = value.length;
  while (end > 0) {
    const ch = value[end - 1]!;
    if (ch === " " || ch === "\t" || ch === "\u00A0") end--;
    else break;
  }
  let hashStart = end;
  while (hashStart > 0 && value[hashStart - 1] === "#") hashStart--;
  if (hashStart < end && hashStart > 0) {
    const before = value[hashStart - 1]!;
    if (before === " " || before === "\t" || before === "\u00A0") {
      end = hashStart - 1;
      while (end > 0) {
        const ch = value[end - 1]!;
        if (ch === " " || ch === "\t" || ch === "\u00A0") end--;
        else break;
      }
    }
  }
  return value.slice(0, end).trim();
}

export type NowFollowupOptions = {
  now?: () => Date;
  timeZone?: string;
  extraSecrets?: PersonalDataScrubOptions["extraSecrets"];
  extraScrubber?: PersonalDataScrubOptions["extraScrubber"];
};

function sanitizeInlineFragment(raw: string, options: NowFollowupOptions): string {
  const scrubbed = scrubPersonalData(raw, {
    extraSecrets: options.extraSecrets,
    extraScrubber: options.extraScrubber,
  });
  return (
    scrubbed
      // Collapse all line breaks (including Unicode line/paragraph separators) and control chars.
      .replace(/[\r\n\u2028\u2029\p{Cc}]+/gu, " ")
      // Strip HTML comment markers and angle brackets first so they cannot reassemble embeds/fences.
      .replace(/<!--|-->/g, " ")
      .replace(/[<>]/g, " ")
      // Neutralize fenced code blocks, Obsidian embeds, and Markdown images.
      .replace(/`{3,}|~{3,}/g, "'")
      .replace(/!\[\[/g, "[[")
      .replace(/!\[([^[\]]*)\]\([^()]*\)/g, "$1")
      .replace(/\s+/g, " ")
      .trim()
      // Strip leading Markdown structural markers so the fragment stays plain inline text.
      .replace(/^(?:[#>*+-]+\s+)+/, "")
      .trim()
  );
}

const padTwoDigits = (n: number) => String(n).padStart(2, "0");

function formatTimestamp(date: Date, timeZone?: string): string {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).formatToParts(date);
      const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
      return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
    } catch {
      // Fall back to UTC formatting if the configured timezone is invalid.
    }
  }
  return (
    `${date.getUTCFullYear()}-${padTwoDigits(date.getUTCMonth() + 1)}-${padTwoDigits(date.getUTCDate())} ` +
    `${padTwoDigits(date.getUTCHours())}:${padTwoDigits(date.getUTCMinutes())}`
  );
}

export function formatNowFollowupBullet(
  input: { entry: string; caller?: string; phoneNumber?: string },
  options: NowFollowupOptions = {},
): string {
  const timestamp = formatTimestamp((options.now ?? (() => new Date()))(), options.timeZone);
  const entry = sanitizeInlineFragment(input.entry, options);
  const caller = input.caller ? sanitizeInlineFragment(input.caller, options) : "";
  const phone = input.phoneNumber ? sanitizeInlineFragment(input.phoneNumber, options) : "";

  const meta = [caller, phone].filter(Boolean).join(", ");
  const prefix = meta ? `(${meta}) ` : "";
  return `- [${timestamp}] ${prefix}${entry || "(empty)"}`;
}

/**
 * Pure append-only Markdown insertion helper: inserts `bullet` directly under `## <section>`
 * without modifying or deleting any existing line, or creates `## <section>` at the end if absent.
 */
export function insertBulletUnderSection(
  existing: string,
  section: NowFollowupSection,
  bullet: string,
): string {
  const hasBom = existing.startsWith("\uFEFF");
  const content = hasBom ? existing.slice(1) : existing;
  const bom = hasBom ? "\uFEFF" : "";
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  if (content.length === 0) {
    return `${bom}## ${section}${eol}${bullet}${eol}`;
  }

  const hasTrailingNewline = content.endsWith("\n");
  const rawBody = hasTrailingNewline
    ? content.slice(0, content.endsWith("\r\n") ? -2 : -1)
    : content;
  const lines = rawBody.split(/\r?\n/);
  const closedFences = findClosedFenceLineIndices(lines);
  const target = section.toLowerCase();

  let sectionHeaderIndex = -1;
  let sectionEndIndex = lines.length;

  for (let i = 0; i < lines.length; i++) {
    if (closedFences.has(i)) continue;
    const heading = ATX_HEADING_RE.exec(lines[i]!);
    if (!heading) continue;
    const level = heading[1]!.length;
    const title = stripClosingHashesLinear(heading[2]!).toLowerCase();

    if (sectionHeaderIndex === -1) {
      if (level === 2 && title === target) {
        sectionHeaderIndex = i;
      }
    } else if (level <= 2) {
      sectionEndIndex = i;
      break;
    }
  }

  if (sectionHeaderIndex === -1) {
    const separator =
      content.endsWith("\n\n") || content.endsWith("\r\n\r\n")
        ? ""
        : hasTrailingNewline
          ? eol
          : `${eol}${eol}`;
    return `${existing}${separator}## ${section}${eol}${bullet}${eol}`;
  }

  // Insert directly after the last non-blank line in the section so inter-section spacing stays intact.
  let insertAt = sectionEndIndex;
  while (insertAt > sectionHeaderIndex + 1 && lines[insertAt - 1]!.trim() === "") {
    insertAt--;
  }

  const nextLines = [...lines.slice(0, insertAt), bullet, ...lines.slice(insertAt)];
  return `${bom}${nextLines.join(eol)}${eol}`;
}

class NowFollowupWriter {
  #directory: ContainedDirectory | undefined;
  #writeLock: Promise<void> = Promise.resolve();

  constructor(
    private readonly configuredRoot: string,
    private readonly root: string,
    directory: ContainedDirectory,
    private readonly onUnavailable: () => void,
    private readonly options: NowFollowupOptions,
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
      // Keep disabled until restart if the configured root disappears or changes.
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

  async #append(
    section: NowFollowupSection,
    bullet: string,
    current: () => boolean,
  ): Promise<boolean> {
    // Serialize in-process appends so concurrent calls never overwrite each other.
    const previous = this.#writeLock;
    const release = Promise.withResolvers<void>();
    this.#writeLock = previous.then(() => release.promise);
    await previous;

    try {
      if (!(await this.#rootIsCurrent()) || !this.#directory || !current()) return false;
      using systemDir = this.#directory.openDirectory(NOW_FOLLOWUP_DIRECTORY);
      const systemDirPath = await realpath(join(this.root, NOW_FOLLOWUP_DIRECTORY));
      const pinnedSystemId = systemDir.identity();
      using verifySystemDir = new ContainedDirectory(systemDirPath);
      const verifiedSystemId = verifySystemDir.identity();
      if (
        pinnedSystemId.dev !== verifiedSystemId.dev ||
        pinnedSystemId.ino !== verifiedSystemId.ino
      ) {
        return false;
      }

      let existingText = "";
      let existingStat:
        | { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint; mode: bigint }
        | undefined;

      try {
        await using file = await systemDir.openFile(NOW_FOLLOWUP_FILENAME);
        if (!current()) return false;
        const before = await file.stat({ bigint: true });
        if (
          !current() ||
          !before.isFile() ||
          before.nlink !== 1n ||
          before.size > BigInt(MAX_NOW_BYTES)
        ) {
          return false;
        }
        const byteLen = Number(before.size);
        const bytes = Buffer.alloc(byteLen);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
          if (!current() || bytesRead === 0) return false;
          offset += bytesRead;
        }
        const after = await file.stat({ bigint: true });
        if (
          !current() ||
          after.nlink !== 1n ||
          after.size !== before.size ||
          after.mtimeNs !== before.mtimeNs ||
          after.ctimeNs !== before.ctimeNs
        ) {
          return false;
        }
        existingText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
        existingStat = {
          dev: before.dev,
          ino: before.ino,
          size: before.size,
          mtimeNs: before.mtimeNs,
          ctimeNs: before.ctimeNs,
          mode: before.mode,
        };
      } catch (error) {
        // Only treat ENOENT as a fresh Now.md; symlinks, hardlinks, directories, and I/O errors fail closed.
        const code = (error as { code?: unknown })?.code;
        if (code !== "ENOENT") return false;
      }

      const nextText = insertBulletUnderSection(existingText, section, bullet);
      const nextBytes = Buffer.from(nextText, "utf-8");
      if (nextBytes.byteLength > MAX_NOW_BYTES) return false;

      const tempName = `.overseer-now-${randomUUID()}.tmp`;
      const fileMode = existingStat ? Number(existingStat.mode & 0o777n) : 0o600;
      let tempCreated = false;
      let committed = false;

      try {
        const tmpHandle = await systemDir.createExclusiveFile(tempName, fileMode, systemDirPath);
        tempCreated = true;
        let tmpStat: { dev: bigint; ino: bigint };
        try {
          await tmpHandle.writeFile(nextBytes);
          await tmpHandle.datasync();
          const stat = await tmpHandle.stat({ bigint: true });
          if (!stat.isFile() || stat.nlink !== 1n) return false;
          tmpStat = { dev: stat.dev, ino: stat.ino };
        } finally {
          await tmpHandle.close();
        }

        // Verify the staging file we wrote is genuinely inside the pinned `00 System` fd.
        const pinnedTmp = systemDir.statRegularFile(tempName);
        if (pinnedTmp.dev !== tmpStat.dev || pinnedTmp.ino !== tmpStat.ino) return false;

        if (!(await this.#rootIsCurrent()) || !current()) return false;

        if (existingStat) {
          const currentTarget = systemDir.statRegularFile(NOW_FOLLOWUP_FILENAME);
          if (
            currentTarget.dev !== existingStat.dev ||
            currentTarget.ino !== existingStat.ino ||
            currentTarget.size !== existingStat.size ||
            currentTarget.mtimeNs !== existingStat.mtimeNs ||
            currentTarget.ctimeNs !== existingStat.ctimeNs ||
            currentTarget.nlink !== 1n
          ) {
            return false;
          }
          systemDir.replaceFile(tempName, NOW_FOLLOWUP_FILENAME);
        } else {
          systemDir.publish(tempName, NOW_FOLLOWUP_FILENAME);
        }
        committed = true;
        return true;
      } finally {
        if (tempCreated && !committed) {
          try {
            systemDir.unlinkFile(tempName);
          } catch {
            // Best-effort cleanup of temp file inside pinned directory.
          }
        }
      }
    } catch {
      return false;
    } finally {
      release.resolve();
    }
  }

  bind(isCurrent: () => boolean): OperatorToolBinding | undefined {
    if (!this.#directory) return;
    return {
      tools: [
        {
          name: appendNowFollowupToolName,
          description:
            "Append a single follow-up bullet to Bex's `00 System/Now.md` note under `Needs review`, `Assistant Tasks`, or `Waiting`. " +
            "Append-only: never modifies or deletes existing notes. Accidental sensitive tokens are scrubbed automatically before writing.",
          inputSchema,
          validateRawArguments: true as const,
        },
      ],
      invoke: async (name, args, { signal }) => {
        const current = () => !signal?.aborted && isCurrent() === true;
        if (!current()) return stale;
        if (name !== appendNowFollowupToolName) return invalid;
        const parsed = inputSchema.safeParse(args);
        if (!parsed.success) return invalid;

        if (sanitizeInlineFragment(parsed.data.entry, this.options).length === 0) {
          return invalid;
        }
        const bullet = formatNowFollowupBullet(parsed.data, this.options);
        const ok = await this.#append(parsed.data.section, bullet, current);
        if (!current()) return stale;
        if (!this.#directory || !ok) return unavailable;
        return {
          kind: "untrusted",
          source: "now_followup",
          data: {
            path: NOW_FOLLOWUP_NOTE_PATH,
            section: parsed.data.section,
            bullet,
          },
        } as const;
      },
    };
  }
}

export async function configureNowFollowupWrite(
  root: string | undefined,
  onUnavailable: () => void,
  options: NowFollowupOptions = {},
) {
  if (root === undefined) return;
  try {
    if (!isAbsolute(root)) throw new Error("An absolute directory is required");
    const resolved = await realpath(root);
    const directory = new ContainedDirectory(resolved);
    return new NowFollowupWriter(root, resolved, directory, onUnavailable, options);
  } catch {
    onUnavailable();
  }
}

export type NowFollowupWriteBinding = Pick<NowFollowupWriter, "bind">;
