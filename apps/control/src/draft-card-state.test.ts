/** A saved draft, a live card and a card answered elsewhere on a real daemon call. */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { enrollPhone, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import type { Ledger } from "./ledger.ts";
import { WorkerResultStore } from "./worker-results.ts";
import { CARDS, startTypedWork, write, type Step } from "./typed-work-fixture.ts";

useBrainDaemon();

const cards = { ...CARDS, chatApprovalCards: 1, conversationCards: 1 };
const offered = "Thanks so much for the samples!";
const saved = "Hi Nora, thank you for the samples. I'll look through them tonight.";
const question = "Shall I send it as it stands?";

async function onCall() {
  const updates: string[] = [];
  const followed: string[] = [];
  const voice = Object.assign(new FakePhoneRealtime(), {
    followResult(_call: unknown, result: { about: string }) {
      followed.push(result.about);
    },
    noteWatch: ({ key, brief }: { key: string; brief: string }) => {
      if (key.startsWith("approval-card:")) updates.push(brief);
      return true;
    },
  });
  const work = await startTypedWork({
    openAiRealtime: voice,
    judgeAskedMessage: async () => "aligned",
  });
  const owner = await work.owner("desk", undefined, cards);
  const epoch = owner.socket.epoch;
  await openCall(work.runtime, "desk", epoch);
  let line = 0;
  function say(text: string, role: "user" | "assistant" = "user") {
    const eventId = `voice:rtc_desk:${role}:${++line}`;
    work.ledger.appendEvent("desk", epoch, {
      eventId,
      source: "openai",
      ingestionPolicy: "eligible",
      type: role === "user" ? "UserTurnFinal" : "AssistantTurnFinal",
      payload: { turnId: eventId, text },
    });
  }
  async function ask(instruction: string, steps: Step[]) {
    work.follow(steps);
    await work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: "desk",
      providerSessionId: "rtc_desk",
      providerCallId: crypto.randomUUID(),
      name: "delegate_to_operator",
      instruction,
    });
  }
  return { work, owner, voice, updates, followed, say, ask };
}

test("a worker calls a saved draft pending, but the voice gets the real state and the exact question", async () => {
  const { work, voice, updates, say, ask } = await onCall();
  const request = "Thank Nora for the samples. Put it however you like.";
  say(request);
  say(offered, "assistant");
  say("Yes, that sounds lovely.");
  let toolResult: unknown;
  work.helpWith(async (tools) => {
    toolResult = await tools.invoke(
      "codemode",
      { code: `return await tools.messenger.save_draft(${JSON.stringify({ text: saved })});` },
      { toolCallId: "save" },
    );
    await tools.invoke(
      "report_result",
      {
        outcome: "answered",
        decision: `Pending approval. Exact text: ${saved}`,
        reference: "awaiting_confirmation",
        uncertain: question,
      },
      { toolCallId: "file", sources: [] },
    );
    return "Pending approval.";
  });
  await ask(request, [write(saved), { says: question }]);
  await until(() => voice.outputs.length > 0);
  const note = () =>
    voice.backgrounds.find(({ brief }) => brief.includes("awaiting_confirmation"))?.brief;
  await until(note);
  expect(work.notes).toEqual(["save_draft " + saved]);
  expect(updates).toEqual([]);
  expect(note()).toContain(saved);
  expect(note()).toContain(question);
  expect(note()).toContain("Draft 1 is saved. No send card is open for it.");
  expect(JSON.stringify(toolResult)).toContain("Draft 1 is saved. No send card is open for it.");
  expect(work.requests[0]!.sentTools).toContain("Only the send call");
});

test("a yes to the first wording cannot send changed words and a phone tap settles the open card once", async () => {
  const { work, voice, owner, updates, say, ask } = await onCall();
  enrollPhone(work.ledger, "phone");
  const phone = await work.owner("pocket", "phone", cards);
  const screen = cardScreen(phone.socket, "pocket", "android");
  const request = "Thank Nora for the samples. Put it however you like.";
  say(request);
  say(offered, "assistant");
  say("Yes, send that.");
  const [name, args] = write(saved);
  await ask(request, [
    [name, { ...args, owner_asked: { messages: [{ to: "+12025550101", text: offered }] } }],
  ]);
  const waiting = await owner.card();
  const shown = await screen.sees(waiting.approvalId);
  expect(shown.card).toMatchObject({ args: { message: { text: saved } } });
  await until(() => updates.length > 0);
  expect(updates[0]).toContain("Waiting for an answer");
  expect(work.notes).toEqual([]);
  const tap = screen.approval(shown);
  screen.elsewhere(tap);
  expect(await screen.reply(tap)).toMatchObject({ outcome: { status: "succeeded" } });
  await until(() => updates.some((text) => text.includes("plugin has answered")));
  await screen.noneOpen();
  await until(() => voice.outputs.length > 0);
  expect(updates.at(-1)).toContain("The owner approved it");
  expect(work.notes).toEqual(["send_message " + saved]);
});

