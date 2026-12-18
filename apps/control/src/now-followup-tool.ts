import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { ContainedDirectory } from "./contained-directory.ts";
import {
  applyAsyncScrubber,
  findClosedFenceLineIndices,
  isPlainSetextHeadingCandidate,
  normalizeMarkdownHeadingTitle,
  scrubPersonalData,
  SETEXT_UNDERLINE_RE,
  type AsyncPersonalDataScrubber,
  type PersonalDataScrubOptions,
} from "./personal-data-scrubber.ts";

export const appendNowFollowupToolName = "append_now_followup";
export const NOW_FOLLOWUP_DIRECTORY = "00 System";
export const NOW_FOLLOWUP_FILENAME = "Now.md";
export const NOW_FOLLOWUP_NOTE_PATH = `${NOW_FOLLOWUP_DIRECTORY}/${NOW_FOLLOWUP_FILENAME}`;
export const NOW_FOLLOWUP_SECTIONS = ["Needs review", "Assistant Tasks", "Waiting"] as const;

export type NowFollowupSection = (typeof NOW_FOLLOWUP_SECTIONS)[number];

const MAX_NOW_BYTES = 256 * 1024;
const NOW_LOCK_FILENAME = ".overseer-now.lock";
const LOCK_STALE_MS = 30_000;
const LOCK_ACQUIRE_ATTEMPTS = 20;
const LOCK_RETRY_DELAY_MS = 25;
const MAX_CONCURRENT_MODIFY_RETRIES = 3;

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

/**
 * Unwraps Markdown inline images `![alt](url)` (including balanced parenthesized URLs) and
 * reference images `![alt][ref]` in linear O(n) time, then strips any remaining `!` immediately
 * before `[` so no Markdown image or Obsidian embed syntax can survive.
 */
