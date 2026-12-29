import { randomUUID } from "node:crypto";
import { isFreeT3WatchEvent } from "@overseer/provider-openai";
import { currentOwner, ownerLost, type RoutineOwner } from "./routine-transcripts.ts";
import { WatchRuleStore, WatchTriageBusyError } from "./watch-rule-store.ts";

const RECOVER_AFTER_MS = 30_000;

function requireSameInput(expected: string | undefined, actual: string | undefined) {
  if (expected !== actual) throw new Error("Pending watch event has different input");
}

export type WatchEventSource = "t3" | "build" | "connector";
export type WatchDeliveryAction = "nudge" | "silent" | "badge";

export interface WatchRule {
  id: string;
  name: string;
  source: WatchEventSource | "any";
  kinds?: readonly string[];
  containsText?: string;
  action: WatchDeliveryAction;
  active: boolean;
  createdAt: string;
}

export interface WatchEventInput {
  eventId?: string;
  source: WatchEventSource;
  /** Events about the same subject can coalesce within their source. */
  subjectId?: string;
  kind: string;
  title: string;
  summary: string;
  /** What came of it, whole. The summary is one line. */
  outcome?: string;
  observedAt?: string;
  /** Where in T3 Code it happened, whole, to compare it with other work on record there. */
  thread?: { threadId: string; runId: string };
  /** Explicit delivery override that bypasses deterministic rules and LLM triage while preserving broker guarantees. */
  preferredDelivery?: WatchDeliveryAction;
}

export interface WatchEventRecord {
  eventId: string;
  source: WatchEventSource;
  subjectId?: string;
  kind: string;
  title: string;
  summary: string;
  outcome?: string;
  observedAt: string;
  thread?: { threadId: string; runId: string };
  matchedRuleId?: string;
  delivery: WatchDeliveryAction;
}

export type AmbiguousEventTriager = (
  event: Omit<WatchEventRecord, "delivery">,
) => Promise<WatchDeliveryAction | undefined>;

type PendingCommit = {
  digest?: string;
  commit: Promise<WatchEventRecord | undefined>;
  recoverIfExpired?: () => void;
};

export interface WatchRulesBrokerOptions {
  store?: WatchRuleStore;
  /** Optional LLM triage (`gpt-6-luna` Decisions) invoked only when no deterministic rule matches. */
  triageAmbiguous?: AmbiguousEventTriager;
  /** True only when a verified read-only background lane is configured; connectors fail closed otherwise. */
  readOnlyConnectorLaneAvailable?: boolean;
  /**
   * True if the owner has the nudge. Otherwise it remains unread until `heard` is called, as when it
   * waits for a pause on a call.
   */
  deliverNudge?: (event: WatchEventRecord, heard: () => void) => boolean;
  onDeliver?: (event: WatchEventRecord) => void;
  onError?: (error: unknown) => void;
  now?: () => number;
  maxUnread?: number;
  coalesceWindowSeconds?: number;
}

function cleanText(value: string, max: number): string {
  return value
    .replace(/[\r\n\0]+/gu, " ")
    .trim()
    .slice(0, max)
    .replace(/\p{Surrogate}$/u, "");
}

/**
 * Deterministic watch-rule broker for scoped T3, build, and read-only connector events.
 * Evaluates explicit user rules first, falls back to optional triage only for ambiguous events,
 * and fails closed for connector events when no read-only lane is verified.
 */
export class WatchRulesBroker {
  private readonly store: WatchRuleStore;
  private readonly pendingCommits = new Map<string, PendingCommit>();
  private owner?: RoutineOwner;
  private readonly triageAmbiguous?: AmbiguousEventTriager;
  private readonly readOnlyConnectorLaneAvailable: boolean;
  private readonly deliverNudge?: WatchRulesBrokerOptions["deliverNudge"];
  private readonly onDeliver?: (event: WatchEventRecord) => void;
  private readonly onError?: (error: unknown) => void;
  private readonly now: () => number;
  private readonly maxUnread: number;
  private readonly coalesceWindowMs: number;

