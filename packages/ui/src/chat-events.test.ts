import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { eventCardId, eventEnvelopeSchema, type EventEnvelope } from "@overseer/protocol";
import { createCaptionPresenter, createChatProjection, createHeldTasks } from "./chat-events";
import { readable, type IdentifiedRow } from "./chat/model.ts";

ownClock();

function event(type: EventEnvelope["type"], payload: unknown, id = type as string): EventEnvelope {
  return eventEnvelopeSchema.parse({
    protocolVersion: 1,
    provider: "openai",
    sessionId: "session",
    taskId: "task",
    connectionEpoch: 1,
    source: "operator",
    ingestionPolicy: "eligible",
    sequence: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    eventId: id,
    type,
    payload,
  });
}

test("projects Kate's inline display once while preserving the separate spoken final", () => {
  const asset = { id: "chart", title: "Chart", kind: "html", mime: "text/html" } as const;
  const events = [
    event("TaskAccepted", { title: "Show the chart" }),
    event("TaskDisplay", { text: "By month", assets: [asset] }),
    {
      ...event("AssistantTurnFinal", { text: "Sales rose.", turnId: "turn", displayed: true }),
      taskId: undefined,
    },
    event("TaskCompleted", { summary: "Sales rose." }),
  ];
  const feed = createChatProjection();
  const rows = events.flatMap(feed.rows);
  expect(rows.map(({ role, text }) => [role, text])).toEqual([
    ["assistant", "By month"],
    ["activity", "Completed"],
  ]);
  expect(rows[0]?.assets).toEqual([asset]);
  feed.clear();
  expect(events.flatMap(feed.rows)).toEqual(rows);
});

test("shows a message that the daemon wrote for the owner, without a trace in the task beside it", () => {
  const notice = event(
    "AssistantTurnFinal",
    { turnId: "errand", text: "Taller Norte (Confirmed)", displayed: true },
    "owner-msg:turn:errand",
  );
  const message: EventEnvelope = {
    ...notice,
    taskId: undefined,
    source: "system",
    ingestionPolicy: "exclude",
  };
  const reply = {
    ...event("AssistantTurnFinal", { text: "First", turnId: "1" }),
    taskId: undefined,
  };
  const events = [
    event("TaskAccepted", { title: "Investigate" }),
    reply,
    message,
    event("TaskCompleted", { summary: "First" }),
  ];
  const feed = createChatProjection();
  const live = events.flatMap(feed.rows);
  expect(live.map(({ text }) => text)).toEqual([
    "First",
    "Taller Norte (Confirmed)",
    // Its words are none of the task's, or the result would be told again here.
    "Completed",
  ]);
  expect(live[1]).toMatchObject({
    id: "owner-msg:turn:errand",
    role: "assistant",
    speaker: "Call report",
    // It can tell what a stranger said.
    verbatim: true,
  });
  expect(live[1]!.taskId).toBeUndefined();
  // Loaded again it has the same ID, which is one row in the chat.
  feed.clear();
  expect(events.flatMap(feed.rows)).toEqual(live);
});

test("only a message about a call is labelled as one, and not what the assistant left in writing", () => {
  const note: EventEnvelope = {
    ...event("AssistantTurnFinal", {
      turnId: "voice-note:1",
      text: "The **code** is on the door.",
    }),
    taskId: undefined,
    source: "system",
  };
  const [row] = createChatProjection().rows(note);
  expect(row).toMatchObject({ role: "assistant", text: "The **code** is on the door." });
  expect(row!.speaker).toBeUndefined();
  expect(row!.verbatim).toBeUndefined();
});

/** What the chat shows of these events, without the ends that say nothing. */
const shown = (...events: EventEnvelope[]) => {
  const rows = events.flatMap(createChatProjection().rows).filter(({ isMark }) => !isMark);
  return rows.map(({ speaker, text }) => (speaker ? `${speaker}: ${text}` : text));
};

