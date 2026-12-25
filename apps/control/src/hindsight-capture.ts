import { createHash } from "node:crypto";
import { areNamed, type SourceLabel, type Sources } from "@overseer/protocol";
import { z } from "zod";
import { CollectiveMemory } from "./hindsight-collective.ts";
import { HindsightLiveQueue } from "./hindsight-live.ts";
import { HindsightMemoryError } from "./hindsight-memory-mcp.ts";
import { type HindsightMemory, memoryRecallInput, memoryRetainInput } from "./hindsight-memory.ts";
import { RecallPages, type RecallPage } from "./hindsight-recall.ts";
import {
  hindsightRetainRequest,
  type HindsightReceipts,
  type HindsightRetainRequest,
  type HindsightScope,
  type RetainOutcome,
} from "./hindsight-receipts.ts";

type CaptureText = { role: "user" | "assistant"; text: string; sources: Sources };
export type HindsightCaptureRow = { sequence: number; capture: CaptureText | null };
export type ReadHindsightCapture = (
  scope: HindsightScope,
  after: number,
  limit: number,
) => readonly HindsightCaptureRow[];

const recallTool = {
  name: "memory_recall",
  description:
    "Recall relevant memories from the configured Hindsight bank. When more is true, call again with the same query and the returned continuation. Each continuation works once. A partial result can remain incomplete even when more is false.",
  risk: "read-only",
  inputSchema: memoryRecallInput,
} as const;
const retainTool = {
  name: "memory_retain",
  description: "Retain a memory in the configured Hindsight bank.",
  risk: "external-side-effect",
  inputSchema: memoryRetainInput,
} as const;

export const hindsightToolNames: readonly string[] = [recallTool.name, retainTool.name];

