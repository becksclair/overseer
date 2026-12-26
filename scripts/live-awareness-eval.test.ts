import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { freshTestDirectory } from "../packages/brain-operator/src/testing/test-directory.ts";
import { ownClock } from "../packages/test-support/src/clock.ts";
import { assessTyped, converse } from "./live-awareness-eval.ts";

ownClock();

test("gives her the time to answer about the screen from when it is asked, not from the cue", async () => {
  // She is still talking when the cue is handed over, so the caller asks twenty seconds later.
  const asked = Date.now() + 20_000;
  let shown = 0;
  const lab = {
    cardSeen: () => false,
    showScreen: () => {
      shown = Date.now();
    },
  };
  const call = {
    tellCaller: async () => {},
    muteCaller: async () => {},
    evidence: async () => ({
      events: [],
      assistantSpeech: [],
      callerSpeech: Date.now() < asked ? [] : [{ startAt: asked, endAt: asked + 5_000 }],
    }),
  };
  await converse(
    lab as never,
    call as never,
    [{ do: "cue", text: "Ask when you arrive.", seconds: 25, screen: "Booking" }],
    [],
  );
  expect(shown).toBeGreaterThanOrEqual(asked);
  expect(Date.now()).toBeGreaterThanOrEqual(asked + 25_000);
});

/** What an outage sitting's report says of it, graded with a reading already kept. */
async function outageMet(refused: number) {
  const folder = await freshTestDirectory("outage-");
  const save = (name: string, value: unknown) =>
    writeFile(join(folder, name), JSON.stringify(value));
  await save("typed.json", {
    scenario: "source-returns",
    persona: "sky",
    private: "Synthetic",
    zone: "Etc/UTC",
    grading: { outage: true, questions: [] },
    device: "phone",
    refused,
    turns: [{ text: "Did it come?", files: [], askedAt: 0, outcome: "TaskCompleted" }],
    drafts: [],
    toolCalls: [],
    ledger: [],
  });
  await save("answers.json", []);
  await assessTyped(folder);
  const { checks } = JSON.parse(await readFile(join(folder, "report.json"), "utf8")) as {
    checks: { id: string; status: string }[];
  };
  return checks.find(({ id }) => id === "outage-met")?.status;
}

test("a sitting that never tried the source while it was out says nothing about the outage", async () => {
  expect(await outageMet(0)).toBe("unverified");
  expect(await outageMet(2)).toBe("pass");
});
