import { arrival } from "@overseer/test-support";
import type { OperatorContract, OperatorEvent } from "@overseer/operator-contract";

export async function run(child: OperatorContract, text: string): Promise<OperatorEvent[]> {
  const controller = new AbortController();
  const events = (await child.events(controller.signal))[Symbol.asyncIterator]();
  const result = await child.dispatch({ kind: "prompt", text, commandId: "p1" });
  if (result.kind !== "accepted") return [];
  const seen = await untilTerminal(events);
  controller.abort();
  return seen;
}

export const TERMINAL = new Set(["completed", "failed", "cancelled"]);

/** Collects events until the next terminal event. */
export async function untilTerminal(iterator: AsyncIterator<OperatorEvent>) {
  const events: OperatorEvent[] = [];
  while (true) {
    const next = await arrival(iterator.next(), "a terminal event");
    if (next.done) return events;
    events.push(next.value);
    if (TERMINAL.has(next.value.kind)) return events;
  }
}
