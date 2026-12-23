/**
 * What a private call knows about the owner's day, one independent slot per source.
 *
 * Live context is append-only: nothing already sent can be deleted. A slot therefore remembers what
 * reached the model and sends only the difference, stating what a change replaces.
 */
export type AmbientSource =
  | "card"
  | "reference"
  | "now"
  | "groceries"
  | "shopping"
  | "recall"
  | "calendar"
  | "deviceCalendar"
  | "threads"
  | "whatsapp";

/** How the latest read of a source ended. A failure is never reported as `empty`. */
export type AmbientOutcome =
  /** Read completed with content that differs from the previous read, or the first read. */
  | "fresh"
  /** Read completed and matched the copy already held. */
  | "unchanged"
  /** Served from a copy inside its freshness window. No read completed yet. */
  | "cached"
  /** Read completed and found nothing. */
  | "empty"
  /** Content was held and is now withdrawn: revoked, opted out or deleted at the source. */
  | "cleared"
  /** Not configured, switched off or not allowed for this call. No read was attempted. */
  | "disabled"
  /** Read failed and no usable copy exists. */
  | "unavailable"
  /** Read missed its deadline and no usable copy exists. */
  | "timeout"
  /** Read failed or timed out. An earlier valid copy is in use. */
  | "offline"
  /** The held copy outlived its freshness window, so it is not presented as current. */
  | "stale"
  /** Content was too large to send whole. */
  | "overflow"
  /** The call, owner, source or permission changed before the read settled. */
  | "cancelled";

export type AmbientItem = {
  /**
   * Identity that survives an edit, so a moved event reads as a change instead of a removal plus an
   * addition. Unique within its source.
   */
  key: string;
  /** One line for the model. Already cleaned, scrubbed and localized. */
  text: string;
};

export type AmbientState = {
  source: AmbientSource;
  outcome: AmbientOutcome;
  /** The complete current contents. Empty for every outcome without usable content. */
  items: readonly AmbientItem[];
  trust: "owner_memory" | "untrusted";
  /** When the source was read, not when it was delivered. */
  observedAtMs: number;
  /** How long the read took. Absent when no read was attempted. */
  latencyMs?: number;
  /** False once a newer read, a revocation or a permission change supersedes this state. */
  isCurrent?: () => boolean;
};

/** One per logical private call. It outlives media recovery and Analysis swaps. */
export interface AmbientContext {
  /**
   * Replace what is known about one source. Delivers only what differs from the contents that
   * reached the model, and nothing when they match. An update still waiting to be sent is replaced.
   */
  update(state: AmbientState): void;
  /** Live compacted the conversation. Resend each source on its own, as soon as it is ready. */
  compacted(): void;
  /** Withdraw a source whose permission, scope or opt-in ended. */
  clear(source: AmbientSource): void;
  close(): void;
}

/** Counts, sizes and timings only. No content, titles, names or IDs. */
export type AmbientSourceMetrics = {
  outcome: AmbientOutcome;
  /** From call start. */
  readyMs?: number;
  /** First and latest time the contents reached the provider socket, from call start. */
  sentMs?: number;
  lastSentMs?: number;
  path?: "startup" | "late" | "update" | "compaction";
  latencyMs?: number;
  /** Absent until the first speech. */
  sentBeforeFirstSpeech?: boolean;
  itemsAvailable: number;
  /** Items in what the model currently holds. */
  itemsDelivered: number;
  deliveries: number;
  bytesSent: number;
  /** Items and bytes sent again although the model already held them. Zero outside compaction. */
  itemsRepeated: number;
  bytesRepeated: number;
  /** Updates replaced or dropped before they reached the socket. */
  superseded: number;
};