test("the owner's own exact words on the call still go without a card", async () => {
  const { work, voice, updates, say, ask } = await onCall();
  const request = `Tell +12025550101: ${offered}`;
  say(request);
  const [name, args] = write(offered);
  await ask(request, [
    [name, { ...args, owner_asked: { messages: [{ to: "+12025550101", text: offered }] } }],
  ]);
  await until(
    () => voice.outputs.length || updates.some((text) => text.includes("Waiting for an answer")),
  );
  expect(work.notes).toEqual(["send_message " + offered]);
  expect(updates.every((text) => !text.includes("Waiting for an answer"))).toBe(true);
});

/** What the list of requests knows of drafts. */
const drafts = ({ database, requests }: Ledger) =>
  database
    .query<{ id: string }, []>("SELECT request_id AS id FROM requests")
    .all()
    .flatMap(({ id }) => requests.get(id)!.made);

const draft = (text: string, stands: boolean) => ({
  kind: "draft",
  plugin: "messenger",
  id: text,
  stands,
  message: expect.objectContaining({ recipient: expect.anything(), text }),
});

const withdrawalOf = ({ requests }: Ledger, id: string) =>
  requests.withdrawalOf({ plugin: "messenger", id });
const cancelling = (text: string) => ({
  server: "messenger",
  tool: "confirm_draft",
  arguments: { text, proof: "v1", decision: "cancel" },
});

/** A draft as the worker that saved it is told of it. */
const listed = (text: string) => ({
  id: text,
  takesBack: { tool: "messenger__confirm_draft", arguments: cancelling(text).arguments },
});

const saveFirst = `await tools.messenger.save_draft({ text: ${JSON.stringify(saved)} });`;
const sendFirst = `await tools.messenger.send_message({text: ${JSON.stringify(saved)}, proof: "v1"});`;
const saveSecond = `await tools.messenger.save_draft({ text: ${JSON.stringify(offered)} });`;
const noCard = "No send card is open for it.";

for (const mode of ["approved", "direct", "full", "archive", "two"] as const) {
  test(`only unsent drafts get a no-card fact in the worker and voice results (${mode})`, async () => {
    const { work, owner, voice, say, ask } = await onCall();
    if (mode === "full" || mode === "two")
      work.ledger.plugins.upsertInstallation({
        plugin: "messenger",
        enabled: true,
        permissionTier: "full_access",
      });
    const request = mode === "direct" ? `Tell +12025550101: ${saved}` : "Handle my messages.";
    say(request);
    const code =
      mode === "archive"
        ? "await tools.messenger.archive({});"
        : saveFirst + (mode === "two" ? saveSecond : "") + sendFirst;
    let result: unknown;
    work.helpWith(async (tools) => {
      result = await tools.invoke("codemode", { code }, { toolCallId: "work" });
      await tools.invoke(
        "report_result",
        { outcome: "answered", decision: "I finished", reference: "the recorded calls" },
        { toolCallId: "file", sources: [] },
      );
      return "Done.";
    });
    const [name, args] = write(saved);
    const job: Step =
      mode === "direct"
        ? [name, { ...args, owner_asked: { messages: [{ to: "+12025550101", text: saved }] } }]
        : [name, args];
    await ask(request, [job, "answers"]);
    if (mode === "approved") owner.approve(await owner.card());
    await until(() => voice.outputs.length > 0);
    const note = () =>
      voice.backgrounds.findLast(({ brief }) => brief.includes("the recorded calls"))?.brief;
    await until(note);
    expect(work.notes).toEqual(
      mode === "archive"
        ? ["archive"]
        : [
            `save_draft ${saved}`,
            ...(mode === "two" ? [`save_draft ${offered}`] : []),
            `send_message ${saved}`,
          ],
    );
    for (const text of [JSON.stringify(result), note()!, work.requests.at(-1)!.text]) {
      expect(text).not.toContain("No message approval was requested");
      expect(text).not.toContain("This worker has no card waiting");
      expect(text).not.toContain("Draft 1 is saved.");
      if (mode === "two") expect(text).toContain(`Draft 2 is saved. ${noCard}`);
      else expect(text).not.toContain(noCard);
    }
    // The request keeps what was left in the app, also what is no longer there.
    expect<unknown>(drafts(work.ledger)).toEqual([
      ...(mode === "archive" ? [] : [draft(saved, false)]),
      ...(mode === "two" ? [draft(offered, true)] : []),
    ]);
    // What takes a draft back is kept for as long as there is one to take back, and shown to nobody.
    expect(withdrawalOf(work.ledger, saved)).toBeUndefined();
    expect(withdrawalOf(work.ledger, offered)).toEqual(
      mode === "two" ? cancelling(offered) : undefined,
    );
    expect(JSON.stringify(drafts(work.ledger))).not.toContain("proof");
  });
}

