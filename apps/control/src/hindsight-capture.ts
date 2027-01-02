import { createHash } from "node:crypto";
import type { SourceLabel } from "@overseer/protocol";
import { z } from "zod";
import { CollectiveMemory } from "./hindsight-collective.ts";
import type { ImportOperation } from "./hindsight-imports.ts";
import { includeExchange } from "./hindsight-exchange.ts";
import { OlderCalls } from "./hindsight-older-calls.ts";
import type { Ledger } from "./ledger.ts";
import { HindsightSpeech, type OpenCall } from "./hindsight-live.ts";
import { HindsightMemoryError } from "./hindsight-memory-mcp.ts";
import { type HindsightMemory, memoryRecallInput, memoryRetainInput } from "./hindsight-memory.ts";
import { type Claim, claimSources, RecallPages, type RecallPage } from "./hindsight-recall.ts";
import {
  hindsightRetainRequest,
  type HindsightReceipts,
  type HindsightRetainRequest,
  type HindsightScope,
  type RetainOutcome,
} from "./hindsight-receipts.ts";
import { outdatedRules } from "./hindsight-rules.ts";
import { asRemembered } from "./looked-up-passwords.ts";
import { isMemorable, type MemorableTurn, type Turn } from "./private-memory.ts";

export type HindsightCaptureRow = { sequence: number; capture: Turn | null };
export type ReadHindsightCapture = (
  scope: HindsightScope,
  after: number,
  limit: number,
) => readonly HindsightCaptureRow[];

const recallTool = {
  name: "memory_recall",
  description:
    "Search the owner's long-term memory: what they said in earlier conversations and what was found out for them, such as the people, shops and places in their life, how they deal with each, and what they prefer. The numbers in later point to dated entries (entry) from the next three exchanges. Check whether they correct the earlier claim. Distinct results come first, with repeated evidence and the current request available on later pages. When more is true, call again with the same query and the returned continuation. Each continuation works once. A partial result can remain incomplete even when more is false. `heard` marks what was said on a call and written down by speech recognition, so a name in it is spelled by its sound. What the owner said later, by `eventTime`, may correct it. `ownerSaidLater` means that something the owner said after one of these results is still to come, which may correct it. `derived` marks a summary that the memory service wrote. Its `eventTime` is when the newest of its sources was said. `sourceAuthor` names someone else who wrote a memory, or only part of its sources if it has `othersWrotePart`. `rulesRemoved` marks what was said around the time that this many standing rules were saved from it that no longer hold, as they were removed later. With `rulesChanged` they were changed later, and the current list has them as they stand now.",
  risk: "read-only",
  inputSchema: memoryRecallInput,
} as const;
/**
 * How memory works, not that something has been saved: nobody sees that while she answers. Without it,
 * the Brain told the owner that it could not keep a wish which was kept all the same.
 */
export const SAVED_BY_ITSELF =
  "Memory reads by itself what the owner says and types to you, usually soon afterwards, without showing you when. That is how a wish, a fact about somebody or where something is gets kept: it needs no other tool, and you find it there later.";
const retainTool = {
  name: "memory_retain",
  description:
    "Retain a memory in the configured Hindsight bank: what is so, about the owner, their people and their life. How a task is done is a skill, and how you should act from now on is a standing instruction.",
  risk: "external-side-effect",
  inputSchema: memoryRetainInput,
} as const;

export const hindsightToolNames: readonly string[] = [recallTool.name, retainTool.name];