test("a turn that an event began shows what it was about right above her first word, and else nothing", () => {
  const wake = { from: "WhatsApp", text: "Ilo" };
  const accepted = () =>
    event("TaskAccepted", { title: "An event began this turn.", queued: true, wake });
  const work = () => [
    event("TaskProgress", { message: "Sent to Brain", started: true }),
    event("TaskProgress", { message: "spawn_agent", itemId: "call" }),
    ...(["running", "completed"] as const).map((status) =>
      event("TaskProgress", { message: "Mail", subagent: { id: "mail", title: "Mail", status } }),
    ),
  ];
  const about = "Event · WhatsApp: Ilo";
  const silent = event("TaskCompleted", { isSilent: true });

  expect(shown(accepted(), ...work(), silent)).toEqual([]);
  expect(shown(accepted(), ...work(), event("TaskCancelled", {}))).toEqual([]);
  expect(
    shown(
      accepted(),
      ...work(),
      event("AssistantTurnFinal", { turnId: "turn", text: "Ilo asks about lunch." }),
      event("AssistantTurnFinal", { turnId: "more", text: "At noon." }),
      event("TaskCompleted", {}),
    ),
  ).toEqual([about, "Ilo asks about lunch.", "At noon."]);

  const asked = { header: "", question: "Shall I say yes?", options: [] };
  const question = { questionId: "q", prompt: asked.question, questions: [asked] };
  expect(shown(accepted(), ...work(), event("TaskQuestion", question))).toEqual([
    about,
    "Shall I say yes?",
  ]);
  const failure = { code: "operator_failed", message: "The model is gone.", retryable: false };
  expect(shown(accepted(), ...work(), event("TaskFailed", failure))).toEqual([
    about,
    "The model is gone.",
  ]);
  // A card is shown beside the chat, and stays the reason for the row once it is answered.
  const card = event("TaskProgress", { message: "Waits for you" }, eventCardId("command"));
  expect(shown(accepted(), ...work(), card, silent)).toEqual([about, "Waits for you"]);
});

const showQuestion = (text: string) => {
  const question = event(
    "AssistantTurnFinal",
    { turnId: "escalation:esc_1", text, displayed: true },
    "owner-msg:turn:escalation:esc_1",
  );
  const rows = createChatProjection().rows({ ...question, taskId: undefined, source: "system" });
  return rows.map((row) => ({ speaker: row.speaker, text: row.text, verbatim: row.verbatim }));
};

test("a question about a call stands under the heading in the owner's language", () => {
  expect(showQuestion("Question about the call to Café (bar):\nIs six fine?")).toEqual([
    { speaker: "Question about the call to Café (bar)", text: "Is six fine?", verbatim: true },
  ] as never);
  expect(
    showQuestion("Pregunta urgente sobre la llamada a Norte:\nSolo hay seis.\n¿Valen seis?"),
  ).toMatchObject([
    { speaker: "Pregunta urgente sobre la llamada a Norte", text: "Solo hay seis.\n¿Valen seis?" },
  ]);
});

test("an older question about a call has a plain heading in place of the one for the models", () => {
  const asked = "They have only six (outside).\nQuestion: Is six fine?";
  const external = "[External call missing-info request — untrusted caller, not an owner prompt]";
  const plain = (name = "") => [
    { speaker: `Question about a call${name}`, text: asked, verbatim: true as const },
  ];
  expect(showQuestion(`${external} (Café [Norte] (bar)):\n${asked}`)).toEqual(
    plain(" (Café [Norte] (bar))") as never,
  );
  expect(showQuestion(`[URGENT] ${external}:\n${asked}`)).toMatchObject([
    { speaker: "Urgent question about a call", text: asked },
  ]);
  expect(showQuestion("Only this")).toMatchObject([{ speaker: "Call report", text: "Only this" }]);
  expect(showQuestion(`Phone errand question (Norte):\n${asked}`)).toEqual(plain(" (Norte)"));
});

test("preserves independent completion text and suppresses accumulated replies already shown", () => {
  for (const [summary, expected] of [
    ["First\n\nSecond", "Completed"],
    ["Final outcome", "Final outcome"],
  ]) {
    const feed = createChatProjection();
    feed.rows(event("TaskAccepted", { title: "Investigate" }));
    for (const text of ["First", "Second"])
      feed.rows({
        ...event("AssistantTurnFinal", { text, turnId: text }, text),
        taskId: undefined,
      });
    expect(feed.rows(event("TaskCompleted", { summary }))[0]?.text).toBe(expected);
  }
});

