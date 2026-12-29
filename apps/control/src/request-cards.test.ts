/**
 * What the owner asked for on a call, as the card of that call shows it: from the moment they ask,
 * with all that comes of it, also after the call. On the real daemon runtime with scripted models.
 */
import { describe, expect, test } from "bun:test";
import type { SessionCall, SessionRequest } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { MAC, session, working } from "./chat-lane-fixture.ts";
import { changeReminderTool, deleteReminderTool } from "./reminder-changes.ts";
import { openCall } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { changeRequestTool, stopRequestTool } from "./request-tools.ts";
import { type Call, openRequestsIn, type Step, waitsAgain, write } from "./typed-work-fixture.ts";
import { saveReminderTool } from "./voice-reminders.ts";

useBrainDaemon();

/** A call that is up, and the rows that its card has on the owner's app. */
async function onCall(options: Parameters<typeof session>[0] = {}) {
  const all = await session(options);
  const owner = await all.owner();
  const { epoch } = owner.socket;
  await openCall(all.work.runtime, MAC, epoch);
  const cards = () =>
    owner.socket.messages
      .filter(({ type }) => type === "session.call")
      .map(({ call }) => call as SessionCall);
  const rows = () => cards().at(-1)?.requests ?? [];
  return {
    ...all,
    owner,
    cards,
    async hangUp() {
      await openAiCall(all.work.runtime, "DELETE", { sessionId: MAC, connectionEpoch: epoch });
      await until(() => cards().at(-1)?.endedAt);
    },
    rows,
    /** The states that a request was shown in, each once in a row. */
    statesOf: (words: string) =>
      cards()
        .flatMap(({ requests = [] }) => requests.filter((row) => row.words === words))
        .map(({ state }) => state)
        .filter((state, index, states) => state !== states[index - 1]),
    async shows(state: SessionRequest["state"], words?: string) {
      const shown = () => rows().find((row) => !words || row.words === words);
      await until(() => shown()?.state === state);
      return shown()!;
    },
    ask: (instruction: string, steps: Step[]) => {
      all.work.follow(steps);
      return all.work.runtime.handleOpenAiFunctionCall({
        voiceSessionId: MAC,
        providerSessionId: `rtc_${MAC}`,
        providerCallId: crypto.randomUUID(),
        name: "delegate_to_operator",
        instruction,
      });
    },
    /** Types something that the chat does with these steps. */
    async type(words: string, steps: Step[]) {
      all.work.followInChat(steps);
      await owner.say(crypto.randomUUID(), words, [], []);
    },
    /** The text of the messages of the chat that a result names. */
    textsOf: ({ eventIds = [] }: SessionRequest["results"][number]) => {
      const { events } = all.ledger.replay(MAC, 0);
      return eventIds.map((id) => {
        const { payload } = events.find(({ eventId }) => eventId === id)! as { payload: object };
        return "text" in payload ? payload.text : "summary" in payload && payload.summary;
      });
    },
  };
}

/** A helper that files what it found, and whose request goes on without it after a second. */
const files = (what: string): Step => [
  "spawn_agent",
  { task_name: what, message: `Filed ${what}`, plugins: ["messenger"], timeout_ms: 1_000 },
];

const onDay = (day: string) => `2099-01-${day}T18:00:00+01:00`;

/** Names the open request that is about these words. */
const about =
  (name: string, words: string): Step =>
  (prompt) => [
    name,
    {
      request_id: openRequestsIn(prompt.replaceAll('\\\\"', '"').replaceAll('\\"', '"')).find(
        ({ request }) => request === words,
      )!.request_id,
    },
  ];

