import { expect, test } from "bun:test";
import { JOB_TEXT_MAX, saveJobItem } from "./job-items.ts";
import { Ledger } from "./ledger.ts";
import { startSession } from "./main-conversation-fixture.ts";

test.each([
  [
    "sky",
    ["A job needs your decision.", "A job could not be finished.", "A job is finished."],
    "Open Overseer to review this update.",
    "This is only the beginning. The rest is in the conversation.",
  ],
  [
    "marta",
    [
      "Un trabajo necesita tu decisión.",
      "Un trabajo no se ha podido terminar.",
      "Un trabajo ha terminado.",
    ],
    "Abre Overseer para ver esta novedad.",
    "Esto es solo el principio. El resto está en la conversación.",
  ],
])(
  "what stands around a job is in the language of its owner (%s)",
  (persona, ended, update, rest) => {
    const ledger = new Ledger(":memory:");
    try {
      startSession(ledger, "owner", { persona });
      const save = (dedupeKey: string, about: Partial<Parameters<typeof saveJobItem>[1]>) =>
        saveJobItem(ledger, {
          sessionId: "owner",
          dedupeKey,
          title: "Lemons",
          text: "Ten.",
          ...about,
        });
      const statuses = ["needs_decision", "failed", "finished"] as const;
      expect(statuses.map((status) => save(status, { status }).lockScreenSummary)).toEqual(ended);
      expect(save("update", {}).lockScreenSummary).toBe(update);
      expect(save("long", { text: "Ten. ".repeat(JOB_TEXT_MAX) }).summary).toEndWith(
        `…\n\n${rest}`,
      );
    } finally {
      ledger.close();
    }
  },
);