type Binding = {
  scope: HindsightScope;
  trigger: "user" | "read-only";
  isCurrent: () => boolean;
  claimRetain: (
    claim: Readonly<{ requestId: string; destination: string; content: string }>,
  ) => boolean;
};
type RetainResult = { kind: "retain"; documentId: string; status: RetainOutcome };
export type HindsightBackgroundItem = {
  text: string;
  domain?: string;
  sourceRole?: "user" | "assistant";
  eventTime?: string;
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
  readonly #live: HindsightLiveQueue;
  readonly ownerCard;
  /** Memories saved since the daemon started, so that no earlier lookup hides a new one. */
  savedMemories = 0;

  /** Changes when the service refuses this daemon, so nothing recalled before is used again. */
  get recallGrant() {
    return this.memory instanceof CollectiveMemory ? this.memory.rejections : 0;
  }

  #wakeLive?: (scope: HindsightScope) => void;
  #closing: Promise<void> | undefined;

  constructor(
    private readonly memory: HindsightMemory | CollectiveMemory,
    private readonly receipts: HindsightReceipts,
    private readonly onCaptureError?: (message: string) => void,
  ) {
    this.#live = new HindsightLiveQueue(receipts, memory.destination);
    if (memory instanceof CollectiveMemory)
      this.ownerCard = memory.ownerCardCache(receipts.database);
  }

  get captureEnabled() {
    return !this.#closing && this.receipts.captureDestination() === this.memory.destination;
  }

  /** Open once at call attach. Only trusted, settled event IDs cross this boundary.
   * Never wait on the memory service or let a storage error break speech delivery. */
  beginLiveCapture(sessionId: string): ((eventIds: readonly string[]) => void) | undefined {
    if (this.#closing) return;
    try {
      const open = this.#live.boundary(sessionId);
      if (!open) return;
      const scope = { sessionId, threadGeneration: open.threadGeneration };
      return (eventIds) => {
        if (this.#closing) return;
        try {
          if (this.#live.enqueue(open, eventIds)) this.#wakeLive?.(scope);
        } catch {
          this.onCaptureError?.("Unable to queue Live capture.");
        }
      };
    } catch {
      this.onCaptureError?.("Unable to begin Live capture.");
    }
  }

  onLiveCommitted(wake: (scope: HindsightScope) => void) {
    this.#wakeLive = wake;
    for (const scope of this.#live.pending()) wake(scope);
    return () => {
      this.#wakeLive = undefined;
    };
  }

  /** Drops what waits for a conversation that is kept out of memory. It is never sent later. */
  discardCapture(scope: HindsightScope) {
    this.receipts.skipCapture(scope);
    this.#live.discardAll(scope);
  }

  async captureLive(scope: HindsightScope, isCurrent: () => boolean) {
    const current = () => !this.#closing && isCurrent() === true;
    while (current()) {
      const row = this.#live.next(scope);
      if (!row) return;
      const content = row.text;
      const request = hindsightRetainRequest(
        scope,
        "capture",
        row.eventId,
        this.memory.destination,
        content,
        this.memory.documentId,
      );
      const retained = await this.retain(request, content, current, {
        role: row.role,
        sources: row.sources,
        occurredAt: row.occurredAt,
        reserve: () => this.#live.reserve(request),
      });
      if (!retained && current() && this.#live.next(scope)?.requestId === row.requestId)
        return "retry";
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

        const sources = capture?.sources ?? "unknown";
        const kept = capture?.text.trim() && areNamed(sources) ? { ...capture, sources } : null;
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

  bind({ scope, trigger, isCurrent, claimRetain }: Binding) {
    const source = { ...scope };
    const collective = this.memory instanceof CollectiveMemory;
    const explicitRetain = trigger === "user" && !collective;
    const pages = new RecallPages(this.memory);
    const recall = {
      ...recallTool,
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
   * Bounded read-only recall for Live startup dossiers and mid-call quiet lookups.
   * Never mutates receipts, cursors, or capture state. An empty answer means that nothing was
   * found, because a lookup that failed rejects.
   */
  async recallBackground(
    query: string,
    options: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<readonly HindsightBackgroundItem[]> {
    const trimmed = query.trim();
    const assertOpen = () => {
      options.signal?.throwIfAborted();
      if (this.#closing) throw new Error("Memory is closing");
    };
    assertOpen();
    if (!trimmed) return [];
    const limit = Math.max(1, Math.min(20, Math.trunc(options.limit ?? 10)));
    const { results } = await this.memory.recall(
      { query: trimmed.slice(0, 2_000) },
      () => !this.#closing && !options.signal?.aborted,
      options.signal,
      limit,
    );
    assertOpen();
    const items: HindsightBackgroundItem[] = [];
    for (const entry of results) {
      const text = entry.text.trim();
      if (!text) continue;
      items.push({
        text,
        ...("domain" in entry && typeof entry.domain === "string" ? { domain: entry.domain } : {}),
        ...("sourceRole" in entry &&
        (entry.sourceRole === "user" || entry.sourceRole === "assistant")
          ? { sourceRole: entry.sourceRole }
          : {}),
        ...("eventTime" in entry && typeof entry.eventTime === "string"
          ? { eventTime: entry.eventTime }
          : {}),
        ...("sources" in entry && entry.sources?.length && { sources: entry.sources }),
      });
      if (items.length >= limit) break;
    }
    return items;
  }

  close() {
    return (this.#closing ??= Promise.all([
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
    capture?: Pick<CaptureText, "role"> & {
      sources: readonly SourceLabel[];
      occurredAt?: string;
      reserve: () => boolean;
    },
  ): Promise<RetainResult | undefined> {
    let reserved = capture === undefined;
    const pending = this.memory
      .retain(
        request.id,
        { content },
        {
          captureRole: capture?.role,
          sources: capture?.sources,
          session: createHash("sha256").update(JSON.stringify(request.scope)).digest("hex"),
          occurredAt: capture?.occurredAt,
          canDispatch() {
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
        if (!reserved) return;
        this.receipts.settle(request.id, status);
        this.savedMemories++;
        return { kind: "retain", documentId: request.documentId, status };
      });
    this.#pendingRetains.add(pending);
    return pending.finally(() => this.#pendingRetains.delete(pending));
  }
}
