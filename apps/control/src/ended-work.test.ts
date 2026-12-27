import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  CallEpisodeStore,
  endedSentence,
  formatEpisodesForBriefing,
  type CallEpisodeSummary,
} from "./call-episodes.ts";
import { fastPeekPointers } from "./context-pointer-peek.ts";
import { renderLivePointerIndex } from "./context-pointers.ts";
import { recordTaskSources } from "./conversation-archive.ts";
import { endedSince } from "./ended-work.ts";
import { Ledger } from "./ledger.ts";
import { LiveContextBriefingBuilder } from "./live-context-briefing.ts";
import { linkWork } from "./main-conversation.ts";
import { controlPrompts } from "./prompts/index.ts";
import { append, pointerTools, startSession } from "./main-conversation-fixture.ts";

const MAC = "mac";
let ledger: Ledger;

beforeEach(() => {
  setSystemTime(new Date("2026-11-20T14:00:00.000Z"));
  ledger = new Ledger(":memory:");
  startSession(ledger, MAC);
  startSession(ledger, "other");
});
afterEach(() => {
  ledger.close();
  setSystemTime();
});

const minutes = (count: number) => setSystemTime(Date.now() + count * 60_000);
const accept = (taskId: string, title: string) =>
  append(ledger, MAC, { type: "TaskAccepted", payload: { title }, taskId });
const complete = (taskId: string, summary: string) =>
  append(ledger, MAC, { type: "TaskCompleted", payload: { summary }, taskId });

/** The recap of a call that ends now, written from these tasks. */
function recap(openLoops: string[], tasks: readonly string[]) {
  const now = new Date().toISOString();
  const episode: CallEpisodeSummary = {
    episodeId: "ep_kayak",
    voiceSessionId: MAC,
    providerSessionId: "past",
    startedAt: "2026-11-20T13:50:00.000Z",
    endedAt: now,
    registerArc: "friendly",
    summary: "Bex asked for a kayak.",
    openLoops,
    topics: ["kayak"],
    turnCount: 1,
    source: "deterministic",
  };
  new CallEpisodeStore(ledger.database).save(episode);
  linkWork(ledger.database, { sessionId: MAC, kind: "episode", refId: episode.episodeId }, tasks);
  const pointer = ledger.contextPointers.upsertPointer({
    parentSessionId: MAC,
    kind: "episode",
    refId: episode.episodeId,
    providerSessionId: "past",
    title: "kayak",
    summary: episode.summary,
    topics: episode.topics,
    openLoops,
    state: "completed",
    createdAt: episode.startedAt,
    completedAt: now,
  });
  return { episode, pointer };
}
const since = (episode: CallEpisodeSummary, locale?: "en" | "es-ES") =>
  endedSince(
    ledger.database,
    { sessionId: MAC, episodeId: episode.episodeId, endedAt: episode.endedAt },
    locale,
  );

test("work that ended after its call is known, with how it ended, and other work is not", () => {
  accept("map", "Print the map");
  complete("map", "Printed.");
  accept("kayak", "Book the kayak");
  accept("ferry", "Find a ferry");
  accept("tent", "Air the tent");
  accept("lamp", "Buy a lamp");
  const { episode } = recap(["Book the kayak (accepted)"], ["map", "kayak", "ferry", "title:tent"]);
  expect(since(episode)).toEqual([]);

  minutes(5);
  append(ledger, MAC, {
    type: "TaskFailed",
    payload: { code: "none", message: "No ferry.", retryable: false },
    taskId: "ferry",
  });
  minutes(5);
  complete("kayak", "The kayak is taken.");
  complete("lamp", "Bought.");
  append(ledger, MAC, { type: "TaskCancelled", payload: {}, taskId: "tent" });
  expect(since(episode)).toEqual([
    { title: "Find a ferry", end: "failed" },
    { title: "Book the kayak", end: "completed" },
    { title: "Air the tent", end: "cancelled" },
  ]);
  expect(endedSentence(since(episode, "es-ES"), "es-ES")).toBe(
    " Terminado después de esa llamada: Find a ferry (fallida); Book the kayak (completada); Air the tent (cancelada).",
  );
});

test("work that Overseer stopped is not called cancelled, and only its own reasons are told", () => {
  const { brainFailures, sourceWithdrawn } = controlPrompts();
  for (const id of ["hotel", "ferry", "secret", "map"]) accept(id, `Find a ${id}`);
  const { episode } = recap([], ["hotel", "ferry", "secret", "map"]);
  minutes(5);
  const fail = (taskId: string, message: string) =>
    append(ledger, MAC, {
      type: "TaskFailed",
      payload: { code: "operator_failed", message, retryable: false },
      taskId,
    });
  append(ledger, MAC, {
    type: "TaskCancelled",
    payload: { reason: sourceWithdrawn },
    taskId: "hotel",
  });
  fail("ferry", brainFailures.provider);
  fail("secret", brainFailures.provider);
  recordTaskSources(ledger.database, MAC, "secret", "kept-out");
  fail("map", "Error 500 for map@example.com");
  expect(since(episode)).toEqual([
    { title: "Find a hotel", end: `stopped by Overseer: ${sourceWithdrawn}` },
    { title: "Find a ferry", end: `failed: ${brainFailures.provider}` },
    { title: "a task", end: "failed" },
    { title: "Find a map", end: "failed" },
  ]);
  expect(since(episode, "es-ES")[0]!.end).toStartWith("detenida por Overseer");
});

