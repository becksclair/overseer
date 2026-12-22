import type { OperatorContract, OperatorEvent } from "@overseer/operator-contract";

export async function run(child: OperatorContract, text: string): Promise<OperatorEvent[]> {
  const controller = new AbortController();
  const events = (await child.events(controller.signal))[Symbol.asyncIterator]();
  const result = await child.dispatch({ kind: "prompt", text, commandId: "p1" });
  if (result.kind !== "accepted") return [];
  const seen: OperatorEvent[] = [];
  const deadline = AbortSignal.timeout(5_000);
  while (!deadline.aborted) {
    const next = await events.next();
    if (next.done) break;
    seen.push(next.value);
    if (["completed", "failed", "cancelled"].includes(next.value.kind)) break;
  }
  controller.abort();
  return seen;
}

export const TERMINAL = new Set(["completed", "failed", "cancelled"]);

/** Collects events until the next terminal event. */
export async function untilTerminal(iterator: AsyncIterator<OperatorEvent>, timeoutMs = 5_000) {
  const events: OperatorEvent[] = [];
  const deadline = AbortSignal.timeout(timeoutMs);
  while (true) {
    const next = await Promise.race([
      iterator.next(),
      new Promise<never>((_, reject) =>
        deadline.addEventListener("abort", () => reject(new Error("no terminal event"))),
      ),
    ]);
    if (next.done) return events;
    events.push(next.value);
    if (TERMINAL.has(next.value.kind)) return events;
  }
}