  constructor(options: WatchRulesBrokerOptions = {}) {
    this.store = options.store ?? WatchRuleStore.ephemeral();
    this.triageAmbiguous = options.triageAmbiguous;
    this.readOnlyConnectorLaneAvailable = options.readOnlyConnectorLaneAvailable ?? false;
    this.deliverNudge = options.deliverNudge;
    this.onDeliver = options.onDeliver;
    this.onError = options.onError;
    this.now = options.now ?? Date.now;
    this.maxUnread = Math.max(10, Math.floor(options.maxUnread ?? 50));
    this.coalesceWindowMs = Math.max(0, (options.coalesceWindowSeconds ?? 60) * 1_000);
  }

  addRule(input: {
    name: string;
    source?: WatchEventSource | "any";
    kinds?: readonly string[];
    containsText?: string;
    action: WatchDeliveryAction;
  }): WatchRule {
    const name = cleanText(input.name, 160);
    if (!name) throw new Error("Watch rule name is required");
    const source = input.source ?? "any";
    if (!["t3", "build", "connector", "any"].includes(source))
      throw new Error(`Invalid watch rule source: ${source}`);
    if (!["nudge", "silent", "badge"].includes(input.action))
      throw new Error(`Invalid watch rule action: ${input.action}`);
    const kinds = input.kinds?.map((k) => cleanText(k, 80).toLowerCase()).filter(Boolean);
    const containsText = input.containsText ? cleanText(input.containsText, 160) : undefined;
    const rule: WatchRule = {
      id: randomUUID(),
      name,
      source,
      ...(kinds && kinds.length > 0 ? { kinds } : {}),
      ...(containsText ? { containsText } : {}),
      action: input.action,
      active: true,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.store.addRule(rule);
    return rule;
  }

  removeRule(id: string): boolean {
    return this.store.removeRule(id.trim());
  }

  findRule(id: string): WatchRule | undefined {
    return this.store.findRule(id);
  }

  listRules(): WatchRule[] {
    return this.store.listRules();
  }

  unreadBadges(): WatchEventRecord[] {
    return this.store.unreadBadges(this.maxUnread);
  }

  recordUnread(record: WatchEventRecord): void {
    this.store.recordUnread(record, this.maxUnread);
  }

  unheardOfThreads(since: number): WatchEventRecord[] {
    return this.store.unheardOfThreads(since);
  }

  isUnread(eventId: string): boolean {
    return this.store.isUnread(eventId);
  }

  acknowledgeUnread(eventId: string): void {
    this.store.acknowledgeUnread(eventId);
  }

  clearUnread(): void {
    this.store.clearUnread();
  }

  hasSeen(eventId: string): boolean {
    return this.store.hasSeen(eventId);
  }

  async ingest(
    input: WatchEventInput,
    options?: { onCommit?: () => void },
  ): Promise<WatchEventRecord | undefined> {
    if (input.source === "connector" && !this.readOnlyConnectorLaneAvailable) {
      throw new Error(
        "Connector watch events require a verified read-only background instance (fail closed)",
      );
    }
    if (
      input.preferredDelivery !== undefined &&
      !["nudge", "silent", "badge"].includes(input.preferredDelivery)
    ) {
      throw new Error(`Invalid watch delivery action: ${input.preferredDelivery}`);
    }
    const kind = cleanText(input.kind, 80).toLowerCase();
    const title = cleanText(input.title, 160);
    const summary = cleanText(input.summary, 400);
    const outcome = input.outcome?.trim();
    if (!kind || !summary) throw new Error("Watch event kind and summary are required");

    const stableId = input.eventId?.trim();
    const eventId = stableId || randomUUID();
    const observedAt = input.observedAt ?? new Date(this.now()).toISOString();
    const subjectId = input.subjectId ? cleanText(input.subjectId, 200) : "";
    const event = {
      eventId,
      source: input.source,
      ...(subjectId ? { subjectId } : {}),
      kind,
      title,
      summary,
      ...(outcome && { outcome }),
      observedAt,
      ...(input.thread && { thread: input.thread }),
    };
    // Hash only normalized caller fields. The server may supply a new timestamp on retry.
    const fields = [
      event.source,
      subjectId,
      kind,
      title,
      summary,
      input.observedAt ?? null,
      ...(input.preferredDelivery !== undefined ? [input.preferredDelivery] : []),
      ...(outcome ? [{ outcome }] : []),
    ];
    const digest = stableId
      ? new Bun.CryptoHasher("sha256").update(JSON.stringify(fields)).digest("hex")
      : undefined;
    const pending = this.pendingCommits.get(eventId);
    if (pending) {
      requireSameInput(pending.digest, digest);
      pending.recoverIfExpired?.();
      await pending.commit;
      return undefined;
    }
    if (this.store.hasSeen(eventId)) return undefined;
    const attempt: PendingCommit = {
      digest,
      commit: Promise.resolve().then(() =>
        this.classifyAndRecord(event, attempt, input.preferredDelivery, options?.onCommit),
      ),
    };
    this.pendingCommits.set(eventId, attempt);
    let record: WatchEventRecord | undefined;
    try {
      record = await attempt.commit;
    } finally {
      this.pendingCommits.delete(eventId);
    }
    if (!record) return;
    const heard = () => this.acknowledgeUnread(eventId);
    if (record.delivery === "nudge" && this.deliverNudge?.(record, heard)) heard();
    this.onDeliver?.(record);
    return record;
  }

  // currentOwner can consult the process table. Only initialize it for durable triage.
  private get triageOwner(): RoutineOwner {
    return (this.owner ??= currentOwner());
  }

  private async classifyAndRecord(
    event: Omit<WatchEventRecord, "delivery">,
    pending: PendingCommit,
    preferredDelivery?: WatchDeliveryAction,
    onCommit?: () => void,
  ): Promise<WatchEventRecord | undefined> {
    const { digest } = pending;
    const claim = digest ? this.store.triageClaim(event.eventId) : null;
    if (claim) {
      requireSameInput(claim.digest, digest);
      // Check the process outside SQLite. This broker's own in-flight retries joined above.
      if (
        this.now() - claim.claimed_at < RECOVER_AFTER_MS &&
        !ownerLost(JSON.parse(claim.owner), this.triageOwner)
      )
        throw new WatchTriageBusyError();
      // The provider may already have charged. Never re-send or speak an uncertain result.
      return this.commitEvent({ ...event, delivery: "badge" }, claim.token, onCommit);
    }

    if (preferredDelivery !== undefined) {
      return this.commitEvent({ ...event, delivery: preferredDelivery }, undefined, onCommit);
    }

    const matched = this.matchDeterministic(
      event.source,
      event.kind,
      [event.title, event.summary, event.outcome].join(" "),
    );
    let delivery: WatchDeliveryAction = matched?.action ?? "silent";
    let token: string | undefined;
    if (!matched && this.triageAmbiguous) {
      let recovery: Promise<"badge"> | undefined;
      if (digest && !isFreeT3WatchEvent(event)) {
        const claimedAt = this.now();
        token = this.store.claimTriage(event.eventId, digest, this.triageOwner, claimedAt);
        if (!token) return;
        // A retry can end the wait, but every local caller still shares one SQLite commit.
        const fallback = Promise.withResolvers<"badge">();
        recovery = fallback.promise;
        pending.recoverIfExpired = () => {
          if (this.now() - claimedAt >= RECOVER_AFTER_MS) fallback.resolve("badge");
        };
      }
      try {
        const answer = this.triageAmbiguous(event);
        delivery = (await (recovery ? Promise.race([answer, recovery]) : answer)) ?? delivery;
      } catch (error) {
        this.onError?.(error);
        delivery = "badge";
      }
    }

    return this.commitEvent(
      { ...event, ...(matched ? { matchedRuleId: matched.id } : {}), delivery },
      token,
      onCommit,
    );
  }

  private commitEvent(
    record: WatchEventRecord,
    token?: string,
    onCommit?: () => void,
  ): WatchEventRecord | undefined {
    const unread =
      record.delivery === "badge" || (record.delivery === "nudge" && !!this.deliverNudge);
    if (
      this.store.recordEvent(
        record,
        this.now(),
        // Each of these is a request or an end of its own, and T3 is asked for it only once.
        isFreeT3WatchEvent(record) ? 0 : this.coalesceWindowMs,
        unread,
        this.maxUnread,
        token,
        onCommit,
      )
    )
      return record;
  }

  private matchDeterministic(
    source: WatchEventSource,
    kind: string,
    haystack: string,
  ): WatchRule | undefined {
    const lowerHaystack = haystack.toLowerCase();
    for (const rule of this.store.listRules()) {
      if (!rule.active) continue;
      if (rule.source !== "any" && rule.source !== source) continue;
      if (rule.kinds && !rule.kinds.includes(kind)) continue;
      if (rule.containsText && !lowerHaystack.includes(rule.containsText.toLowerCase())) continue;
      return rule;
    }
    return undefined;
  }
}