test("what a plugin did as its request was stopped is on the list all the same", async () => {
  const work = await startTypedWork();
  const owner = await work.owner("desk", undefined, cards);
  /** Stops a request once the plugin has done its part, and before it answers. */
  async function stopDuring(id: string, code: string) {
    const before = work.notes.length;
    work.helpWith(async (tools, _given, signal) => {
      await tools.invoke("codemode", { code }, { toolCallId: id, signal });
      return "Done.";
    });
    work.follow([write(saved), "answers"]);
    const release = work.holdAnswers();
    owner.socket.send(task("desk", owner.socket.epoch, id, "Handle my messages."));
    await until(() => work.notes.length > before);
    owner.cancel(id);
    await until(() => work.state(id) === "cancelled");
    return release;
  }

  const saves = await stopDuring("write", saveFirst + saveSecond);
  expect(drafts(work.ledger)).toEqual([]);
  saves();
  await until(() => drafts(work.ledger).some((made) => "message" in made));
  expect<unknown>(drafts(work.ledger)).toEqual([draft(saved, true)]);
  expect(withdrawalOf(work.ledger, saved)).toEqual(cancelling(saved));

  const { arguments: cancel } = cancelling(saved);
  const cancels = await stopDuring(
    "discard",
    `await tools.messenger.confirm_draft(${JSON.stringify(cancel)});`,
  );
  expect(drafts(work.ledger)).toMatchObject([{ stands: true }]);
  cancels();
  await until(() => drafts(work.ledger).every(({ stands }) => !stands));
  expect(withdrawalOf(work.ledger, saved)).toBeUndefined();
  // Nothing more was begun for a request that is stopped.
  expect(work.notes).toEqual([`save_draft ${saved}`, `cancel ${saved}`]);
});

test("a change that interrupts a helper as it saves leaves the draft on the list", async () => {
  const work = await startTypedWork();
  const owner = await work.owner("desk", undefined, cards);
  const [name, args] = write(saved);
  let turns = 0;
  let given = "";
  work.helpWith(async (tools, job, signal) => {
    given = job;
    const code = (turns += 1) === 1 ? saveFirst : "return 1;";
    await tools.invoke("codemode", { code }, { toolCallId: `turn-${turns}`, signal });
    return "Done.";
  });
  const release = work.holdAnswers();
  const steps: Step[] = [
    [name, { ...args, wait: false }],
    () => {
      // Nothing begins for a request that is over.
      void until(() => work.notes.length > 0).then(work.keepBusy());
      return ["list_plugins"];
    },
    "answers",
  ];
  await owner.say("first", "Write to Nora.", [], steps);
  const target = work.ledger.subagents.listForSession("desk")[0]!.agentId;
  await owner.say(
    "second",
    "Make it shorter.",
    [],
    [["send_input", { target, message: "Shorter.", interrupt: true }], "answers"],
  );
  expect(turns).toBe(2);
  expect(drafts(work.ledger)).toEqual([]);
  // The app has it, and has not said so yet. Without a word of it the helper saves a second one.
  const call = JSON.stringify([{ tool: "messenger__save_draft", arguments: { text: saved } }]);
  expect(given).toContain(call);
  expect(given).not.toContain("takesBack");
  release();
  await until(() => drafts(work.ledger).some((made) => "message" in made));
  const first = { kind: "task", id: "task-first", sessionId: "desk" } as const;
  expect(work.ledger.requests.of(first)[0]!.made).toEqual([draft(saved, true)] as never);
  expect(withdrawalOf(work.ledger, saved)).toEqual(cancelling(saved));
  await owner.say(
    "third",
    "Make it kinder.",
    [],
    [["send_input", { target, message: "Kinder.", interrupt: true }], "answers"],
  );
  expect(given).not.toContain(call);
  expect(given).toContain(JSON.stringify([listed(saved)]));
});

