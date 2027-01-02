import { note } from "./diagnostic-note.ts";

type Status = "found" | "empty" | "timeout" | "failed" | "cancelled";

export type MemoryDelivery = (via?: "initial" | "update" | "reuse") => void;

/** Match completion and first transport acknowledgement without logging any
 * search terms, results or provider conversation ids. */
export function memoryRead(
  session: string,
  kind: "startup" | "mid-call" | "card" | "explorer",
  explorer?: { channel: "chat" | "work" | "event" | "call"; plan: string },
) {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const fields = { session, kind, ...explorer, request: crypto.randomUUID() };
  return (status: Status, count = 0, cache = false): MemoryDelivery => {
    note("memory.read", { ...fields, status, count, cache, durationMs: elapsed() });
    let sent = false;
    return (via) => {
      if (sent) return;
      sent = true;
      note("memory.delivered", { ...fields, ...(via && { via }), delayMs: elapsed() });
    };
  };
}

const arrivals = new WeakMap<object, () => void>();
export function trackMemory(items: readonly object[], onSent: () => void) {
  for (const item of items) arrivals.set(item, onSent);
}
export function deliveredMemories(items: readonly object[]) {
  for (const item of items) arrivals.get(item)?.();
}