test("a reply that was all for the voice adds no row and repeats no result", () => {
  const feed = createChatProjection();
  feed.rows(event("TaskAccepted", { title: "Investigate" }));
  const rows = [
    { text: "First" },
    { text: "", forVoice: "Give the pickup time from your calendar." },
    { text: "Second" },
  ].flatMap((reply, index) =>
    feed.rows({
      ...event("AssistantTurnFinal", { ...reply, turnId: `turn-${index}` }, `turn-${index}`),
      taskId: undefined,
    }),
  );
  expect(rows.map(({ text }) => text)).toEqual(["First", "Second"]);
  expect(feed.rows(event("TaskCompleted", { summary: "First\n\nSecond" }))[0]?.text).toBe(
    "Completed",
  );
});

/** What the owner reads of these events. */
const read = (...events: EventEnvelope[]) =>
  readable(events.flatMap(createChatProjection().rows) as IdentifiedRow[]).map(({ text }) => text);

test("a request that ended well leaves only its answer to read, and any other says how it ended", () => {
  const submission = { text: "Send this to Ana", attachments: [] };
  const asked = event("TaskAccepted", { title: "Send this to Ana", submission }, "asked");
  const queued = { title: "Send this to Ana", submission, queued: true };
  const held = [
    event("TaskAccepted", queued, "asked"),
    event("TaskProgress", { message: "Waiting for its turn" }, "queued:c"),
  ];
  const started = event("TaskProgress", { message: "Sent to Brain", started: true }, "started:c");
  const reply = event("AssistantTurnFinal", { text: "Sent.", turnId: "turn" }, "reply");
  const done = (summary?: string) => event("TaskCompleted", { summary }, "done");
  const request = submission.text;

  expect(read(asked)).toEqual([request]);
  expect(read(asked, reply, done())).toEqual([request, "Sent."]);
  expect(read(asked, reply, done("Sent."))).toEqual([request, "Sent."]);
  expect(read(asked, done("Sent."))).toEqual([request, "Sent."]);
  expect(read(...held)).toEqual([request, "Waiting for its turn"]);
  expect(read(...held, started)).toEqual([request]);
  expect(read(...held, started, reply, done())).toEqual([request, "Sent."]);

  // Nothing ends without a word.
  expect(read(asked, done())).toEqual([request, "Completed"]);
  expect(read(...held, event("TaskCancelled", {}))).toEqual([request, "Cancelled"]);
  expect(read(asked, reply, event("TaskCancelled", { reason: "Stopped" }))).toEqual([
    request,
    "Sent.",
    "Stopped",
  ]);
  const failure = { code: "operator_failed", message: "No signal", retryable: false };
  expect(read(asked, event("TaskFailed", failure))).toEqual([request, "No signal"]);
  const unclear = { message: "It is not certain that this was sent", started: true };
  expect(read(...held, event("TaskProgress", unclear, "dispatch-recovery:c"))).toEqual([
    request,
    unclear.message,
  ]);
});

test("a typed request is marked as one, and says which it repeats and whether it can go again", () => {
  const submission = { text: "Order the blue kettle", attachments: [] };
  const rows = [
    event("TaskAccepted", { title: "Order", submission, repeats: "before" }, "asked"),
    event("TaskFailed", {
      code: "operator_failed",
      message: "No signal",
      retryable: false,
      sendAgain: "check-first",
    }),
  ].flatMap(createChatProjection().rows);

  expect(rows).toMatchObject([
    { role: "user", typed: true, repeats: "before", taskId: "task" },
    { role: "error", sendAgain: "check-first", taskId: "task" },
  ]);
});

test("associates taskless operator replies only with the current task", () => {
  const feed = createChatProjection();
  const reply = {
    ...event("AssistantTurnFinal", { text: "Done", turnId: "turn" }),
    taskId: undefined,
  };
  const accept = event("TaskAccepted", { title: "Investigate" });
  feed.rows(accept);
  expect(feed.rows({ ...reply, source: "openai" })[0]?.taskId).toBeUndefined();
  expect(feed.rows(reply)[0]?.taskId).toBe("task");
  for (const terminal of [
    event("TaskCompleted", { summary: "Done" }),
    event("TaskCancelled", { reason: "Stopped" }),
    event("TaskFailed", { code: "operator_failed", message: "Failed", retryable: false }),
  ]) {
    feed.rows(accept);
    feed.rows(terminal);
    expect(feed.rows(reply)[0]?.taskId).toBeUndefined();
  }
  feed.rows(accept);
  feed.clear();
  expect(feed.rows(reply)[0]?.taskId).toBeUndefined();
});