test.each(["sent", "lost"] as const)(
  "a worker is not told that its draft stands once another one has sent it (%s)",
  async (answer) => {
    const { work, owner, finish } = await typedDraft(false);
    finish();
    const target = work.ledger.subagents.listForSession("desk")[0]!.agentId;
    work.ledger.plugins.upsertInstallation({
      plugin: "messenger",
      enabled: true,
      permissionTier: "full_access",
    });
    const given: string[] = [];
    work.helpWith(async (tools, job) => {
      given.push(job);
      if (given.length === 1)
        await tools.invoke("codemode", { code: sendFirst }, { toolCallId: "send" });
      return "Done.";
    });
    if (answer === "lost") work.loseAnswers();
    const [name, args] = write("Send the draft.");
    await owner.say("other", "Send it.", [], [[name, { ...args, wait: true }], "answers"]);
    expect(work.notes).toContain(`send_message ${saved}`);
    await owner.say(
      "again",
      "Make it shorter.",
      [],
      [["send_input", { target, message: "Shorter.", interrupt: true }], "answers"],
    );
    expect(given[1]).toContain("Shorter.");
    if (answer === "sent") expect(given[1]).not.toContain(saved);
    else expect(given[1]).toContain(JSON.stringify([{ ...listed(saved), mayBeGone: true }]));
  },
);

test.each(["sent", "cancelled", "unanswered"] as const)(
  "a save that is answered only after the end of its draft takes nothing back (%s)",
  async (fate) => {
    const work = await startTypedWork();
    const owner = await work.owner("desk", undefined, cards);
    work.ledger.plugins.upsertInstallation({
      plugin: "messenger",
      enabled: true,
      permissionTier: "full_access",
    });
    const given: string[] = [];
    const { arguments: cancel } = cancelling(saved);
    const ends =
      fate === "cancelled"
        ? `await tools.messenger.confirm_draft(${JSON.stringify(cancel)});`
        : sendFirst;
    const codes = [saveFirst, ends];
    let finished = 0;
    work.helpWith(async (tools, job, signal) => {
      given.push(job);
      const code = codes[given.length - 1] ?? "return 1;";
      const cutOff = new AbortController();
      if (code === ends && fate === "unanswered")
        void until(() => work.notes.length === 2).then(() => cutOff.abort());
      await tools
        .invoke(
          "codemode",
          { code },
          {
            toolCallId: `turn-${given.length}`,
            signal: AbortSignal.any([cutOff.signal, ...(signal ? [signal] : [])]),
          },
        )
        .catch(() => undefined);
      finished += 1;
      return "Done.";
    });
    const [name, args] = write(saved);
    const answerSave = work.holdAnswers();
    await owner.say(
      "first",
      "Write to Nora.",
      [],
      [
        [name, { ...args, wait: false }],
        () => {
          void until(() => work.notes.length > 0).then(work.keepBusy());
          return ["list_plugins"];
        },
        "answers",
      ],
    );
    // The save goes on waiting. What comes next gets its answer, or waits as well.
    const answerNext = work.holdAnswers();
    if (fate !== "unanswered") answerNext();

    const target = work.ledger.subagents.listForSession("desk")[0]!.agentId;
    const goOn = (message: string): Step[] => [
      ["send_input", { target, message, interrupt: true }],
      "answers",
    ];
    await owner.say("second", "Go on with it.", [], goOn("Go on."));
    await until(() => finished === 2);
    expect(work.notes[1]).toBe(`${fate === "cancelled" ? "cancel" : "send_message"} ${saved}`);
    answerSave();
    await until(() => drafts(work.ledger).length > 0);
    // The list and the worker hear the same, and nobody gets a call that takes back what is gone.
    await owner.say("third", "Make it kinder.", [], goOn("Kinder."));
    const unclear = { ...listed(saved), mayBeGone: true };
    if (fate === "unanswered") {
      expect(given[2]).toContain(JSON.stringify([unclear]));
      expect(withdrawalOf(work.ledger, saved)).toEqual(cancelling(saved));
    } else {
      expect(given[2]).toContain("Kinder.");
      expect(given[2]).not.toContain(saved);
      expect(withdrawalOf(work.ledger, saved)).toBeUndefined();
    }
    expect(drafts(work.ledger)).toMatchObject([{ id: saved, stands: fate === "unanswered" }]);
    expect(JSON.stringify(work.exchange())).not.toContain(noCard);
    answerNext();
  },
);