test("a reason that passes is told without the wait, which is stale by the time of a recap", () => {
  accept("tides", "Read the tides");
  const { episode } = recap([], ["tides"]);
  minutes(5);
  const { passingFailures, tryAgainIn } = controlPrompts("es-ES");
  append(ledger, MAC, {
    type: "TaskFailed",
    payload: {
      code: "operator_failed",
      message: `${passingFailures.claudeBusy}. ${tryAgainIn(3600)}`,
      retryable: false,
    },
    taskId: "tides",
  });
  expect(since(episode, "es-ES")[0]!.end).toBe(`fallida: ${passingFailures.claudeBusy}`);
});

test("two reasons for one failure are both told, without the time that follows them", () => {
  accept("tides", "Read the tides");
  const { episode } = recap([], ["tides"]);
  minutes(5);
  const { brainFailures, passingFailures, usableFrom } = controlPrompts();
  const both = `${brainFailures.claudeNoKey}. ${passingFailures.chatGptUsedUp}`;
  append(ledger, MAC, {
    type: "TaskFailed",
    payload: {
      code: "operator_failed",
      message: `${both}. ${usableFrom("Sunday, January 3, 9 in the morning")}`,
      retryable: false,
    },
    taskId: "tides",
  });
  expect(since(episode)[0]!.end).toBe(`failed: ${both}`);
});

test("a task that is kept out later gives no title, only how it ended", () => {
  accept("kayak", "Book the kayak");
  const { episode } = recap([], ["title:kayak"]);
  minutes(5);
  complete("kayak", "Done.");
  recordTaskSources(ledger.database, MAC, "kayak", "kept-out");
  expect(since(episode)).toEqual([{ title: "a task", end: "completed" }]);
});

test("every place that tells a recap says what ended since", async () => {
  accept("kayak", "Book the kayak");
  const { episode, pointer } = recap(["Book the kayak (accepted)"], ["kayak"]);
  const index = () =>
    renderLivePointerIndex(ledger.contextPointers.listPointers(MAC), {
      viewerSessionId: MAC,
      endedSince: (told) => endedSentence(ledger.contextPointers.endedSince(told)),
    });
  const briefing = () =>
    new LiveContextBriefingBuilder({
      listRecentEpisodes: () => [episode],
      recapPointer: () => pointer,
      endedSince: (told, locale) => since(told, locale === "es-ES" ? locale : "en"),
    }).prepareOwnerBriefing({ sessionId: MAC });
  const before = index();
  expect((await briefing()).greetingHint).toContain(
    "Unfinished thread from then: Book the kayak (accepted).",
  );

  minutes(60);
  complete("kayak", "The kayak is taken on Sunday.");
  recordTaskSources(ledger.database, MAC, "kayak", []);
  const ENDED = "Ended after that call: Book the kayak (completed).";

  const { greetingHint, instructionsBlock } = await briefing();
  expect(greetingHint).toContain(`Open when it ended: Book the kayak (accepted). ${ENDED}`);
  expect(instructionsBlock).toContain(`Open loops: Book the kayak (accepted). ${ENDED}`);

  expect(index().text).toContain(ENDED);
  // The end of a task is told by itself, so the line does not count as changed.
  const hashOf = ({ snapshot }: ReturnType<typeof index>) =>
    snapshot.entries.get(pointer.pointerId)!.contentHash;
  expect(hashOf(index())).toBe(hashOf(before));

  const { hits } = fastPeekPointers({
    store: ledger.contextPointers,
    parentSessionId: MAC,
    utterance: "What about the kayak?",
  });
  expect(hits.map(({ excerpt }) => excerpt)).toEqual([expect.stringContaining(ENDED)]);

  for (const session of [MAC, "other"]) {
    const found = JSON.stringify(await pointerTools(ledger, session).search("kayak"));
    expect(found).toContain('"endedAfterCall":["Book the kayak (completed)"]');
    const opened = JSON.stringify(await pointerTools(ledger, session).peek(pointer.pointerId));
    expect(opened).toContain(ENDED);
    expect(opened).toContain("[completed] The kayak is taken on Sunday.");
  }
});

