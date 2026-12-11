import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { WatchRuleStore } from "./watch-rule-store.ts";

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
  observedAt?: string;
}

export interface WatchEventRecord {
  eventId: string;
  source: WatchEventSource;
  subjectId?: string;
  kind: string;
  title: string;
  summary: string;
  observedAt: string;
  matchedRuleId?: string;
  delivery: WatchDeliveryAction;
}

export type AmbiguousEventTriager = (
  event: Omit<WatchEventRecord, "delivery">,
) => Promise<WatchDeliveryAction | undefined>;

export interface WatchRulesBrokerOptions {
  store?: WatchRuleStore;
  /** Optional LLM triage (`gpt-6-luna` Decisions) invoked only when no deterministic rule matches. */
  triageAmbiguous?: AmbiguousEventTriager;
  /** True only when a verified read-only background lane is configured; connectors fail closed otherwise. */
  readOnlyConnectorLaneAvailable?: boolean;
  /** True when a live call accepted the nudge. Otherwise it remains unread. */
  deliverNudge?: (event: WatchEventRecord) => boolean;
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
    .slice(0, max);
}

/**
 * Deterministic watch-rule broker for scoped T3, build, and read-only connector events.
 * Evaluates explicit user rules first, falls back to optional triage only for ambiguous events,
 * and fails closed for connector events when no read-only lane is verified.
 */
export class WatchRulesBroker {
  private readonly store: WatchRuleStore;
  private readonly pendingCommits = new Map<string, Promise<WatchEventRecord | undefined>>();
  private readonly triageAmbiguous?: AmbiguousEventTriager;
  private readonly readOnlyConnectorLaneAvailable: boolean;
  private readonly deliverNudge?: (event: WatchEventRecord) => boolean;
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

  usesDatabase(database: Database): boolean {
    return this.store.usesDatabase(database);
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

  clearUnread(): void {
    this.store.clearUnread();
  }

  async ingest(input: WatchEventInput): Promise<WatchEventRecord | undefined> {
    if (input.source === "connector" && !this.readOnlyConnectorLaneAvailable) {
      throw new Error(
        "Connector watch events require a verified read-only background instance (fail closed)",
      );
    }
    const kind = cleanText(input.kind, 80).toLowerCase();
    const title = cleanText(input.title, 160);
    const summary = cleanText(input.summary, 400);
    if (!kind || !summary) throw new Error("Watch event kind and summary are required");

    const eventId = input.eventId?.trim() || randomUUID();
    const pending = this.pendingCommits.get(eventId);
    if (pending) {
      await pending;
      return undefined;
    }
    if (this.store.hasSeen(eventId)) return undefined;
    const observedAt = input.observedAt ?? new Date(this.now()).toISOString();
    const subjectId = input.subjectId ? cleanText(input.subjectId, 200) : "";
    const event = {
      eventId,
      source: input.source,
      ...(subjectId ? { subjectId } : {}),
      kind,
      title,
      summary,
      observedAt,
    };
    const commit = Promise.resolve().then(() => this.classifyAndRecord(event));
    this.pendingCommits.set(eventId, commit);
    let record: WatchEventRecord | undefined;
    try {
      record = await commit;
    } finally {
      this.pendingCommits.delete(eventId);
    }
    if (!record) return;
    if (record.delivery === "nudge" && this.deliverNudge?.(record))
      this.store.acknowledgeUnread(eventId);
    this.onDeliver?.(record);
    return record;
  }

  private async classifyAndRecord(
    event: Omit<WatchEventRecord, "delivery">,
  ): Promise<WatchEventRecord | undefined> {
    const matched = this.matchDeterministic(
      event.source,
      event.kind,
      `${event.title} ${event.summary}`,
    );
    let delivery: WatchDeliveryAction = matched?.action ?? "silent";
    if (!matched && this.triageAmbiguous) {
      try {
        delivery = (await this.triageAmbiguous(event)) ?? delivery;
      } catch (error) {
        this.onError?.(error);
        delivery = "badge";
      }
    }

    const record = { ...event, ...(matched ? { matchedRuleId: matched.id } : {}), delivery };
    const unread = delivery === "badge" || (delivery === "nudge" && !!this.deliverNudge);
    if (this.store.recordEvent(record, this.now(), this.coalesceWindowMs, unread, this.maxUnread))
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