test("a message that went out counts as sent, also if the ledger cannot note that", async () => {
  const { work, voice, say, ask } = await onCall();
  work.ledger.plugins.upsertInstallation({
    plugin: "messenger",
    enabled: true,
    permissionTier: "full_access",
  });
  work.ledger.database.run(
    `CREATE TRIGGER full BEFORE INSERT ON request_events WHEN NEW.type IN ('made', 'gone')
     BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`,
  );
  let result: unknown;
  work.helpWith(async (tools) => {
    result = await tools.invoke(
      "codemode",
      { code: saveFirst + sendFirst },
      { toolCallId: "work" },
    );
    return "Done.";
  });
  say("Handle my messages.");
  await ask("Handle my messages.", [write(saved), "answers"]);
  await until(() => voice.outputs.length > 0);
  expect(work.notes).toEqual([`save_draft ${saved}`, `send_message ${saved}`]);
  expect(JSON.stringify(result)).not.toContain("may or may not have been sent");
  expect(JSON.stringify(result)).not.toContain("disk is full");
});

test("a filed result changes as the card opens and closes, without a second filing", async () => {
  const { work, owner, voice, say, ask } = await onCall();
  const go = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const request = "Send Nora a thank-you.";
  say(request);
  work.helpWith(async (tools) => {
    await tools.invoke("codemode", { code: saveFirst }, { toolCallId: "save" });
    await tools.invoke(
      "report_result",
      { outcome: "answered", decision: saved, reference: "saved a draft" },
      { toolCallId: "file", sources: [] },
    );
    // The call refreshes the filed result before the next tool is used.
    work.runtime.workerResultsChanged("desk");
    await go.promise;
    await tools.invoke("codemode", { code: sendFirst }, { toolCallId: "send" });
    await finish.promise;
    return "Finished.";
  });
  const latest = () =>
    voice.backgrounds.findLast(({ brief }) => brief.includes("saved a draft"))?.brief;
  try {
    await ask(request, [write(saved), "answers"]);
    await until(latest);
    expect(latest()).toContain(noCard);
    go.resolve();
    const card = await owner.card();
    await until(() => latest()?.includes("The send card for draft 1 is open."));
    expect(latest()).not.toContain(noCard);
    owner.approve(card, "deny");
    await until(() => latest()?.includes("declined"));
    expect(latest()).not.toContain("The send card for draft 1 is open.");
    expect(latest()).not.toContain(noCard);
    expect(work.notes).toEqual([`save_draft ${saved}`]);
    // It was not sent, so it is still in the app.
    expect(drafts(work.ledger)).toMatchObject([{ id: saved, stands: true }]);
  } finally {
    go.resolve();
    finish.resolve();
  }
});

/** Save during the request, then file after its reply, so the report goes through the feed. */
async function typedDraft(away = false, send?: Promise<void>) {
  const work = await startTypedWork(
    {
      judgeJob: async () => ({ told: !away, stands: "needs_decision" }),
      jobAlertTiming: { startDelayMs: 0, seenWaitMs: 0 },
    },
    { isOn: true },
  );
  const owner = await work.owner("desk", undefined, cards);
  const savedIt = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const filed = Promise.withResolvers<void>();
  work.helpWith(async (tools) => {
    await tools.invoke("codemode", { code: saveFirst }, { toolCallId: "save" });
    savedIt.resolve();
    await finish.promise;
    await tools.invoke(
      "report_result",
      { outcome: "answered", decision: "Pending approval.", reference: saved, uncertain: question },
      { toolCallId: "file", sources: [] },
    );
    filed.resolve();
    if (send) {
      await send;
      await tools.invoke("codemode", { code: sendFirst }, { toolCallId: "send" });
    }
    return "Finished.";
  });
  const [name, args] = write(saved);
  await owner.say(
    "start",
    "Thank Nora for the samples.",
    [],
    [
      [name, { ...args, wait: false }],
      () => {
        void savedIt.promise.then(work.keepBusy());
        return ["list_plugins"];
      },
      "answers",
    ],
  );
  expect(work.notes).toEqual(["save_draft " + saved]);
  const thread = "desk/" + work.ledger.operatorGeneration("desk", "chat")!.threadGeneration;
  const told = () => new WorkerResultStore(work.ledger.database).told(thread)[0];
  return { work, owner, finish: finish.resolve, filed: filed.promise, told, thread };
}