test("a short list names the last three, and an opened recap all of them", async () => {
  const names = Array.from({ length: 20 }, (_, index) => `Pack box ${index + 1}`);
  names[19] = `Pack box 20 ${"with great care ".repeat(6)}`.trim();
  for (const name of names) accept(name, name);
  const { episode, pointer } = recap(["Pack the boxes"], names);
  const told = () => formatEpisodesForBriefing([episode], Date.now(), "en", since).join("");
  const before = told().length;
  minutes(5);
  for (const name of names) complete(name, "Packed.");

  expect(told()).toContain(
    "Ended after that call: 17 more, named in the recap once it is opened; Pack box 18 (completed); Pack box 19 (completed); Pack box 20 with great care with great care with great care… (completed).",
  );
  expect(told().length - before).toBeLessThan(300);
  expect(endedSentence(since(episode, "es-ES"), "es-ES")).toStartWith(
    " Terminado después de esa llamada: 17 más, que nombra el resumen al abrirlo; Pack box 18",
  );

  const briefing = await new LiveContextBriefingBuilder({
    listRecentEpisodes: () =>
      ["a", "b", "c", "d"].map((id) => Object.assign({}, episode, { episodeId: id })),
    recapPointer: () => pointer,
    endedSince: () => since(episode),
  }).prepareOwnerBriefing({ sessionId: MAC });
  expect(briefing.instructionsBlock?.split("Ended after that call:")).toHaveLength(5);
  expect(briefing.greetingHint?.length).toBeLessThan(900);

  const opened = JSON.stringify(await pointerTools(ledger, MAC).peek(pointer.pointerId));
  for (const name of names) expect(opened).toContain(`${name} (completed)`);
});

const store = () => ledger.standingInstructions;
const says = (text: string, eventId: string = crypto.randomUUID()) =>
  append(ledger, MAC, {
    type: "UserTurnFinal",
    payload: { turnId: text, text },
    source: "openai",
    eventId,
  }).eventId;
/** She saves a rule from these words. */
const saves = (text: string, ...words: string[]) =>
  store()
    .change(
      { action: "add", text },
      "assistant",
      undefined,
      words.map((eventId) => ({ sessionId: MAC, eventId })),
    )
    .instructions.find((rule) => rule.text === text)!;
const byHand = (change: Parameters<ReturnType<typeof store>["change"]>[0]) =>
  store().change(change, "owner");

describe("rules that were saved on a call", () => {
  test.each([
    [
      "en",
      " Ended after that call: 1 standing rule that was saved on it (changed, the current list has it as it stands now); 2 standing rules that were saved on it (removed, no longer hold).",
    ],
    [
      "es-ES",
      " Terminado después de esa llamada: 1 instrucción permanente que se guardó en ella (cambiada, la lista actual la recoge tal como está ahora); 2 instrucciones permanentes que se guardaron en ella (quitadas, ya no están vigentes).",
    ],
  ] as const)("and removed or changed after it are told with its recap, in %s", (locale, told) => {
    const order = says("Three things from now on.");
    const [boathouse, slices, matte] = ["Boathouse.", "Slices.", "Matte."].map((text) =>
      saves(text, order),
    );
    const { episode } = recap([], []);
    minutes(5);
    // Said after the call, so its recap does not have it.
    const later = saves("Later.", says("And one more thing."));
    expect(since(episode)).toEqual([]);

    byHand({ ...boathouse!, action: "delete" });
    // At their words, and not in Settings.
    store().change({ ...slices!, action: "delete" }, "assistant", undefined, [
      { sessionId: MAC, eventId: says("Forget the slices.") },
    ]);
    byHand({ ...matte!, action: "update", text: "Glossy." });
    byHand({ ...later, action: "delete" });
    const sentence = endedSentence(since(episode, locale), locale);
    expect(sentence).toBe(told);
    expect(sentence).not.toMatch(/boathouse|slices|matte|glossy/iu);
  });

  test("in words that were recorded just after it are among them", () => {
    const { episode } = recap([], []);
    minutes(1);
    const rule = saves("Boathouse.", says("Sign with the boathouse.", "voice:past:user:900"));
    minutes(1);
    byHand({ ...rule, action: "delete" });
    expect(endedSentence(since(episode))).toBe(
      " Ended after that call: 1 standing rule that was saved on it (removed, no longer holds).",
    );
  });

  test("and removed while it was still up are left to its recap", () => {
    byHand({ ...saves("Boathouse.", says("Sign with the boathouse.")), action: "delete" });
    minutes(5);
    expect(since(recap([], []).episode)).toEqual([]);
  });

  test("are no part of what was open when it ended", async () => {
    const rule = saves("Boathouse.", says("Sign with the boathouse."));
    accept("kayak", "Book the kayak");
    const { episode, pointer } = recap(["Book the kayak (accepted)"], ["kayak"]);
    minutes(5);
    byHand({ ...rule, action: "delete" });
    const { greetingHint, instructionsBlock } = await new LiveContextBriefingBuilder({
      listRecentEpisodes: () => [episode],
      recapPointer: () => pointer,
      endedSince: () => since(episode),
    }).prepareOwnerBriefing({ sessionId: MAC });
    expect(greetingHint).toContain("Unfinished thread from then: Book the kayak (accepted).");
    expect(greetingHint).not.toContain("standing rule");
    expect(instructionsBlock).toContain("1 standing rule that was saved on it (removed,");
  });
});
