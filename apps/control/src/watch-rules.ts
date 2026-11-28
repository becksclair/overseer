import { randomUUID } from "node:crypto";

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
  /** The watched thing the event is about, such as a T3 thread; a newer event replaces it. */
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
  /** Optional LLM triage (`gpt-6-luna` Decisions) invoked only when no deterministic rule matches. */
  triageAmbiguous?: AmbiguousEventTriager;
  /** True only when a verified read-only background lane is configured; connectors fail closed otherwise. */
  readOnlyConnectorLaneAvailable?: boolean;
  onDeliver?: (event: WatchEventRecord) => void;
  onError?: (error: unknown) => void;
  now?: () => number;
  maxUnread?: number;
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
  private readonly rules = new Map<string, WatchRule>();
  private readonly seenEventIds = new Set<string>();
  private readonly unread: WatchEventRecord[] = [];
  private readonly triageAmbiguous?: AmbiguousEventTriager;
  private readonly readOnlyConnectorLaneAvailable: boolean;
  private readonly onDeliver?: (event: WatchEventRecord) => void;
  private readonly onError?: (error: unknown) => void;
  private readonly now: () => number;
  private readonly maxUnread: number;

  constructor(options: WatchRulesBrokerOptions = {}) {
    this.triageAmbiguous = options.triageAmbiguous;
    this.readOnlyConnectorLaneAvailable = options.readOnlyConnectorLaneAvailable ?? false;
    this.onDeliver = options.onDeliver;
    this.onError = options.onError;
    this.now = options.now ?? Date.now;
    this.maxUnread = Math.max(10, options.maxUnread ?? 50);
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
    this.rules.set(rule.id, rule);
    return { ...rule };
  }

  removeRule(id: string): boolean {
    return this.rules.delete(id.trim());
  }

  listRules(): WatchRule[] {
    const out: WatchRule[] = [];
    for (const rule of this.rules.values()) out.push({ ...rule });
    return out;
  }

  unreadBadges(): WatchEventRecord[] {
    return this.unread.slice();
  }

  recordUnread(record: WatchEventRecord): void {
    if (this.unread.some((existing) => existing.eventId === record.eventId)) return;
    this.unread.push(record);
    while (this.unread.length > this.maxUnread) this.unread.shift();
  }

  clearUnread(): void {
    this.unread.length = 0;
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
    if (this.seenEventIds.has(eventId)) return undefined;
    this.seenEventIds.add(eventId);
    if (this.seenEventIds.size > 1_000) {
      const oldest = this.seenEventIds.values().next().value;
      if (oldest) this.seenEventIds.delete(oldest);
    }
    const observedAt = input.observedAt ?? new Date(this.now()).toISOString();
    const subjectId = input.subjectId ? cleanText(input.subjectId, 200) : "";

    const matched = this.matchDeterministic(input.source, kind, `${title} ${summary}`);
    let delivery: WatchDeliveryAction = matched?.action ?? "silent";
    if (!matched && this.triageAmbiguous) {
      try {
        const triaged = await this.triageAmbiguous({
          eventId,
          source: input.source,
          kind,
          title,
          summary,
          observedAt,
        });
        if (triaged) delivery = triaged;
      } catch (error) {
        this.onError?.(error);
        delivery = "badge";
      }
    }

    const record: WatchEventRecord = {
      eventId,
      source: input.source,
      ...(subjectId ? { subjectId } : {}),
      kind,
      title,
      summary,
      observedAt,
      ...(matched ? { matchedRuleId: matched.id } : {}),
      delivery,
    };
    if (delivery === "badge") {
      this.unread.push(record);
      while (this.unread.length > this.maxUnread) this.unread.shift();
    }
    this.onDeliver?.(record);
    return record;
  }

  private matchDeterministic(
    source: WatchEventSource,
    kind: string,
    haystack: string,
  ): WatchRule | undefined {
    const lowerHaystack = haystack.toLowerCase();
    for (const rule of this.rules.values()) {
      if (!rule.active) continue;
      if (rule.source !== "any" && rule.source !== source) continue;
      if (rule.kinds && !rule.kinds.includes(kind)) continue;
      if (rule.containsText && !lowerHaystack.includes(rule.containsText.toLowerCase())) continue;
      return rule;
    }
    return undefined;
  }
}