test("a worker stopped right after a save is told of the draft with the next words for it", async () => {
  const { work, owner, finish } = await typedDraft(false);
  finish();
  const target = work.ledger.subagents.listForSession("desk")[0]!.agentId;
  const given: string[] = [];
  const saving = Promise.withResolvers<void>();
  work.helpWith(async (tools, job, signal) => {
    given.push(job);
    if (given.length > 1) return "Done.";
    await tools.invoke("codemode", { code: saveSecond }, { toolCallId: "second" });
    saving.resolve();
    // It is stopped before it has read what the plugin answered.
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    return "Never said.";
  });
  const words = (message: string, wait: boolean): Step => [
    "send_input",
    { target, message, interrupt: true, wait },
  ];
  await owner.say(
    "other",
    "Use the other words.",
    [],
    [
      words("Use the other words.", false),
      () => {
        void saving.promise.then(work.keepBusy());
        return ["list_plugins"];
      },
      words("Make it Friday.", true),
      "answers",
    ],
  );
  expect(given.at(-1)).toContain("Make it Friday.");
  for (const text of [saved, offered]) expect(given.at(-1)).toContain(JSON.stringify(listed(text)));
});

test("typed chat gets changes to a filed draft as the card opens and closes", async () => {
  const send = Promise.withResolvers<void>();
  const { work, owner, finish, filed, told } = await typedDraft(false, send.promise);
  finish();
  try {
    await filed;
    const [first] = await owner.say("saved", "What have you written?", [], ["answers"]);
    expect(first!.text).toContain("BEGIN WORKER RESULTS");
    expect(first!.text).toContain(question);
    expect(first!.text).toContain(noCard);
    const before = told()!;
    expect(before.text).toContain(noCard);
    send.resolve();
    const card = await owner.card();
    await owner.say("open", "Can I see it yet?", [], ["answers"]);
    const opened = told()!;
    expect(opened.text).toContain("The send card for draft 1 is open.");
    expect(opened.text).not.toContain(noCard);
    expect(opened.version).not.toBe(before.version);
    expect(opened.reportVersion).toBe(before.reportVersion);
    owner.approve(card, "deny");
    await until(() => work.ledger.subagents.listForSession("desk")[0]?.status === "completed");
    await owner.say("closed", "Did that go?", [], ["answers"]);
    const closed = told()!;
    expect(closed.version).not.toBe(opened.version);
    expect(closed.text).toContain("declined");
    expect(closed.text).not.toContain("The send card for draft 1 is open.");
    expect(work.notes).toEqual(["save_draft " + saved]);
  } finally {
    send.resolve();
  }
});

test("a writing turn gets the draft fact with the worker's question, also on the other thread", async () => {
  const { work, owner, finish, thread, told } = await typedDraft(true);
  owner.socket.close();
  await until(() => !work.runtime.appConnected("desk"));
  work.follow([["write_to_owner", { message: saved + " " + question, covers: ["task-start"] }]]);
  finish();
  const post = () =>
    work.ledger.replay("desk", 0).events.find((e) => e.eventId.startsWith("own-post:"));
  await until(post);
  expect(post()?.payload).toMatchObject({ text: saved + " " + question });
  const writing = work.requests.find(({ tools }) => tools.includes("write_to_owner"))!.text;
  expect(writing).toContain("BEGIN ENDED WORK");
  expect(writing).toContain(question);
  expect(writing).toContain(noCard);
  const other = new WorkerResultStore(work.ledger.database).forOtherThread.told(thread)[0]!;
  expect(other.text).toContain(noCard);
  expect(told()).toBeUndefined();
  const desk = await work.owner("desk", undefined, cards);
  await desk.say("again", "What did you write?", [], ["answers"]);
  expect(told()?.version).toBe(other.version);
});