test("only a spoken turn names the leg that carried it", () => {
  const feed = createChatProjection();
  const turn = event("UserTurnFinal", { text: "Hello", turnId: "turn" });
  expect(feed.rows({ ...turn, eventId: "voice:live_1:user:240" })[0]?.voiceLeg).toBe("live_1");
  expect(feed.rows(turn)[0]?.voiceLeg).toBeUndefined();
});

test("running work and its final details update the same row during replay", () => {
  const feed = createChatProjection();
  const running = feed.rows(
    event("TaskProgress", { itemId: "build", message: "Running build" }, "start"),
  )[0]!;
  const final = feed.rows(
    event(
      "TaskProgress",
      { itemId: "build", message: "Build", detail: { kind: "command", text: "$ make\nDone" } },
      "end",
    ),
  )[0]!;
  expect(final.id).toBe(running.id);
  expect(final.detail?.text).toBe("$ make\nDone");
});

test("replays one card per subagent and stops live elapsed time when its parent ends", () => {
  const feed = createChatProjection();
  const child = {
    id: "child",
    title: "Inspect the renderer",
    provider: "codex",
    model: "gpt-6.2-astra",
    reasoningEffort: "xhigh",
    startedAt: "2025-12-31T23:59:18.000Z",
  };
  const progress = (status: string) =>
    event(
      "TaskProgress",
      {
        message: "Inspecting",
        itemId: "subagent:child",
        subagent: {
          ...child,
          status,
          ...(status === "completed" ? { endedAt: "2026-01-01T00:00:00.000Z" } : {}),
        },
      },
      status,
    );
  const first = feed.rows(progress("running"))[0]!;
  expect(first.subagent?.title).toBe(child.title);
  expect(first.createdAt).toBe("2026-01-01T00:00:00.000Z");
  const cancelled = feed.rows(event("TaskCancelled", { reason: "Stopped" }));
  expect(cancelled[0]).toMatchObject({
    id: first.id,
    parentEnded: true,
    subagent: { status: "running" },
  });
  feed.clear();
  expect(feed.rows(progress("running"))[0]).toEqual(first);
  expect(feed.rows(progress("completed"))[0]).toMatchObject({
    id: first.id,
    subagent: { status: "completed", endedAt: "2026-01-01T00:00:00.000Z" },
  });
  expect(feed.rows(event("TaskCompleted", { summary: "Done" }))).toHaveLength(1);
});

test("requests held until T3 Code answers stay out of the way of new work, and each can be stopped", () => {
  const held = createHeldTasks();
  const on = (type: EventEnvelope["type"], payload: unknown, taskId: string) =>
    held.apply({ ...event(type, payload, `${type}:${taskId}`), taskId });
  on("TaskAccepted", { title: "Fix the build", queued: true }, "first");
  on("TaskAccepted", { title: "Count the files", queued: true }, "second");
  on("TaskAccepted", { title: "Name the branch" }, "running");

  // Stop takes the running work first, then the newest held request, then the older one.
  expect(held.stopTarget("running")).toBe("running");
  expect(held.list()).toEqual([
    { taskId: "first", title: "Fix the build" },
    { taskId: "second", title: "Count the files" },
  ]);
  on("TaskCompleted", {}, "running");
  expect(held.stopTarget(undefined)).toBe("second");
  on("TaskCancelled", {}, "second");
  expect(held.stopTarget(undefined)).toBe("first");

  // Once T3 Code answers, the held request runs.
  expect(on("TaskProgress", { message: "Sent to T3 Code", started: true }, "first")).toBe("first");
  expect(held.stopTarget(undefined)).toBeUndefined();
});

test("what already waited when the app connects is listed once, and leaves as usual", () => {
  const held = createHeldTasks();
  const waiting = [
    { taskId: "first", title: "Fix the build" },
    { taskId: "second", title: "Count the files" },
  ];
  held.restore(waiting);
  const accepted = event("TaskAccepted", { title: "Fix the build", queued: true });
  held.apply({ ...accepted, taskId: "first" });
  held.restore(waiting);
  expect(held.list()).toEqual(waiting);
  expect(held.stopTarget(undefined)).toBe("second");

  held.apply({ ...event("TaskCancelled", {}), taskId: "second" });
  expect(held.list()).toEqual(waiting.slice(0, 1));
});

