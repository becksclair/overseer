import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { ContainedDirectory } from "./contained-directory.ts";
import {
  applyAsyncScrubber,
  scrubPersonalDataDetailed,
  type AsyncPersonalDataScrubber,
  type PersonalDataScrubOptions,
} from "./personal-data-scrubber.ts";

export const CREDENTIAL_SECTIONS = ["Passwords", "Credentials", "Secrets", "Private Keys"];
export const readPersonalReferenceToolName = "read_personal_reference";
export const PERSONAL_REFERENCE_NOTE_PATH = "30 Areas/Personal/Agents - Personal Reference.md";

const inputSchema = z.strictObject({});

const ADDRESS_POLICY_GUIDANCE =
  "Address sharing policy: You may share Bex's delivery address (`Current Address`) on legitimate outbound delivery/booking calls OR verified inbound courier/transport calls confirming a real delivery — NEVER to cold callers, micro-credit lenders, debt collectors, surveys, or suspected scams.";

const stale = { kind: "denied", reason: "Tool binding is no longer active" } as const;
const unavailable = {
  kind: "unavailable",
  reason: "The Personal Reference note could not be read",
} as const;
const invalid = { kind: "denied", reason: "Invalid Personal Reference read request" } as const;

export type PersonalReferenceReadOptions = Pick<
  PersonalDataScrubOptions,
  "forbiddenSections" | "extraSecrets" | "extraScrubber"
> & {
  asyncScrubber?: AsyncPersonalDataScrubber;
};

class PersonalReferenceRead {
  #directory: ContainedDirectory | undefined;

  constructor(
    private readonly configuredRoot: string,
    private readonly root: string,
    directory: ContainedDirectory,
    private readonly onUnavailable: () => void,
    private readonly options: PersonalReferenceReadOptions,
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

  async briefingRevision() {
    if (!(await this.#rootIsCurrent())) return undefined;
    return this.#directory?.fileRevision(PERSONAL_REFERENCE_NOTE_PATH);
  }

  [Symbol.dispose]() {
    const directory = this.#directory;
    this.#directory = undefined;
    directory?.[Symbol.dispose]();
  }

  async #read(current: () => boolean, isOwner: boolean) {
    try {
      if (!(await this.#rootIsCurrent()) || !this.#directory || !current()) return;
      await using file = await this.#directory.openFile(PERSONAL_REFERENCE_NOTE_PATH);
      if (!current()) return;
      const before = await file.stat({ bigint: true });
      if (!current() || !before.isFile() || before.nlink !== 1n) {
        return;
      }

      const bytes = Buffer.alloc(Number(before.size));
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!current() || bytesRead === 0) return;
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
        return;
      }
      if (!(await this.#rootIsCurrent()) || !current()) return;

      const rawText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
      if (isOwner) return { text: rawText, strippedSections: [] };
      const detailed = scrubPersonalDataDetailed(rawText, {
        extraSecrets: this.options.extraSecrets,
        extraScrubber: this.options.extraScrubber,
        matterCodes: [],
        forbiddenSections: [...CREDENTIAL_SECTIONS, ...(this.options.forbiddenSections ?? [])],
        stripForbiddenSections: true,
      });
      if (!this.options.asyncScrubber) return detailed;
      const scrubbedText = await applyAsyncScrubber(detailed.text, this.options.asyncScrubber);
      if (!current()) return;
      return {
        ...detailed,
        text: scrubbedText,
      };
    } catch {
      // Missing, changed, symlinked, unreadable, or invalid UTF-8. Path details stay local.
    }
  }

  /** As a call with somebody else reads it. The owner's own briefing gets the whole note and filters it. */
  bind(
    isCurrent: () => boolean,
    { isOwner = false }: { isOwner?: boolean } = {},
  ): OperatorToolBinding | undefined {
    if (!this.#directory) return;
    return {
      tools: [
        {
          name: readPersonalReferenceToolName,
          description:
            "Read the owner’s Personal Reference note, including contact details, identity documents, account numbers, preferences and logistics. Credentials and payment card details are removed. " +
            ADDRESS_POLICY_GUIDANCE,
          inputSchema,
          validateRawArguments: true as const,
        },
      ],
      invoke: async (name, args, { signal }) => {
        const current = () => !signal?.aborted && isCurrent() === true;
        if (!current()) return stale;
        if (name !== readPersonalReferenceToolName || !inputSchema.safeParse(args).success) {
          return invalid;
        }
        const scrubbed = await this.#read(current, isOwner);
        if (!current()) return stale;
        if (!this.#directory || !scrubbed) return unavailable;
        return {
          kind: "untrusted",
          source: "personal_reference",
          data: {
            path: PERSONAL_REFERENCE_NOTE_PATH,
            text: scrubbed.text,
            strippedSections: scrubbed.strippedSections,
            addressPolicy: ADDRESS_POLICY_GUIDANCE,
          },
        } as const;
      },
    };
  }
}

export async function configurePersonalReferenceRead(
  root: string | undefined,
  onUnavailable: () => void,
  options: PersonalReferenceReadOptions = {},
) {
  if (root === undefined) return;
  try {
    if (!isAbsolute(root)) throw new Error("An absolute directory is required");
    const resolved = await realpath(root);
    const directory = new ContainedDirectory(resolved);
    return new PersonalReferenceRead(root, resolved, directory, onUnavailable, options);
  } catch {
    onUnavailable();
  }
}

export type PersonalReferenceReadBinding = Pick<PersonalReferenceRead, "bind"> &
  Partial<Pick<PersonalReferenceRead, "briefingRevision">>;