for (const state of ["saved", "open"] as const) {
  test(`a restart drops the live ${state} label without inventing a card or sending`, async () => {
    const { work, owner, finish, told } = await typedDraft(
      false,
      state === "open" ? Promise.resolve() : undefined,
    );
    finish();
    if (state === "open") await owner.card();
    else await until(() => work.ledger.subagents.listForSession("desk")[0]?.status === "completed");
    await owner.say("before", "What have you written?", [], ["answers"]);
    expect(told()?.text).toContain(
      state === "open" ? "The send card for draft 1 is open." : noCard,
    );
    const previous = told()!.version;
    await work.kill();
    const again = await work.owner("desk", undefined, cards);
    const [next] = await again.say("again", "Where is that draft?", [], ["answers"]);
    expect(next!.text).toContain("BEGIN WORKER RESULTS");
    expect(told()?.version).not.toBe(previous);
    expect(told()?.text).toContain(question);
    expect(told()?.text).not.toContain(noCard);
    expect(told()?.text).not.toContain("The send card for draft 1 is open.");
    expect(work.notes).toEqual(["save_draft " + saved]);
  });
}

for (const why of ["stale", "too long"] as const) {
  test(`a draft stays saved when review fails before asking (${why})`, async () => {
    const work = await startTypedWork({}, { isOn: true });
    const owner = await work.owner("desk", undefined, cards);
    let result: unknown;
    work.helpWith(async (tools) => {
      const text = why === "too long" ? '"a".repeat(200001)' : JSON.stringify(saved);
      const proof = why === "stale" ? "old" : "v1";
      result = await tools.invoke(
        "codemode",
        {
          code: `
            const text = ${text};
            await tools.messenger.save_draft({ text });
            await tools.messenger.send_message({ text, proof: "${proof}" });
          `,
        },
        { toolCallId: "review" },
      );
      await tools.invoke(
        "report_result",
        { outcome: "answered", decision: "Could not send", reference: "review" },
        { toolCallId: "file", sources: [] },
      );
      return "Could not send.";
    });
    const requests = await owner.say(
      "try",
      "Send a thank-you to Nora.",
      [],
      [write(saved), "answers"],
    );
    expect(JSON.stringify(result)).toContain(
      why === "stale" ? "changed since it was last read" : "too long to show",
    );
    expect(JSON.stringify(result)).toContain(noCard);
    expect(requests.at(-1)!.text).toContain(noCard);
    const [check] = await owner.say("check", "What happened?", [], ["answers"]);
    expect(check!.text).not.toContain("BEGIN WORKER RESULTS");
    expect(work.notes.map((note) => note.split(" ")[0])).toEqual(["save_draft"]);
  });
}

function saveForOwner(work: Awaited<ReturnType<typeof startTypedWork>>, file = true) {
  work.helpWith(async (tools) => {
    await tools.invoke("codemode", { code: saveFirst }, { toolCallId: "save" });
    if (file) {
      await tools.invoke(
        "report_result",
        {
          outcome: "answered",
          decision: "Pending approval. " + saved,
          reference: "saved draft",
          uncertain: question,
        },
        { toolCallId: "file", sources: [] },
      );
    }
    return question;
  });
}

test("opening the send card updates a call without following the answered question again", async () => {
  const { work, owner, voice, followed, say, ask } = await onCall();
  const request = "Write Nora a thank-you and show me.";
  saveForOwner(work);
  say(request);
  await ask(request, [write(saved), { says: saved + " " + question }]);
  await until(() => voice.outputs.length > 0);
  const target = work.ledger.subagents.listForSession("desk")[0]!.agentId;
  say(saved + " " + question, "assistant");
  expect(followed.filter((text) => text.includes(question))).toEqual([]);
  work.helpWith(async (tools) => {
    await tools.invoke("codemode", { code: sendFirst }, { toolCallId: "send" });
    return "Finished.";
  });
  say("Yes, send it.");
  await ask("Yes, send it.", [["send_input", { target, message: "Send the draft." }], "answers"]);
  const card = await owner.card();
  try {
    await until(() =>
      voice.backgrounds.some(({ brief }) => brief.includes("The send card for draft 1 is open.")),
    );
    expect(followed.filter((text) => text.includes(question))).toEqual([]);
  } finally {
    owner.approve(card, "deny");
  }
});