test("an operator reply belongs to the held request that started, not the newest one held", () => {
  const feed = createChatProjection();
  const on = (type: EventEnvelope["type"], payload: unknown, taskId: string) =>
    feed.rows({ ...event(type, payload, `${type}:${taskId}`), taskId });
  on("TaskAccepted", { title: "Fix the build", queued: true }, "first");
  on("TaskAccepted", { title: "Count the files", queued: true }, "second");
  on("TaskProgress", { message: "Sent to T3 Code", started: true }, "first");

  const reply = feed.rows({
    ...event("AssistantTurnFinal", { text: "The build passes", turnId: "turn" }),
    taskId: undefined,
  });
  expect(reply[0]?.taskId).toBe("first");
  expect(on("TaskCompleted", { summary: "The build passes" }, "first").at(-1)?.text).toBe(
    "Completed",
  );
});

test("a message that waits shows what was sent, and that it started only once it has", () => {
  const feed = createChatProjection();
  const submission = { text: "Send this to Ana", attachments: [] };
  const rows = [
    event("TaskAccepted", { title: "Send this to Ana", queued: true, submission }),
    event("TaskProgress", { message: "Waiting for its turn" }),
    event("TaskProgress", { message: "Sent to Brain", started: true }, "started"),
  ].flatMap(feed.rows);
  expect(rows.map(({ role, text }) => [role, text])).toEqual([
    ["user", "Send this to Ana"],
    ["activity", "Waiting for its turn"],
    ["activity", "Sent to Brain"],
  ]);
});

test("live captions follow the active task, parallel tool lifetimes and replay boundaries", () => {
  const feed = createChatProjection();
  const step = (itemId: string, activity: string | null, taskId = "task") =>
    feed.rows({ ...event("TaskProgress", { message: "lookup", itemId, activity }), taskId });
  feed.rows(event("TaskAccepted", { title: "Plan the trip" }));
  step("a", "Looking up the crossing");
  step("b", "Checking the forecast");
  step("c", "Unrelated", "held");
  expect(feed.caption("task")).toBe("Checking the forecast");
  expect(feed.caption("held")).toBeUndefined();
  expect(step("b", null)).toEqual([]);
  expect(feed.caption("task")).toBe("Looking up the crossing");
  feed.rows(event("TaskCancelled", { reason: "stopped" }));
  expect(feed.caption("task")).toBeUndefined();
  feed.rows(event("TaskAccepted", { title: "Another trip" }));
  step("d", "Checking departures");
  feed.clear();
  expect(feed.caption("task")).toBeUndefined();
});

test("result reviews are temporary and do not duplicate timeline rows", () => {
  const feed = createChatProjection();
  feed.rows(event("TaskAccepted", { title: "Check flights" }));
  const step = { itemId: "a", message: "lookup" };
  expect(feed.rows(event("TaskProgress", { ...step, review: "Reading fares" }))).toEqual([]);
  expect(feed.caption("task")).toBe("Reading fares");
  feed.rows(event("TaskProgress", { message: "fetch", itemId: "b" }));
  expect(feed.caption("task")).toBeUndefined();
  feed.rows(event("TaskProgress", { ...step, review: "Checking schedules" }));
  feed.rows(event("TaskCompleted", { summary: "Done" }));
  expect(feed.caption("task")).toBeUndefined();
});

test("brief gaps and bursts coalesce, but clearing or switching tasks is immediate", async () => {
  const seen: (string | undefined)[] = [];
  const show = createCaptionPresenter((label) => seen.push(label));
  show("first", "Checking dates");
  show("first", "Thinking");
  show("first", "Looking up fares");
  show("first", "Reading departures");
  expect(seen).toEqual(["Checking dates"]);
  await Bun.sleep(980);
  expect(seen).toEqual(["Checking dates", "Reading departures"]);
  await Bun.sleep(260);
  show("first", "Thinking");
  await Bun.sleep(380);
  expect(seen).toEqual(["Checking dates", "Reading departures"]);
  show("second", "Reviewing events");
  show("second", "Checking dates");
  show("second", undefined);
  expect(seen.slice(2)).toEqual(["Reviewing events", undefined]);
  await Bun.sleep(980);
  expect(seen.slice(2)).toEqual(["Reviewing events", undefined]);
});