describe("the card of a call", () => {
  test("has a request from the moment it is asked, and what she answered", async () => {
    const all = await onCall();
    const release = all.work.holdWorkers();
    await all.ask("Note ferns", [working("ferns"), { says: "The ferns are noted." }]);

    expect(await all.shows("working")).toMatchObject({ words: "Note ferns", results: [] });
    release();
    const { results, isTold } = await all.shows("done");
    const answer = results.find(({ by }) => by === "answer")!;
    expect(all.textsOf(answer)).toContain("The ferns are noted.");
    // Nobody knows yet what of it she will tell.
    expect(isTold).toBeUndefined();
    expect(all.statesOf("Note ferns")).toEqual(["asked", "working", "done"]);

    await all.hangUp();
    expect(all.rows()).toMatchObject([{ words: "Note ferns", state: "done", isTold: false }]);
  });

  test("says that a request waits while a card of it is up", async () => {
    const all = await onCall();
    await all.ask("Tell Nora about eight", [write("See you at eight"), waitsAgain]);
    const card = await all.owner.card();
    await all.shows("waiting");
    all.owner.approve(card);
    await all.shows("done");
    expect(all.statesOf("Tell Nora about eight").slice(-3)).toEqual(["waiting", "working", "done"]);
  });

  test("has one row for a request that two workers are at", async () => {
    const all = await onCall();
    const release = all.work.holdWorkers();
    await all.ask("Note ferns and moss", [files("ferns"), files("moss"), { says: "Both are." }]);
    await until(() => all.helpers().length === 2);
    await until(() => all.rows()[0]?.results.length === 1);
    // Her answer has come, and the workers go on.
    expect(all.rows()).toMatchObject([{ words: "Note ferns and moss", state: "working" }]);
    release();
    const { results } = await all.shows("done");
    expect(all.rows()).toHaveLength(1);
    expect(results.map(({ by }) => by).toSorted()).toEqual(["answer", "helper", "helper"]);
  });

  test("keeps a request that was called off, beside the one that goes on", async () => {
    const all = await onCall();
    const release = all.work.holdWorkers();
    await all.ask("Note ferns", [working("ferns")]);
    await until(() => all.helpers().length === 1);
    await all.type("Forget the ferns", [
      about(stopRequestTool.name, "Note ferns"),
      { says: "Dropped." },
    ]);
    await all.shows("stopped", "Note ferns");

    await all.ask("Note moss", [working("moss")]);
    await all.shows("working", "Note moss");
    release();
    await all.shows("done", "Note moss");
    expect(all.rows().map(({ words, state }) => [words, state])).toEqual([
      ["Note ferns", "stopped"],
      ["Note moss", "done"],
    ]);
  });

  test("has what a helper brings once the call is over", async () => {
    const all = await onCall();
    const release = all.work.holdWorkers();
    await all.ask("Note ferns", [files("ferns"), { says: "It goes on." }]);
    await until(() => all.rows()[0]?.results.length === 1);
    await all.hangUp();
    expect(all.rows()).toMatchObject([{ state: "working", results: [{ by: "answer" }] }]);

    release();
    const { results } = await all.shows("done");
    expect(results).toMatchObject([
      { by: "answer" },
      { by: "helper", text: "Noting it", uncertain: "Whether it is kept" },
    ]);
    expect(all.cards().at(-1)!.endedAt).not.toBeNull();
  });

  test("shows a reminder as it is now, also when it is moved in the chat", async () => {
    const all = await onCall();
    const save: Call = [
      saveReminderTool.name,
      {
        title: "Water the tulips",
        dueAt: onDay("03"),
        timezone: "Europe/Madrid",
        asksFor: "new",
        settledBy: "18:00",
      },
    ];
    await all.ask("Remind me of the tulips", [save, { says: "I will." }]);
    await all.shows("done");
    await all.hangUp();
    const made = () => all.rows()[0]!.made;
    expect(made()).toEqual([
      {
        kind: "reminder",
        stands: true,
        text: "Water the tulips",
        dueAt: new Date(onDay("03")).toISOString(),
      },
    ]);

    const now = () => {
      const { id: reminderId, revision } = all.ledger.reminders.scheduled()[0]!;
      return { reminderId, revision };
    };
    await all.type("A day later", [
      () => [changeReminderTool.name, { ...now(), dueAt: onDay("04") }],
      { says: "Moved." },
    ]);
    const moved = new Date(onDay("04")).toISOString();
    await until(() => (made()[0] as { dueAt?: string }).dueAt === moved);

    await all.type("Never mind it", [() => [deleteReminderTool.name, now()], { says: "Gone." }]);
    await until(() => !made()[0]!.stands);
    expect(all.rows()).toMatchObject([{ words: "Remind me of the tulips", state: "done" }]);
  });

  test("takes what was typed about a request as no row of its own", async () => {
    const all = await onCall();
    const release = all.work.holdWorkers();
    await all.ask("Note ferns", [working("ferns"), { says: "The moss is noted." }]);
    await until(() => all.helpers().length === 1);
    await all.type("Make it moss", [
      about(changeRequestTool.name, "Note ferns"),
      { says: "Passed on." },
    ]);
    release();
    await all.shows("done");
    expect(all.rows().map(({ words }) => words)).toEqual(["Note ferns"]);
  });
});