function stripMarkdownImagesAndEmbeds(input: string): string {
  let out = "";
  let i = 0;
  const n = input.length;

  while (i < n) {
    if (input[i] === "!" && i + 1 < n && input[i + 1] === "[") {
      // Obsidian embed `![[target]]` -> drop the leading `!` so `[[target]]` stays plain link text.
      if (i + 2 < n && input[i + 2] === "[") {
        i++;
        continue;
      }
      // Find matching `]` for alt text.
      const closeBracket = input.indexOf("]", i + 2);
      if (closeBracket !== -1) {
        const alt = input.slice(i + 2, closeBracket);
        const afterBracket = closeBracket + 1;
        if (afterBracket < n && input[afterBracket] === "(") {
          // Parse balanced parentheses inside image destination URL (e.g. `https://example/a(b)`).
          let depth = 1;
          let j = afterBracket + 1;
          while (j < n && depth > 0) {
            const ch = input[j]!;
            if (ch === "\\" && j + 1 < n) {
              j += 2;
              continue;
            }
            if (ch === "(") depth++;
            else if (ch === ")") depth--;
            j++;
          }
          if (depth === 0) {
            out += alt;
            i = j;
            continue;
          }
        } else if (afterBracket < n && input[afterBracket] === "[") {
          // Reference-style image `![alt][ref]`.
          const closeRef = input.indexOf("]", afterBracket + 1);
          if (closeRef !== -1) {
            out += alt;
            i = closeRef + 1;
            continue;
          }
        }
      }
      // Unclosed or shortcut image `![alt]` — drop `!` unconditionally.
      i++;
      continue;
    }
    out += input[i]!;
    i++;
  }

  // Belt-and-suspenders: strip any remaining `!` before `[` (e.g. `!![...]` or nested cases).
  return out.replace(/!+(?=\[)/g, "");
}

export type NowFollowupOptions = {
  now?: () => Date;
  timeZone?: string;
  extraSecrets?: PersonalDataScrubOptions["extraSecrets"];
  extraScrubber?: PersonalDataScrubOptions["extraScrubber"];
  asyncScrubber?: AsyncPersonalDataScrubber;
};

function sanitizeInlineFragment(raw: string, options: NowFollowupOptions): string {
  const scrubbed = scrubPersonalData(raw, {
    extraSecrets: options.extraSecrets,
    extraScrubber: options.extraScrubber,
  });
  const preClean = scrubbed
    // Collapse all line breaks (including Unicode line/paragraph separators) and control chars.
    .replace(/[\r\n\u2028\u2029\p{Cc}]+/gu, " ")
    // Strip HTML comment markers and angle brackets first so they cannot reassemble embeds/fences.
    .replace(/<!--|-->/g, " ")
    .replace(/[<>]/g, " ")
    // Neutralize fenced code blocks.
    .replace(/`{3,}|~{3,}/g, "'");

  return (
    stripMarkdownImagesAndEmbeds(preClean)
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
 * (including decorated ATX headings like `## **Waiting**` and Setext headings like `Waiting\n-------`)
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
  const target = normalizeMarkdownHeadingTitle(section);

  let sectionHeaderEndIndex = -1;
  let sectionEndIndex = lines.length;

  for (let i = 0; i < lines.length; i++) {
    if (closedFences.has(i)) continue;
    const line = lines[i]!;

    // Check Setext heading first (`Title\n-------` or `Title\n=======`).
    const nextLine = i + 1 < lines.length && !closedFences.has(i + 1) ? lines[i + 1] : undefined;
    const setext =
      nextLine !== undefined && isPlainSetextHeadingCandidate(line)
        ? SETEXT_UNDERLINE_RE.exec(nextLine)
        : null;
    if (setext) {
      const level = setext[1]![0] === "=" ? 1 : 2;
      const title = normalizeMarkdownHeadingTitle(line.trim());
      if (sectionHeaderEndIndex === -1) {
        if (level === 2 && title === target) {
          sectionHeaderEndIndex = i + 1;
        }
      } else if (level <= 2) {
        sectionEndIndex = i;
        break;
      }
      i++; // Advance past the Setext underline line.
      continue;
    }

    const heading = ATX_HEADING_RE.exec(line);
    if (!heading) continue;
    const level = heading[1]!.length;
    const title = normalizeMarkdownHeadingTitle(stripClosingHashesLinear(heading[2]!));

    if (sectionHeaderEndIndex === -1) {
      if (level === 2 && title === target) {
        sectionHeaderEndIndex = i;
      }
    } else if (level <= 2) {
      sectionEndIndex = i;
      break;
    }
  }

  if (sectionHeaderEndIndex === -1) {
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
  while (insertAt > sectionHeaderEndIndex + 1 && lines[insertAt - 1]!.trim() === "") {
    insertAt--;
  }

  const nextLines = [...lines.slice(0, insertAt), bullet, ...lines.slice(insertAt)];
  return `${bom}${nextLines.join(eol)}${eol}`;
}

async function acquireContainedLock(
  systemDir: ContainedDirectory,
  current: () => boolean,
): Promise<boolean> {
  for (let attempt = 0; attempt < LOCK_ACQUIRE_ATTEMPTS; attempt++) {
    if (!current()) return false;
    try {
      const handle = await systemDir.createExclusiveFile(NOW_LOCK_FILENAME, 0o600);
      await handle.close();
      return true;
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (code !== "EEXIST") return false;
      // Clean up a genuinely stale lock left behind by a crashed process.
      try {
        const info = systemDir.statRegularFile(NOW_LOCK_FILENAME);
        const ageMs = Date.now() - Number(info.mtimeNs / 1_000_000n);
        if (ageMs > LOCK_STALE_MS) {
          systemDir.unlinkFile(NOW_LOCK_FILENAME);
          continue;
        }
      } catch {
        // Lock disappeared or is non-regular; retry or fail on next attempt.
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_DELAY_MS));
    }
  }
  return false;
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

  async #appendOnce(
    systemDir: ContainedDirectory,
    section: NowFollowupSection,
    bullet: string,
    current: () => boolean,
  ): Promise<"ok" | "retry" | "fail"> {
    let existingText = "";
    let existingStat:
      | { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint; mode: bigint }
      | undefined;

    try {
      await using file = await systemDir.openFile(NOW_FOLLOWUP_FILENAME);
      if (!current()) return "fail";
      const before = await file.stat({ bigint: true });
      if (
        !current() ||
        !before.isFile() ||
        before.nlink !== 1n ||
        before.size > BigInt(MAX_NOW_BYTES)
      ) {
        return "fail";
      }
      const byteLen = Number(before.size);
      const bytes = Buffer.alloc(byteLen);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!current() || bytesRead === 0) return "fail";
        offset += bytesRead;
      }
      const after = await file.stat({ bigint: true });
      if (!current() || after.nlink !== 1n) return "fail";
      if (
        after.size !== before.size ||
        after.mtimeNs !== before.mtimeNs ||
        after.ctimeNs !== before.ctimeNs
      ) {
        return "retry";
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
      if (code !== "ENOENT") return "fail";
    }

    const nextText = insertBulletUnderSection(existingText, section, bullet);
    const nextBytes = Buffer.from(nextText, "utf-8");
    if (nextBytes.byteLength > MAX_NOW_BYTES) return "fail";

    const tempName = `.overseer-now-${randomUUID()}.tmp`;
    const fileMode = existingStat ? Number(existingStat.mode & 0o777n) : 0o600;
    let tempCreated = false;
    let committed = false;

    try {
      const tmpHandle = await systemDir.createExclusiveFile(tempName, fileMode);
      tempCreated = true;
      let tmpStat: { dev: bigint; ino: bigint };
      try {
        await tmpHandle.writeFile(nextBytes);
        await tmpHandle.datasync();
        const stat = await tmpHandle.stat({ bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n) return "fail";
        tmpStat = { dev: stat.dev, ino: stat.ino };
      } finally {
        await tmpHandle.close();
      }

      // Verify the staging file we wrote is genuinely inside the pinned `00 System` fd.
      const pinnedTmp = systemDir.statRegularFile(tempName);
      if (pinnedTmp.dev !== tmpStat.dev || pinnedTmp.ino !== tmpStat.ino) return "fail";

      if (!(await this.#rootIsCurrent()) || !current()) return "fail";

      if (existingStat) {
        const currentTarget = systemDir.statRegularFile(NOW_FOLLOWUP_FILENAME);
        if (currentTarget.nlink !== 1n) return "fail";
        if (
          currentTarget.dev !== existingStat.dev ||
          currentTarget.ino !== existingStat.ino ||
          currentTarget.size !== existingStat.size ||
          currentTarget.mtimeNs !== existingStat.mtimeNs ||
          currentTarget.ctimeNs !== existingStat.ctimeNs
        ) {
          // Concurrent external modification detected: discard staging file and retry on latest content.
          return "retry";
        }
        systemDir.replaceFile(tempName, NOW_FOLLOWUP_FILENAME);
      } else {
        try {
          systemDir.publish(tempName, NOW_FOLLOWUP_FILENAME);
        } catch (error) {
          if ((error as { code?: unknown })?.code === "EEXIST") return "retry";
          throw error;
        }
      }
      committed = true;
      return "ok";
    } finally {
      if (tempCreated && !committed) {
        try {
          systemDir.unlinkFile(tempName);
        } catch {
          // Best-effort cleanup of temp file inside pinned directory.
        }
      }
    }
  }

  async #append(
    section: NowFollowupSection,
    bullet: string,
    current: () => boolean,
  ): Promise<boolean> {
    // Serialize in-process appends so concurrent calls never race on Now.md.
    const previous = this.#writeLock;
    const release = Promise.withResolvers<void>();
    this.#writeLock = previous.then(() => release.promise);
    await previous;

    try {
      if (!(await this.#rootIsCurrent()) || !this.#directory || !current()) return false;
      using systemDir = this.#directory.openDirectory(NOW_FOLLOWUP_DIRECTORY);

      // Acquire a contained cross-process exclusive lockfile inside the pinned `00 System` dir.
      const locked = await acquireContainedLock(systemDir, current);
      if (!locked) return false;

      try {
        for (let attempt = 0; attempt < MAX_CONCURRENT_MODIFY_RETRIES; attempt++) {
          const outcome = await this.#appendOnce(systemDir, section, bullet, current);
          if (outcome === "ok") return true;
          if (outcome === "fail") return false;
          // External modification detected between read and commit — re-read and retry cleanly.
        }
        return false;
      } finally {
        try {
          systemDir.unlinkFile(NOW_LOCK_FILENAME);
        } catch {
          // Best-effort release of contained lockfile.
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
        const formattedBullet = formatNowFollowupBullet(parsed.data, this.options);
        const bullet = this.options.asyncScrubber
          ? await applyAsyncScrubber(formattedBullet, this.options.asyncScrubber)
          : formattedBullet;
        if (!current()) return stale;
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
