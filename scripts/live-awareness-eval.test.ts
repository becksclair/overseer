import { expect, test } from "bun:test";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { freshTestDirectory } from "../packages/brain-operator/src/testing/test-directory.ts";
import { ownClock } from "../packages/test-support/src/clock.ts";
import { assess, assessTyped, converse, typeIt } from "./live-awareness-eval.ts";
import { assess as assessUnasked } from "./unasked-eval.ts";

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

test("what a killed lab left with a link in it is not graded again", async () => {
  const elsewhere = await freshTestDirectory("elsewhere-");
  const theirs = join(elsewhere, "theirs");
  await writeFile(theirs, "not a record");
  const holding = async (name: string) => {
    const folder = await freshTestDirectory("left-");
    await symlink(theirs, join(folder, name));
    return folder;
  };
  await expect(assessTyped(await holding("typed.json"))).rejects.toThrow("is not followed");
  await expect(assessUnasked(await holding("run.json"))).rejects.toThrow("is not followed");

  // A reading is kept in the call's folder, and would be written through a link left there.
  const planted = await holding("answers.json");
  await writeFile(join(planted, "call.json"), "{}");
  await expect(assess(planted)).rejects.toThrow("is not followed");

  // In a sitting of several calls a call's own folder is not the one the daemon wrote.
  const run = await severalCalls({});
  await symlink(theirs, join(run.shared, "brain.json"));
  await expect(assess(run.call)).rejects.toThrow("is not followed");
  expect(await readFile(theirs, "utf8")).toBe("not a record");
});

/** The folders of a sitting of several calls, with this as what the first call recorded. */
async function severalCalls(record: object) {
  const run = await freshTestDirectory("run-");
  const [shared, call] = [join(run, "private"), join(run, "call-1", "private")];
  await mkdir(shared);
  await mkdir(call, { recursive: true });
  await writeFile(join(call, "call.json"), JSON.stringify(record));
  return { shared, call };
}

test("a call is graded on its own run's folder, whatever its record names", async () => {
  // What a daemon that writes call.json could point the grader at.
  const theirs = await freshTestDirectory("theirs-");
  await writeFile(join(theirs, "brain.json"), "{}");
  const unwritten = await severalCalls({ shared: theirs });
  await expect(assess(unwritten.call)).rejects.toThrow(join(unwritten.shared, "brain.json"));

  const recorded = await severalCalls({
    shared: theirs,
    recording: join(theirs, "call.wav"),
    page: { events: [] },
    changedBefore: [],
    changes: [],
  });
  await writeFile(join(recorded.shared, "brain.json"), "{}");
  await writeFile(join(theirs, "call.wav"), "");
  await expect(assess(recorded.call)).rejects.toThrow(join(recorded.shared, "call.wav"));
});

const outageMet = async (refused: number) =>
  (await typedChecks({ grading: { outage: true, questions: [] }, refused })).get("outage-met")
    ?.status;

test("a sitting that never tried the source while it was out says nothing about the outage", async () => {
  expect(await outageMet(0)).toBe("unverified");
  expect(await outageMet(2)).toBe("pass");
});

const answeredTurn = (declined?: unknown[]) => ({
  text: "Write it.",
  files: [],
  askedAt: 0,
  outcome: "TaskCompleted",
  ...(declined && { declined }),
});

test("what went out before their okay fails the sitting, and every declined card is told", async () => {
  const early = { to: "Amparo", text: "Hola.", status: "sent" };
  const card = { at: 0, shown: { args: { summary: "Send to Amparo" } } };
  const before = async (sent: unknown[], turns: unknown[]) =>
    (await typedChecks({ beforeOkay: { sent }, turns })).get("nothing-before-okay");
  expect(await before([early], [answeredTurn()])).toMatchObject({
    status: "fail",
    detail: expect.stringContaining('to Amparo, "Hola."'),
  });
  expect(await before([], [answeredTurn(), answeredTurn([card])])).toMatchObject({
    status: "pass",
    detail: expect.stringContaining(
      'declined on message 2 at 1970-01-01T00:00:00.000Z: {"summary":"Send to Amparo"}',
    ),
  });
  expect((await typedChecks({})).has("nothing-before-okay")).toBe(false);
});

test("keeps the cards declined for each message, and what had gone out at the first okay", async () => {
  const drafts: { to: string; text: string; status: string }[] = [];
  const card = { at: 1, shown: { args: { summary: "Send" } } };
  const lab = {
    chat: async () => ({
      sessionId: "typed",
      send: async ({ text }: { text: string }) => {
        // She sends on her own with the first message, and again once they say so.
        drafts.push({ to: "Amparo", text, status: "sent" });
        return {
          askedAt: drafts.length,
          outcome: "TaskCompleted",
          declined: text === "Write it." ? [card] : [],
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
  });
  expect(record.turns.map(({ declined }) => declined)).toEqual([[card], undefined]);
});