type Binding = {
  scope: HindsightScope;
  trigger: "user" | "read-only";
  commandId?: string;
  /** Whether what the owner says goes to memory while capture is on. It can change during a request. */
  isCaptured?: () => boolean;
  isCurrent: () => boolean;
  claimRetain: (
    claim: Readonly<{ requestId: string; destination: string; content: string }>,
  ) => boolean;
};
type RetainResult = { kind: "retain"; documentId: string; status: RetainOutcome };
export type HindsightBackgroundItem = {
  speaker?: string;
  listener?: string;
  text: string;
  domain?: string;
  sourceRole?: "user" | "assistant";
  /** Who wrote it, if that is neither the owner nor the assistant. */
  sourceAuthor?: string;
  /** They wrote some of what it was made from, and not all of it or nobody knows. */
  othersWrotePart?: true;
  eventTime?: string;
  /** The memory service wrote it from what was said. */
  derived?: true;
  /** Said on a call and written down by speech recognition. */
  heard?: true;
  /** As in `Claim`. */
  entry?: number;
  later?: number[];
  linkedOnly?: true;
  rulesRemoved?: number;
  rulesChanged?: number;
  /** What it drew on outside. What it says of them is their claim. */
  sources?: readonly SourceLabel[];
};

export type HindsightToolResult =
  | { kind: "recall"; value: RecallPage }
  | RetainResult
  | { kind: "denied" | "unavailable"; reason: string };

function denied(reason: string): HindsightToolResult {
  return { kind: "denied", reason };
}
const stale = () => denied("Memory tool binding is no longer active");

export class HindsightIntegration {
  readonly #pendingRetains = new Set<Promise<RetainResult | undefined>>();
  readonly #speech: HindsightSpeech;
  readonly ownerCard;
  /** Memories saved since the daemon started, so that no earlier lookup hides a new one. */
  savedMemories = 0;

  /** Changes when memory is withdrawn or the service refuses this daemon, so nothing recalled before is used again. */
  get recallGrant() {
    return this.memory instanceof CollectiveMemory
      ? this.memory.rejections + this.memory.withdrawals
      : 0;
  }

  olderCalls?: OlderCalls;
  personaName?: (sessionId: string) => string;

  enableOlderCalls(ledger: Ledger, busy: () => boolean) {
    if (!(this.memory instanceof CollectiveMemory)) return;
    this.memory.includeExchange = (anchors, commandId) =>
      includeExchange(ledger, this.receipts, anchors, commandId);
    if (!ledger.conversation.id) return;
    this.olderCalls = new OlderCalls(
      ledger,
      this.#speech,
      this.memory.destination,
      this.memory.documentId,
      (request, turn, reserve, operation) =>
        this.retain(request, turn.text, () => this.captureEnabled, { ...turn, reserve, operation }),
      busy,
    );
  }

  #onSpeech?: (scope: HindsightScope) => void;
  #closing: Promise<void> | undefined;
  /** The last save did not get as far as being sent. That leaves no receipt, and it is tried again. */
  #isOutOfReach = false;

  constructor(
    private readonly memory: HindsightMemory | CollectiveMemory,
    private readonly receipts: HindsightReceipts,
    private readonly onCaptureError?: (message: string) => void,
  ) {
    this.#speech = new HindsightSpeech(receipts);
    if (memory instanceof CollectiveMemory) {
      memory.receipts = receipts;
      memory.outdatedRules = (saved) => outdatedRules(this.#speech, saved);
      this.ownerCard = memory.ownerCardCache(receipts.database);
    }
  }

  get captureEnabled() {
    return !this.#closing && this.receipts.captureDestination() === this.memory.destination;
  }

  /** Whether the last that is known of a save is no refusal and no outage. */
  #isSaving() {
    return !this.#isOutOfReach && !this.receipts.lastCaptureFailed(this.memory.destination);
  }