for (const file of [true, false]) {
  test(`restarting with a pending job alert preserves the original telling (filed: ${file})`, async () => {
    const work = await startTypedWork({
      judgeJob: async () => ({ told: false, stands: "needs_decision" }),
      jobAlertTiming: { startDelayMs: 0, seenWaitMs: 120_000 },
    });
    const owner = await work.owner("desk", undefined, cards);
    saveForOwner(work, file);
    await owner.say(
      "request",
      "Write Nora a thank-you and show me.",
      [],
      [write(saved), { says: saved + " " + question }],
    );
    const tracked = () =>
      work.ledger.database.query("SELECT 1 FROM job_alerts WHERE task_id='task-request'").get();
    const recorded = () =>
      work.ledger.database
        .query<{ told_at: string | null }, []>("SELECT told_at FROM brain_worker_runs LIMIT 1")
        .get()?.told_at;
    expect(tracked()).toBeTruthy();
    const first = recorded();
    if (!first) throw new Error("The Brain never received the worker’s result");
    work.follow([["write_to_owner", { message: "Again", covers: ["task-request"] }]]);
    await work.kill();
    await until(() => !tracked());
    const store = new WorkerResultStore(work.ledger.database);
    const [item] = store.told("desk/1");
    expect(item?.isHidden).toBeUndefined();
    expect(recorded()).toBe(first);
    expect(store.toldAt(store.list("desk", 1)[0]!)).toBe(first);
    expect(work.requests.filter(({ tools }) => tools.includes("write_to_owner"))).toHaveLength(0);
    expect(
      work.ledger.replay("desk", 0).events.filter(({ eventId }) => eventId.startsWith("own-post:")),
    ).toHaveLength(0);
  });
}

for (const decision of ["deny", "approve"] as const) {
  test(`the saved label follows the answer to a cancellation card (${decision})`, async () => {
    const work = await startTypedWork();
    const owner = await work.owner("desk", undefined, cards);
    saveForOwner(work);
    await owner.say("draft", "Save a draft.", [], [write(saved), "answers"]);
    const target = work.ledger.subagents.listForSession("desk")[0]!.agentId;
    work.ledger.plugins.upsertInstallation({
      plugin: "messenger",
      enabled: true,
      permissionTier: "ask",
    });
    work.helpWith(async (tools) => {
      await tools.invoke(
        "codemode",
        {
          code: `await tools.messenger.confirm_draft({text:${JSON.stringify(saved)},proof:"v1",decision:"cancel"});`,
        },
        { toolCallId: "cancel" },
      );
      return "Finished.";
    });
    const answer = owner.say(
      "cancel",
      "Discard it.",
      [],
      [["send_input", { target, message: "Cancel this draft." }], "answers"],
    );
    owner.approve(await owner.card(), decision);
    await answer;
    const store = new WorkerResultStore(work.ledger.database);
    const [item] = store.told("desk/1");
    expect(item?.text.includes(noCard)).toBe(decision === "deny");
    expect(work.notes).toEqual([
      "save_draft " + saved,
      ...(decision === "approve" ? ["cancel " + saved] : []),
    ]);
  });
}

test("startup keeps an unfiled worker's telling visible after the live draft is gone", async () => {
  const work = await startTypedWork();
  const owner = await work.owner("desk", undefined, cards);
  saveForOwner(work, false);
  await owner.say("request", "Save a draft.", [], [write(saved), "answers"]);
  const row = () =>
    work.ledger.database
      .query<{ told_at: string; told_json: string }, []>(
        "SELECT told_at, told_json FROM brain_worker_runs LIMIT 1",
      )
      .get()!;
  const before = row();
  expect(before.told_json).toContain(noCard);
  // A fresh store runs the same startup privacy check without a live plugin worker.
  const store = new WorkerResultStore(work.ledger.database);
  const [item] = store.told("desk/1");
  expect(item?.isHidden).toBeUndefined();
  expect(row().told_at).toBe(before.told_at);
  expect(store.toldAt(store.list("desk", 1)[0]!)).toBe(before.told_at);
});

test("each start puts on the list of requests what is missing there", async () => {
  const work = await startTypedWork();
  const owner = await work.owner("desk", undefined, cards);
  await owner.say("ask", "What is new?", [], ["answers"]);
  const entries = () =>
    work.ledger.requests.of({ kind: "task", id: "task-ask", sessionId: "desk" });
  expect(entries()).toMatchObject([{ state: "done" }]);
  await work.restart(() => work.ledger.database.run("DELETE FROM requests"));
  expect(entries()).toMatchObject([{ state: "done", turns: ["accepted:ask"] }]);
});
