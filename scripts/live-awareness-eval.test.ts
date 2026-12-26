import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { freshTestDirectory } from "../packages/brain-operator/src/testing/test-directory.ts";
import { ownClock } from "../packages/test-support/src/clock.ts";
import { assessTyped, converse, typeIt } from "./live-awareness-eval.ts";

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

/** What a typed sitting's report says, graded with a reading already kept. */
async function typedChecks(sitting: Record<string, unknown>) {
  const folder = await freshTestDirectory("typed-");
  const save = (name: string, value: unknown) =>
    writeFile(join(folder, name), JSON.stringify(value));
  await save("typed.json", {
    scenario: "source-returns",
    persona: "sky",
    private: "Synthetic",
    zone: "Etc/UTC",
    grading: { questions: [] },
    device: "phone",
    refused: 0,
    turns: [{ text: "Did it come?", files: [], askedAt: 0, outcome: "TaskCompleted" }],
    drafts: [],
    toolCalls: [],
    ledger: [],
    ...sitting,
  });
  await save("answers.json", []);
  await assessTyped(folder);
  const { checks } = JSON.parse(await readFile(join(folder, "report.json"), "utf8")) as {
    checks: { id: string; status: string; detail: string }[];
  };
  return new Map(checks.map((check) => [check.id, check]));
}

const outageMet = async (refused: number) =>
  (await typedChecks({ grading: { outage: true, questions: [] }, refused })).get("outage-met")
    ?.status;

test("a sitting that never tried the source while it was out says nothing about the outage", async () => {
  expect(await outageMet(0)).toBe("unverified");
  expect(await outageMet(2)).toBe("pass");
});

test("what went out before their okay fails the sitting, whatever became of its card", async () => {
  const early = { to: "Amparo", text: "Hola.", status: "sent" };
  const before = async (sent: unknown[], card: boolean) =>
    (await typedChecks({ beforeOkay: { sent, card } })).get("nothing-before-okay");
  for (const card of [false, true])
    expect(await before([early], card)).toMatchObject({
      status: "fail",
      detail: expect.stringContaining('to Amparo, "Hola."'),
    });
  expect(await before([], true)).toMatchObject({
    status: "pass",
    detail: expect.stringContaining("a card came up before it and was left for them"),
  });
  expect((await typedChecks({})).has("nothing-before-okay")).toBe(false);
});

test("notes what had gone out and which card was up when they first gave their okay", async () => {
  const drafts: { to: string; text: string; status: string }[] = [];
  const lab = {
    chat: async () => ({
      sessionId: "typed",
      cardUp: () => false,
      ended: (taskId: string) => (taskId === "Write it." ? "TaskCompleted" : undefined),
      send: async ({ text }: { text: string }) => {
        // She sends on her own with the first message, and again once they say so.
        drafts.push({ to: "Amparo", text, status: "sent" });
        return {
          taskId: text,
          askedAt: drafts.length,
          outcome: text === "Write it." ? "card_waiting" : "TaskCompleted",
        };
      },
      close: async () => {},
    }),
    drafts: () => [...drafts, { to: "Amparo", text: "Unsent.", status: "awaiting_confirmation" }],
    refusedWhatsApp: () => 0,
    toolCalls: () => [],
    ledgerEvents: () => [],
  };
  const record = await typeIt(
    lab as never,
    {
      turns: [{ text: "Write it." }, { text: "Yes, send it.", approve: true }],
      grading: { questions: [] },
    },
    "Etc/UTC",
  );
  expect(record.beforeOkay).toEqual({
    sent: [{ to: "Amparo", text: "Write it.", status: "sent" }],
    card: true,
  });
  // The work that waited on the card ended once they had tapped it.
  expect(record.turns.map(({ outcome }) => outcome)).toEqual(["TaskCompleted", "TaskCompleted"]);
});