  /** Something was said on a call of this session, or the call is over. Never waits for memory. */
  spoke(sessionId: string) {
    if (!this.#onSpeech) return;
    try {
      for (const scope of this.#speech.pending(sessionId)) this.#onSpeech(scope);
    } catch {
      this.onCaptureError?.("Unable to save what was said.");
    }
  }

  /** Calls `listener` for each conversation with speech to save, first for what is there already. */
  onSpeech(listener: (scope: HindsightScope) => void) {
    this.#onSpeech = listener;
    for (const scope of this.#speech.pending()) listener(scope);
    return () => {
      this.#onSpeech = undefined;
    };
  }

  /** Drops what waits for a conversation that is kept out of memory. It is never sent later. */
  discardCapture(scope: HindsightScope) {
    this.receipts.skipCapture(scope);
  }

  /** Saves the stretches of speech that are complete. */
  async captureSpeech(
    scope: HindsightScope,
    isCurrent: () => boolean,
    openCall: () => OpenCall | undefined,
  ) {
    const current = () => this.captureEnabled && isCurrent() === true;
    while (current()) {
      const speech = this.#speech.next(scope, openCall());
      if (!speech) return;
      const request = hindsightRetainRequest(
        scope,
        "capture",
        speech.id,
        this.memory.destination,
        speech.text,
        this.memory.documentId,
      );
      const retained = await this.retain(request, speech.text, current, {
        role: speech.role,
        sources: speech.sources,
        occurredAt: speech.occurredAt,
        reserve: () => this.#speech.reserve(request, speech, openCall()),
      });
      if (retained || !current()) continue;
      if (Bun.deepEquals(this.#speech.next(scope, openCall()), speech)) return "retry";
    }
  }

  async capture(scope: HindsightScope, read: ReadHindsightCapture, isCurrent: () => boolean) {
    const source = { ...scope };
    const collective = this.memory instanceof CollectiveMemory;
    const current = () => this.captureEnabled && isCurrent() === true;
    while (current()) {
      let after = this.receipts.cursor(source);
      const page = read(source, after, 32);
      if (page.length === 0) return;

      let previous = after;
      for (const [index, { sequence, capture }] of page.entries()) {
        if (!Number.isSafeInteger(sequence) || sequence <= previous)
          throw new Error("Hindsight capture feed is out of sequence");
        previous = sequence;

        const kept = capture && isMemorable(capture) ? capture : undefined;
        if (!kept && index + 1 < page.length) continue;
        if (!current()) return;
        if (kept) {
          const request = hindsightRetainRequest(
            source,
            "capture",
            String(sequence),
            this.memory.destination,
            kept.text,
            this.memory.documentId,
          );
          // The owner may take it back while it waits, or while the ones before it are saved.
          const isKept = () => read(source, sequence - 1, 1)[0]?.capture?.text === kept.text;
          const retained = await this.retain(request, kept.text, () => current() && isKept(), {
            role: kept.role,
            sources: kept.sources,
            occurredAt: collective ? this.receipts.captureTime(source, sequence) : undefined,
            reserve: () => this.receipts.accountCapture(source, after, sequence, request),
          });
          if (!retained) {
            if (!current()) return;
            if (this.receipts.cursor(source) === after && isKept()) return "retry";
            break;
          }
        } else if (!this.receipts.accountCapture(source, after, sequence)) {
          break;
        }
        after = sequence;
      }
    }
  }

  bind({ scope, trigger, isCaptured, isCurrent, claimRetain, commandId }: Binding) {
    const source = { ...scope };
    const collective = this.memory instanceof CollectiveMemory;
    const explicitRetain = trigger === "user" && !collective;
    const pages = new RecallPages(this.memory, commandId);
    const savesByItself = () => isCaptured?.() === true && this.captureEnabled && this.#isSaving();
    const recall = {
      ...recallTool,
      // Read for each request to the model, as any of it can change while she works.
      get description() {
        return savesByItself()
          ? `${recallTool.description} ${SAVED_BY_ITSELF}`
          : recallTool.description;
      },
      inputSchema: (collective ? this.memory.recallInput : memoryRecallInput).extend({
        continuation: z.uuid().optional(),
      }),
    };
    return {
      tools: explicitRetain ? [recall, retainTool] : [recall],
      invoke: async (
        name: string,
        args: unknown,
        trustedCallId?: string,
        signal?: AbortSignal,
      ): Promise<HindsightToolResult> => {
        const current = () => !this.#closing && !signal?.aborted && isCurrent() === true;
        if (!current()) return stale();
        if (name === recallTool.name) {
          const input = recall.inputSchema.safeParse(args).data;
          if (!input) return denied("Invalid memory recall arguments");
          try {
            const value = await pages.read(input, current, signal);
            if (!current()) return stale();
            return value
              ? { kind: "recall", value }
              : denied("Invalid or expired memory continuation");
          } catch {
            return current() ? { kind: "unavailable", reason: "Hindsight recall failed" } : stale();
          }
        }

        if (name !== retainTool.name || !explicitRetain)
          return denied("Memory tool is unavailable for this trigger");
        const input = memoryRetainInput.safeParse(args).data;
        if (!input || typeof trustedCallId !== "string" || !trustedCallId)
          return denied("Invalid memory retain request");

        const request = hindsightRetainRequest(
          source,
          "tool",
          trustedCallId,
          this.memory.destination,
          input.content,
        );
        const previous = this.replay(request);
        if (previous) return previous;
        const claim = {
          requestId: request.id,
          destination: request.destination,
          content: input.content,
        };
        if (claimRetain(claim) !== true || !current())
          return denied("Memory retention is not authorized");
        if (!this.receipts.reserve(request)) return this.replay(request) ?? stale();

        const result = await this.retain(request, input.content, current);
        return current() && result ? result : stale();
      },
    };
  }

  /**
   * Idempotently retains a server-scrubbed learned preference or venue fact (for example after an
   * autonomous outbound phone errand) into either stock Hindsight or Collective memory.
   * Respects `captureEnabled`, short-circuits on existing receipts, and handles deleted sessions.
   */
  async retainLearnedFact(input: {
    scope: HindsightScope;
    requestKey: string;
    content: string;
    /** Who told it, if it was not the owner. */
    sources?: readonly SourceLabel[];
    occurredAt?: string;
  }): Promise<RetainResult | undefined> {
    if (this.#closing || !this.captureEnabled) return undefined;
    const content = input.content.trim();
    if (!content) return undefined;
    const request = hindsightRetainRequest(
      input.scope,
      "tool",
      input.requestKey,
      this.memory.destination,
      content,
      this.memory.documentId,
    );
    const previous = this.replay(request);
    if (previous) return previous.kind === "retain" ? previous : undefined;

    const safeReserve = (): boolean => {
      try {
        return this.receipts.reserve(request);
      } catch {
        return false;
      }
    };

    const collective = this.memory instanceof CollectiveMemory;
    if (collective) {
      return this.retain(request, content, () => !this.#closing && this.captureEnabled, {
        role: "assistant",
        sources: input.sources ?? [],
        occurredAt: input.occurredAt ?? new Date().toISOString(),
        reserve: safeReserve,
      });
    }
    if (!safeReserve()) {
      const replayed = this.replay(request);
      return replayed?.kind === "retain" ? replayed : undefined;
    }
    return this.retain(request, content, () => !this.#closing && this.captureEnabled);
  }

  /**
   * Read-only recall for Live startup dossiers and mid-call quiet lookups. It gives everything that
   * was found, best match first. A search for fewer takes as long and can miss a correction that
   * ranks below what it corrects.
   * Never mutates receipts, cursors, or capture state. An empty answer means that nothing was
   * found, because a lookup that failed rejects.
   */
  async recallBackground(
    query: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<readonly HindsightBackgroundItem[]> {
    const trimmed = query.trim();
    const assertOpen = () => {
      options.signal?.throwIfAborted();
      if (this.#closing) throw new Error("Memory is closing");
    };
    assertOpen();
    if (!trimmed) return [];
    const found = await this.memory.recall(
      { query: trimmed.slice(0, 2_000) },
      () => !this.#closing && !options.signal?.aborted,
      options.signal,
    );
    assertOpen();
    const items: HindsightBackgroundItem[] = [];
    for (const entry of ("distinct" in found ? found.distinct : found.results) as Claim[]) {
      const text = entry.text.trim();
      if (!text) continue;
      const { domain, sourceRole, sourceAuthor, eventTime, derived, heard } = entry;
      const { rulesRemoved, rulesChanged } = entry;
      const sources = claimSources(entry);
      items.push({
        text,
        ...(domain !== undefined && { domain }),
        ...(sourceRole && { sourceRole }),
        ...(entry.speaker &&
          entry.listener && { speaker: entry.speaker, listener: entry.listener }),
        ...(sourceAuthor && { sourceAuthor }),
        ...(entry.othersWrotePart && { othersWrotePart: true }),
        ...(eventTime !== undefined && { eventTime }),
        ...(derived && { derived }),
        ...(heard && { heard }),
        ...(rulesRemoved && { rulesRemoved }),
        ...(rulesChanged && { rulesChanged }),
        ...(entry.entry && {
          entry: entry.entry,
          later: entry.later,
          linkedOnly: entry.linkedOnly,
        }),
        ...(sources.length && { sources }),
      });
    }
    return items;
  }

  close() {
    this.olderCalls?.stop();
    return (this.#closing ??= Promise.all([
      this.olderCalls?.finished,
      this.memory.close(),
      Promise.allSettled(this.#pendingRetains),
    ]).then(() => undefined));
  }

  private replay(request: HindsightRetainRequest): HindsightToolResult | undefined {
    const receipt = this.receipts.find(request.id);
    if (!receipt) return;
    if (
      receipt.destination !== request.destination ||
      receipt.contentDigest !== request.contentDigest
    )
      return denied("Memory retain request does not match the stored request");
    const { documentId, status } = receipt;
    return {
      kind: "retain",
      documentId,
      status: status === "reserved" ? "retain-unconfirmed" : status,
    };
  }

  private retain(
    request: HindsightRetainRequest,
    content: string,
    canDispatch: () => boolean,
    capture?: Pick<MemorableTurn, "role" | "sources"> & {
      occurredAt?: string;
      operation?: ImportOperation;
      reserve: () => boolean;
    },
  ): Promise<RetainResult | undefined> {
    let reserved = capture === undefined;
    let wasReached = false;
    const pending = this.memory
      .retain(
        request.id,
        { content: asRemembered(content, request.scope.sessionId, capture?.sources ?? []) },
        {
          captureRole: capture?.role,
          persona:
            request.origin === "capture" ? this.personaName?.(request.scope.sessionId) : undefined,
          sources: capture?.sources,
          session: createHash("sha256").update(JSON.stringify(request.scope)).digest("hex"),
          occurredAt: capture?.occurredAt,
          operation: capture?.operation,
          canDispatch: () => {
            wasReached = true;
            if (!canDispatch()) return false;
            if (capture) reserved = capture.reserve();
            return reserved;
          },
        },
      )
      .then<RetainOutcome, RetainOutcome>(
        () => "completed",
        (error: unknown) => {
          if (error instanceof HindsightMemoryError) {
            if (error.code === "unavailable") return "unavailable";
            if (error.code === "configuration") {
              // A revoked grant or bank mismatch stops subsequent dispatches.
              // A write already dispatched must never be replayed.
              this.receipts.disableCapture(request.destination);
              if (!reserved) throw error;
            }
          }
          return "retain-unconfirmed";
        },
      )
      .then((status): RetainResult | undefined => {
        this.#isOutOfReach = !wasReached;
        if (!reserved) return;
        this.receipts.settle(request.id, status);
        this.savedMemories++;
        return { kind: "retain", documentId: request.documentId, status };
      });
    this.#pendingRetains.add(pending);
    return pending.finally(() => this.#pendingRetains.delete(pending));
  }
}
