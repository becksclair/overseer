import { outsideSources } from "@overseer/brain-operator";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { joinSources } from "@overseer/protocol";
import { untilAborted } from "./live-context-briefing.ts";
import { lookupResult } from "./objective-runner.ts";

const FACTS = ["read_errand_lists", "calendar_list_upcoming", "read_phone_calendar"];
/** The owner's lists and calendars as they are now, which what people write can bear on. */
export async function readFacts(reads: OperatorToolBinding, signal: AbortSignal) {
  const facts = await Promise.all(
    FACTS.filter((name) => reads.tools.some((tool) => tool.name === name)).map(async (name) => ({
      name,
      result: await untilAborted(
        reads.invoke(name, {}, { toolCallId: crypto.randomUUID(), signal }),
        signal,
      ).catch(() => ({ kind: "unavailable" })),
    })),
  );
  const read = facts.flatMap(({ result }) => lookupResult.safeParse(result).data ?? []);
  return { facts, sources: joinSources(read.map((one) => outsideSources(one))) };
}
