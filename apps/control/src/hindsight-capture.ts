import { createHash } from "node:crypto";
import { CollectiveMemory } from "./hindsight-collective.ts";
import { HindsightMemoryError } from "./hindsight-memory-mcp.ts";
import {
  type HindsightMemory,
  MAX_MEMORY_CONTENT,
  memoryRecallInput,
  memoryRetainInput,
} from "./hindsight-memory.ts";
import {
  hindsightRetainRequest,
  type HindsightReceipts,
  type HindsightRetainRequest,
  type HindsightScope,
  type RetainOutcome,
} from "./hindsight-receipts.ts";

type CaptureText = { role: "user" | "assistant"; text: string };
export type HindsightCaptureRow = { sequence: number; capture: CaptureText | null };
export type ReadHindsightCapture = (
  scope: HindsightScope,
  after: number,
  limit: number,
) => readonly HindsightCaptureRow[];

const recallTool = {
  name: "memory_recall",
  description: "Recall relevant memories from the configured Hindsight bank.",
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
export type HindsightToolResult =
  | { kind: "recall"; value: Awaited<ReturnType<HindsightMemory["recall"]>> }
  | RetainResult
  | { kind: "denied" | "unavailable"; reason: string };

function denied(reason: string): HindsightToolResult {
  return { kind: "denied", reason };
}
const stale = () => denied("Memory tool binding is no longer active");

export class HindsightIntegration {
  readonly #pendingRetains = new Set<Promise<RetainResult | undefined>>();
  #closing: Promise<void> | undefined;

  constructor(
    private readonly memory: HindsightMemory | CollectiveMemory,
    private readonly receipts: HindsightReceipts,
  ) {}

  get captureEnabled() {
    return !this.#closing && this.receipts.captureDestination() === this.memory.destination;
  }

  async capture(scope: HindsightScope, read: ReadHindsightCapture, isCurrent: () => boolean) {
    const source = { ...scope };
    const current = () => !this.#closing && isCurrent() === true;
    while (current()) {
      let after = this.receipts.cursor(source);
      const page = read(source, after, 32);
      if (page.length === 0) return;

      for (const { sequence, capture } of page) {
        if (!current()) return;
        if (!Number.isSafeInteger(sequence) || sequence <= after)
          throw new Error("Hindsight capture feed is out of sequence");

        const trimmed = capture?.text
          .trim()
          .slice(0, MAX_MEMORY_CONTENT)
          .replace(/[\uD800-\uDBFF]$/u, "");
        const content =
          trimmed && this.memory instanceof CollectiveMemory
            ? this.memory.captureText(trimmed)
            : trimmed;
        const request = content
          ? hindsightRetainRequest(
              source,
              "capture",
              String(sequence),
              this.memory.destination,
              content,
              this.memory.documentId,
            )
          : undefined;

        if (request && content && capture) {
          const retained = await this.retain(request, content, current, {
            role: capture.role,
            sequence,
            reserve: () => this.receipts.accountCapture(source, after, sequence, request),
          });
          if (!retained) {
            if (!current()) return;
            if (this.receipts.cursor(source) === after) return "retry";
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
    const recall = collective
      ? { ...recallTool, inputSchema: this.memory.recallInput }
      : recallTool;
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
            const value = await this.memory.recall(input, current, signal);
            return current() ? { kind: "recall", value } : stale();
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
    capture?: { role: CaptureText["role"]; sequence: number; reserve: () => boolean },
  ): Promise<RetainResult | undefined> {
    let reserved = capture === undefined;
    const pending = this.memory
      .retain(
        request.id,
        { content },
        {
          captureRole: capture?.role,
          session: createHash("sha256").update(JSON.stringify(request.scope)).digest("hex"),
          occurredAt:
            capture && this.memory instanceof CollectiveMemory
              ? this.receipts.captureTime(request.scope, capture.sequence)
              : undefined,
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
            if (!reserved && error.code === "configuration") {
              // An invalid identity is not a transient outage. Re-enable at a new boundary.
              this.receipts.disableCapture(request.destination);
              throw error;
            }
          }
          return "retain-unconfirmed";
        },
      )
      .then((status): RetainResult | undefined => {
        if (!reserved) return;
        this.receipts.settle(request.id, status);
        return { kind: "retain", documentId: request.documentId, status };
      });
    this.#pendingRetains.add(pending);
    return pending.finally(() => this.#pendingRetains.delete(pending));
  }
}
