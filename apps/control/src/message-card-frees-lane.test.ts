/**
 * The approval card of a message outlasts the request that asked for it. Others go on meanwhile,
 * and what comes of the card reaches the owner by itself. On the real daemon with scripted models.
 */
import { describe, expect, onTestFinished, setSystemTime, spyOn, test } from "bun:test";
import { loadBundledPersonas } from "@overseer/personas";
import { type PluginMcpApproval, PURCHASE_CARD_TOOL } from "@overseer/protocol";
import { HeldByWork, type JobJudge } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { outcomes, reset, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import { MAC, note as noting, session } from "./chat-lane-fixture.ts";
import { addDiagnosticSink } from "./diagnostic-note.ts";
import type { Realtime } from "./outbound-errand-fixture.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { recordSources } from "./source-labels.ts";
import { type Call, send, type Step, waitsAgain, write } from "./typed-work-fixture.ts";
import { answerId } from "./worker-results.ts";

useBrainDaemon();

type Followed = Parameters<NonNullable<Realtime["followResult"]>>[1];
type Note = Parameters<NonNullable<Realtime["noteWatch"]>>[0];
type Nudge = Parameters<NonNullable<Realtime["enqueueIdleNudge"]>>[0];

const STAYS = "The card stays up after your answer";
const UNSENT = "The message to Nora was not sent, because you had not approved it yet.";

/** The owner's app and calls, and what each of them is given. */
async function at(options: Parameters<typeof session>[0] = {}) {
  const followed: Followed[] = [];
  const notes: Note[] = [];
  const realtime = Object.assign(new FakePhoneRealtime(), {
    noteWatch: (given: Note) => notes.push(given) > 0,
    followResult: (_call: object, result: Followed) => void followed.push(result),
  });
  const all = await session({
    realtime,
    judgeJob: async () => ({ told: false, stands: "done" }),
    jobAlertTiming: { seenWaitMs: 60, startDelayMs: 0 },
    ...options,
  });
  const { work } = all;
  const desk = await all.owner();
  const isOver = (id: string) => until(() => work.state(id) === "completed");
  let queued = 0;
  addDiagnosticSink({
    record: (type) => void (queued += Number(type === "approval.queued")),
    protect: () => {},
  });
  return {
    ...all,
    desk,
    notes,
    followed,
    isOver,
    queued: () => queued,
    /** Types this while the model follows `steps`, and does not wait for the end. */
    type(id: string, words: string, steps: Step[] = []) {
      work.follow(steps);
      desk.socket.send({ ...task(MAC, desk.socket.epoch, id, words), source: "desktop" });
    },
    /** Says this on the call that is up, while the model follows `steps`. */
    async say(id: string, instruction: string, steps: Step[] = []) {
      work.follow(steps);
      await work.runtime.handleOpenAiFunctionCall({
        voiceSessionId: MAC,
        providerSessionId: `rtc_${MAC}`,
        providerCallId: id,
        name: "delegate_to_operator",
        instruction,
      });
    },
    outputs: () =>
      realtime.outputs.map(({ output }) => output as { status?: string; what?: string }),
    /** What waits for the owner outside of a call. */
    inbox: () =>
      work.ledger.phoneErrands
        .listInboxItems({ kind: "job_result" })
        .map(({ title, summary }) => `${title}: ${summary}`),
    sent: () => work.notes.filter((note) => note.startsWith("send_message")),
    ends: () => outcomes(work.ledger, MAC).length,
  };
}

/** A message to Nora waits on its card, and the request for it is over. */
async function cardIsUp(options: Parameters<typeof session>[0] = {}) {
  const c = await at(options);
  c.type("nora", "Tell Nora about eight", [write("See you at eight"), { says: "It waits." }]);
  const card = await c.desk.card();
  await c.isOver("nora");
  return { ...c, card };
}

test.each(["typed", "said"])("a request that is %s starts while the card waits", async (how) => {
  const c = await cardIsUp();
  // She was told that she can answer, and what follows only if she waits.
  expect(c.work.requests.at(-1)!.text).toContain(STAYS);
  if (how === "typed") {
    c.type("ferns", "Do the ferns need water?", [{ says: "They do." }]);
    await c.isOver("ferns");
  } else {
    const { hangUp } = await c.begin();
    await c.say("ferns", "Do the ferns need water?", [{ says: "They do." }]);
    await until(() => c.ends() === 2);
    expect(c.outputs().map(({ status }) => status)).toEqual(["completed"]);
    await hangUp();
  }
  expect(c.sent()).toEqual([]);
  (await c.owner()).approve(c.card);
  await until(() => c.sent().length === 1);
});

test("what follows the message is done once, after the tap", async () => {
  const c = await at();
  c.type("both", "Tell Nora about eight, then note the ferns", [
    write("See you at eight"),
    waitsAgain,
    ["spawn_agent", { task_name: "Ferns", message: "Note Ferns", plugins: ["messenger"] }],
  ]);
  const card = await c.desk.card();
  await until(() => c.work.requests.length === 2);
  await Bun.sleep(500);
  expect([c.work.state("both"), c.work.notes]).toEqual(["active", []]);
  c.desk.approve(card);
  await c.isOver("both");
  expect(c.work.notes.map((note) => note.split(" ")[0])).toEqual(["send_message", "remember"]);
});

const finds = (what: string): Step => [
  "spawn_agent",
  { task_name: what, message: `Find the ${what}`, plugins: ["messenger"], wait: false },
];
/** Waits for the message, and for these of the others. */
const waitsWith =
  (...others: number[]) =>
  (request: string): Call => {
    const ids = [...request.matchAll(/agentId[\\": ]+(ag_\w+)/gu)].map(([, id]) => id);
    const [ferry, tide, nora] = new Set(ids);
    return ["wait_agent", { targets: [nora, ...others.map((other) => [ferry, tide][other])] }];
  };

test("a wait that ends with another worker says again that the message has no answer", async () => {
  const c = await at();
  const found = { ferry: Promise.withResolvers<void>(), tide: Promise.withResolvers<void>() };
  c.work.helpWith(async (tools, given) => {
    const what = given.startsWith("Find the ferry") ? "ferry" : "tide";
    if (given.startsWith("Find")) {
      await found[what].promise;
      return `The ${what} is at nine.`;
    }
    const message = JSON.stringify({ text: "See you at eight", proof: "v1" });
    const code = `return await tools.messenger.send_message(${message});`;
    await tools.invoke("codemode", { code }, { toolCallId: "send" });
    return "Reported.";
  });
  onTestFinished(() => Object.values(found).forEach(({ resolve }) => resolve()));
  c.type("all", "Tell Nora about eight and find ferry and tide, then note the ferns", [
    finds("ferry"),
    finds("tide"),
    write("See you at eight"),
    waitsWith(0),
    waitsWith(1),
    waitsWith(),
    { says: "All done." },
  ]);
  const card = await c.desk.card();
  await until(() => c.work.requests.length === 4);
  // What the last tool call returned, and nothing from before it.
  const last = () => {
    const { text } = c.work.requests.at(-1)!;
    return text.slice(text.lastIndexOf('"role":"tool'));
  };
  for (const [index, what] of (["ferry", "tide"] as const).entries()) {
    found[what].resolve();
    await until(() => c.work.requests.length === 5 + index);
    expect(last()).toContain(`The ${what} is at nine.`);
    expect(last()).toContain(STAYS);
    expect(last()).toContain("your answer ends this request");
  }
  await Bun.sleep(500);
  expect([c.work.requests.length, c.work.state("all"), c.sent()]).toEqual([6, "active", []]);
  c.desk.approve(card);
  await c.isOver("all");
  expect(last()).not.toContain(STAYS);
  expect(c.sent()).toHaveLength(1);
});

/** What she is given to write to the owner about by herself. */
const toTell = (c: Awaited<ReturnType<typeof at>>) =>
  c.work.requests
    .filter(({ tools }) => tools.includes("write_to_owner"))
    .map(({ text }) => text.slice(text.lastIndexOf("BEGIN ENDED WORK")))
    .at(-1) ?? "";
/** She writes nothing, because they would know all of it. */
const takesForKnown: Step = (request) => [
  "write_to_owner",
  { already_known: [...request.matchAll(/\\"id\\":\\"(task-[^\\]+)\\"/gu)].map(([, id]) => id!) },
];
/** The same on a call, which is still up. */
async function onCall(message = "See you at eight") {
  const c = await at();
  await c.begin();
  await c.say("nora", "Tell Nora about eight", [write(message), { says: "It waits." }]);
  const desk = await c.owner();
  const card = await desk.card();
  await until(() => c.ends() === 1);
  return { ...c, desk, card, briefs: () => c.notes.map(({ brief }) => brief) };
}

/** A second message is to go out as well, and waits until the owner has answered the first card. */
async function twoCards() {
  const c = await cardIsUp();
  c.type("tulips", "Tell Nora about the tulips", [
    write("The tulips bloom"),
    { says: "It waits too." },
  ]);
  await c.isOver("tulips");
  await until(() => c.queued() === 1);
  expect((await c.desk.card()).approvalId).toBe(c.card.approvalId);
  return c;
}

describe("once the request has its answer", () => {
  test.each([
    ["approve", ["send_message See you at eight"], "and approved it there"],
    ["deny", [], "and declined it"],
  ] as const)(
    "the owner's %s in the chat counts once, and they are told",
    async (tap, sent, told) => {
      const c = await cardIsUp();
      c.desk.approve(c.card, tap);
      await until(() => c.helpers()[0]!.status === "completed");
      c.desk.approve(c.card, tap === "approve" ? "deny" : "approve");
      await until(() => c.desk.socket.errors.length === 1);
      c.desk.socket.close();
      await until(() => toTell(c).includes(told));
      expect(c.sent()).toEqual([...sent]);
    },
  );

  test.each([
    ["approve", 1, "What it said comes by itself, on this call or in the chat"],
    ["deny", 0, "declined"],
  ] as const)("the owner's %s on a call counts once, and she hears it", async (tap, sent, told) => {
    const c = await onCall();
    c.desk.approve(c.card, tap);
    await until(() => c.briefs().at(-1)!.includes(told));
    await until(() => c.helpers()[0]!.status === "completed");
    expect(c.sent()).toHaveLength(sent);
  });

  test("a stop on a call takes the card away, and a tap after that sends nothing", async () => {
    const c = await onCall();
    await c.runtime.handleOpenAiFunctionCall({
      voiceSessionId: MAC,
      providerSessionId: `rtc_${MAC}`,
      providerCallId: "stop",
      name: "cancel_operator_task",
      taskId: c.runtime.openWork(MAC)!.find(({ by }) => by === "helper")!.job!.id,
    });
    expect(c.outputs().at(-1)).toMatchObject({ status: "stopped", what: "Write to Nora" });
    expect(c.briefs().at(-1)).toContain("Nothing was sent through this card");
    c.desk.approve(c.card);
    await until(() => c.desk.socket.errors.length === 1);
    expect([c.sent(), c.helpers()]).toMatchObject([[], [{ status: "cancelled" }]]);
  });

  test("a second card comes up after the first is answered, each for its own message", async () => {
    const c = await twoCards();
    c.desk.approve(c.card, "deny");
    c.desk.approve(await c.desk.card(c.card));
    await until(() => c.sent().length === 1);
    expect(c.sent()).toEqual(["send_message The tulips bloom"]);
  });

  test("a second card has its whole time from when it is shown", async () => {
    const c = await twoCards();
    onTestFinished(() => void setSystemTime());
    // Longer than a card stays open. The first has waited that long, the second was not up yet.
    setSystemTime(new Date(Date.now() + 1.1 * 60 * 60_000));
    const second = await c.desk.card(c.card);
    c.desk.approve(second);
    await until(() => c.sent().length === 1);
    expect(c.sent()).toEqual(["send_message The tulips bloom"]);
  });

  test.each(["restart", "kill"] as const)(
    "a %s leaves the first card up, and they are told that nobody asked about the second",
    async (how) => {
      const c = await twoCards();
      await c.work[how]();
      await until(() => c.inbox().some((item) => item.includes(UNSENT)));
      expect(toTell(c)).toContain("the owner was not asked about the message");
      const desk = await c.owner();
      expect((await desk.card()).approvalId).toBe(c.card.approvalId);
      desk.approve(c.card, "deny");
      await until(() => c.work.runtime.openWork(MAC)!.length === 0);
      expect(c.inbox().filter((item) => item.includes(UNSENT))).toHaveLength(1);
      expect(c.sent()).toEqual([]);
    },
  );

  test("a kill between the tap and the answer of the messenger sends nothing again", async () => {
    const c = await cardIsUp();
    const answer = c.work.holdAnswers();
    c.desk.approve(c.card);
    await until(() => c.sent().length === 1);
    const killed = c.work.kill();
    answer();
    await killed;
    await until(() =>
      c.inbox().some((item) => item.includes("Nobody knows whether the message to Nora was sent.")),
    );
    expect(toTell(c)).toContain("nobody knows whether it went through");
    expect(c.sent()).toHaveLength(1);
  });

  test("a kill while the daemon waits for that answer to stop sends nothing again either", async () => {
    const c = await cardIsUp();
    const answer = c.work.holdAnswers();
    c.desk.approve(c.card);
    await until(() => c.sent().length === 1);
    using stopsWorkers = spyOn(BrainSubagentCoordinator.prototype, "close");
    let hasStopped = false;
    const stopped = c.work.runtime.close().then(() => void (hasStopped = true));
    await until(() => stopsWorkers.mock.calls.length > 0);
    const left = c.ledger.database.serialize();
    expect(hasStopped).toBe(false);
    // This daemon still hears the answer. What the kill left behind does not have it.
    answer();
    await stopped;
    await c.work.kill(left);
    await until(() =>
      c.inbox().some((item) => item.includes("Nobody knows whether the message to Nora was sent.")),
    );
    expect(toTell(c)).toContain("nobody knows whether it went through");
    expect(c.sent()).toHaveLength(1);
  });

  test("a Reset ends both, and nothing of them is told or sent after it", async () => {
    const c = await twoCards();
    const before = c.ledger.operatorGeneration(MAC)!.threadGeneration;
    c.desk.socket.send(reset(MAC, c.desk.socket.epoch, "reset", 1));
    await until(() => c.ledger.operatorGeneration(MAC)!.threadGeneration > before);
    await until(() => c.helpers().every(({ status }) => status === "closed"));
    c.desk.approve(c.card);
    await until(() => c.desk.socket.errors.length === 1);
    expect([c.sent(), toTell(c)]).toEqual([[], ""]);
  });
});

describe("on the call that asked for it, the request is settled as its card was", () => {
  type OnCall = Awaited<ReturnType<typeof onCall>>;
  const DECLINED = "The message to Nora was not sent, because you declined it.";
  const SENT = "The message to Nora was accepted for sending.";
  const stands = (c: Pick<OnCall, "runtime">) => c.runtime.finishedWork(MAC, `rtc_${MAC}`);
  const before = { state: "settled", result: "It waits.", hasMoved: true };

  test.each([
    ["declined", DECLINED],
    ["sent", SENT],
    ["declined after its hour", DECLINED],
    ["refused", expect.stringContaining("error")],
    ["lost", expect.stringContaining("Nobody knows")],
  ])("a message that was %s", async (what, saved) => {
    const c = await onCall(what === "refused" ? "Refused by the messenger" : undefined);
    expect(stands(c)).toEqual([]);
    if (what === "lost") c.work.loseAnswers();
    if (what.endsWith("its hour")) {
      onTestFinished(() => void setSystemTime());
      setSystemTime(new Date(Date.now() + 1.1 * 60 * 60_000));
      // Her helper stepped back from it. The card is still up.
      await until(() => c.work.runtime.openWork(MAC)!.every(({ by }) => by !== "helper"));
      expect(stands(c)).toEqual([]);
    }
    c.desk.approve(c.card, what.startsWith("declined") ? "deny" : "approve");
    await until(() => stands(c).length === 1);
    expect(stands(c)).toMatchObject([{ what: "Tell Nora about eight", saved, ...before }]);
  });

  test.each([
    ["deny", "was not carried out, because you declined it", []],
    ["approve", "was carried out", ["click Join"]],
  ] as const)("what an app was to do, after their %s", async (tap, outcome, did) => {
    const c = await at();
    await c.begin();
    c.work.helpWith(async (tools) => {
      const code = `return await tools.messenger.click({ text: "Join" });`;
      await tools.invoke("codemode", { code }, { toolCallId: "click" }).catch(() => {});
      return "Reported.";
    });
    await c.say("join", "Join the ferns club", [
      ["spawn_agent", { task_name: "Join", message: "Join", plugins: ["messenger"], wait: false }],
      { says: "It waits." },
    ]);
    const desk = await c.owner();
    const card = await desk.card();
    await until(() => c.ends() === 1);
    expect(stands(c)).toEqual([]);
    desk.approve(card, tap);
    await until(() => stands(c).length === 1);
    const saved = `The "messenger" action "click" ${outcome}.`;
    expect(stands(c)).toMatchObject([{ what: "Join the ferns club", saved, ...before }]);
    expect(c.work.notes).toEqual([...did]);
  });

  test("another one that goes out after it is told after it", async () => {
    const c = await at();
    await c.begin();
    c.work.helpWith(async (tools) => {
      for (const text of ["See you at eight", "See you at nine"]) {
        const code = `return await tools.messenger.send_message(${JSON.stringify({ text, proof: "v1" })});`;
        await tools.invoke("codemode", { code }, { toolCallId: text }).catch(() => {});
      }
      return "Reported.";
    });
    await c.say("nora", "Tell Nora about eight", [
      write("See you at eight"),
      { says: "It waits." },
    ]);
    const desk = await c.owner();
    const card = await desk.card();
    await until(() => c.ends() === 1);
    desk.approve(card, "deny");
    desk.approve(await desk.card(card));
    await until(() => stands(c).length === 1);
    expect(stands(c)).toMatchObject([{ saved: `${DECLINED}\n${SENT}`, ...before }]);
  });

  test("an answer that was written after the tap has it, and is not from before", async () => {
    const c = await at();
    await c.begin();
    await c.say("nora", "Tell Nora about eight", [
      write("See you at eight"),
      waitsAgain,
      { says: "You declined it, so I left it." },
    ]);
    const desk = await c.owner();
    desk.approve(await desk.card(), "deny");
    await until(() => stands(c).length === 1);
    const [work] = stands(c);
    expect(work).toMatchObject({ saved: DECLINED, result: "You declined it, so I left it." });
    expect(work).not.toHaveProperty("hasMoved");
  });
});

test.each([
  { outcome: "answered", decision: "Ana comes on Friday", reference: "Ana's note" },
  {
    outcome: "unknown",
    decision: "The note does not say when Ana comes",
    uncertain: "Arrival day",
  },
  { outcome: "empty", decision: "There is no note from Ana" },
  { outcome: "cancelled", decision: "No answer was requested" },
])("a message card does not repeat a read that ended as $outcome", async (result) => {
  const c = await at({ jobAlertTiming: { seenWaitMs: 0, startDelayMs: 0 } });
  const { coordinator, ledger } = c.work;
  ledger.setOwnWriting(ledger.ownWriting().revision, false);
  onTestFinished(() => void setSystemTime());
  setSystemTime(Date.now());
  let reads = 0;
  const cancelled = result.outcome === "cancelled";
  const progress = {
    outcome: "unknown",
    decision: "The notes are still loading",
    uncertain: "Ana's message",
    lookAgain: {
      about: "Ana's note",
      question: "Find Ana's note",
      afterSeconds: 60,
      withinSeconds: 600,
    },
  };
  c.work.helpWith(async (tools, given) => {
    if (!given.startsWith("Write ")) {
      reads++;
      await tools.invoke("report_result", result, { toolCallId: "found", sources: [] });
      return "Filed.";
    }
    await tools.invoke("report_result", progress, { toolCallId: "waiting", sources: [] });
    const message = JSON.stringify({ text: "See you at eight", proof: "v1" });
    const code = `return await tools.messenger.send_message(${message});`;
    await tools.invoke("codemode", { code }, { toolCallId: "send" });
    await tools.invoke(
      "report_result",
      { ...progress, decision: "Nora has been told." },
      { toolCallId: "sent", sources: [] },
    );
    return "Filed.";
  });
  c.type("nora", "Tell Nora about eight and find Ana's note", [
    write("See you at eight"),
    { says: "I'm still looking. The message to Nora waits for you." },
  ]);
  const card = await c.desk.card();
  await c.isOver("nora");
  const pending = () => coordinator.results.pendingLookups();
  const [first] = pending();
  const wake = async () => {
    setSystemTime(pending()[0]!.due);
    coordinator.resumeLookups();
    await until(() => pending().length === 0);
    setSystemTime(Date.now() + 1);
  };
  const told = () => c.inbox().filter((item) => item.includes(result.decision));
  if (cancelled) await coordinator.stop(first!.agentId, (id) => id === MAC)!.done;
  else {
    await wake();
    await until(() => told().length > 0);
  }
  c.desk.approve(card);
  await until(() => ledger.subagents.get(first!.parent)?.status === "completed");
  if (pending().length) await wake();
  expect(c.sent()).toEqual(["send_message See you at eight"]);
  expect(reads).toBe(cancelled ? 0 : 1);
  expect(told()).toHaveLength(cancelled ? 0 : 1);
  expect(
    coordinator.results
      .list(MAC, ledger.currentGenerations(MAC))
      .find((r) => r.handle === first!.parent)?.lookupHandles,
  ).toEqual([first!.agentId]);
});

test("one worker for both files what it found before the message, and again after it", async () => {
  const c = await at();
  c.work.helpWith(async (tools) => {
    const file = (decision: string, toolCallId: string) =>
      tools.invoke(
        "report_result",
        { outcome: "answered", decision, reference: "Menu, page 2" },
        { toolCallId },
      );
    await file("The kitchen closes at ten.", "found");
    const message = JSON.stringify({ text: "The kitchen closes at ten", proof: "v1" });
    const code = `return await tools.messenger.send_message(${message});`;
    await tools.invoke("codemode", { code }, { toolCallId: "send" });
    await file("The kitchen closes at ten. Nora has been told.", "sent");
    return "Filed.";
  });
  await c.begin();
  await c.say("kitchen", "Find out when the kitchen closes and tell Nora", [
    write("The kitchen closes at ten"),
    { says: "At ten. The message to Nora waits for you." },
  ]);
  const desk = await c.owner();
  const card = await desk.card();
  await until(() => c.ends() === 1);
  // The answer had it, although the message is not out yet.
  expect(c.work.requests.at(-1)!.text).toContain("The kitchen closes at ten.");
  expect([c.sent(), c.followed.map(({ about }) => about)]).toEqual([
    [],
    [expect.stringContaining("Not sent yet")],
  ]);
  desk.approve(card);
  await until(() => c.followed.some(({ about }) => about.includes("Nora has been told")));
  expect(c.sent()).toHaveLength(1);
});

test("after a restart the card is still up, and they hear of the message once it is sent", async () => {
  const c = await at();
  c.work.helpWith(async (tools) => {
    const found = { outcome: "answered", decision: "It closes at ten.", reference: "Menu, page 2" };
    await tools.invoke("report_result", found, { toolCallId: "found" });
    const message = JSON.stringify({ text: "The kitchen closes at ten", proof: "v1" });
    const code = `return await tools.messenger.send_message(${message});`;
    await tools.invoke("codemode", { code }, { toolCallId: "send" });
    return "Filed.";
  });
  c.type("kitchen", "Find out when the kitchen closes and tell Nora", [
    write("The kitchen closes at ten"),
    { says: "At ten. The message to Nora waits for you." },
  ]);
  const { approvalId } = await c.desk.card();
  await c.isOver("kitchen");
  await c.work.restart();
  const desk = await c.owner();
  const card = await desk.card();
  expect(card.approvalId).toBe(approvalId);
  expect(c.sent()).toEqual([]);
  desk.approve(card);
  await until(() => c.sent().length === 1);
  await until(() => toTell(c).includes("accepted for sending"));
  expect(c.inbox().join()).not.toContain("not sent");
});

/** A worker that files what it found, sends its message, and says no more of it. */
const filesOnce =
  (text: string): NonNullable<Parameters<Awaited<ReturnType<typeof at>>["work"]["helpWith"]>[0]> =>
  async (tools) => {
    const found = { outcome: "answered", decision: "It closes at ten.", reference: "Menu, page 2" };
    await tools.invoke("report_result", found, { toolCallId: "found" });
    const message = JSON.stringify({ text, proof: "v1" });
    const code = `return await tools.messenger.send_message(${message});`;
    await tools.invoke("codemode", { code }, { toolCallId: "send" });
    return "Done.";
  };

describe.each(["her own words", "the plain result"])(
  "what became of a message is told in %s although its worker files nothing more",
  (how) => {
    test.each([
      ["sent", "that means accepted for sending", "was accepted for sending"],
      ["declined", "and declined it", "because you declined it"],
      ["sent a day later", "that means accepted for sending", "was accepted for sending"],
      ["declined a day later", "and declined it", "because you declined it"],
      ["refused", "answered the call with an error", "came back with an error"],
      ["unknown", "nobody knows whether it went", "Nobody knows whether the message"],
    ])("%s", async (what, toHer, toThem) => {
      const c = await at();
      if (how === "the plain result")
        c.work.ledger.setOwnWriting(c.work.ledger.ownWriting().revision, false);
      if (what === "unknown") c.work.loseAnswers();
      c.work.helpWith(filesOnce(what === "refused" ? "Refused at ten" : "It closes at ten"));
      c.type("kitchen", "Find out when the kitchen closes and tell Nora", [
        write("It closes at ten"),
        { says: "At ten. The message to Nora waits for you." },
      ]);
      const card = await c.desk.card();
      await c.isOver("kitchen");
      // They have heard on a call what it had found.
      const { results } = c.work.coordinator;
      const [found] = results.list(MAC, c.ledger.currentGenerations(MAC));
      expect(results.noteSaid(MAC, found!.handle, answerId(found!), "yes")).toBe(true);
      c.desk.socket.close();
      await until(() => !c.runtime.appConnected(MAC));
      if (what.endsWith("a day later")) {
        onTestFinished(() => void setSystemTime());
        setSystemTime(new Date(Date.now() + 25 * 60 * 60_000));
        await until(() => c.helpers()[0]!.status === "completed");
      }
      (await c.owner()).approve(card, what.startsWith("declined") ? "deny" : "approve");
      if (how === "her own words") await until(() => toTell(c).includes(toHer));
      else await until(() => c.inbox().some((item) => item.includes(toThem)));
    });
  },
);

test.each(["the answer", "what a worker brings after it"])(
  "%s on the same call comes with the time since when it is known what came of the message",
  async (what) => {
    const c = await at();
    const isAnswer = what === "the answer";
    if (!isAnswer)
      c.work.helpWith(async (...given) => {
        await filesOnce("See you at eight")(...given);
        const told = { outcome: "answered", decision: "Nora has it.", reference: "Her chat" };
        await given[0].invoke("report_result", told, { toolCallId: "told" });
        return "Filed.";
      });
    await c.begin();
    await c.say("nora", "Tell Nora about eight", [
      write("See you at eight"),
      ...(isAnswer ? [waitsAgain] : []),
      { says: isAnswer ? "It is out." : "It waits." },
    ]);
    const desk = await c.owner();
    const card = await desk.card();
    if (!isAnswer) await until(() => c.ends() === 1);
    const given = () => (isAnswer ? c.realtime.outputs : c.followed);
    // Until they tap it, there is nothing to know.
    expect(given().map(({ outcomeKnownAt }) => outcomeKnownAt)).toEqual(
      given().map(() => undefined),
    );
    const [before, tappedAt] = [given().length, Date.now()];
    desk.approve(card);
    await until(() => given().length > before);
    const { outcomeKnownAt } = given().at(-1)!;
    expect(outcomeKnownAt).toBeGreaterThanOrEqual(tappedAt);
    expect(outcomeKnownAt).toBeLessThanOrEqual(Date.now());
  },
);

test.each(["refused", "unknown"])(
  "the notice of a %s message on the call that asked for it says since when that is known",
  async (what) => {
    const c = await at();
    if (what === "unknown") c.work.loseAnswers();
    await c.begin();
    await c.say("nora", "Tell Nora when it closes", [
      write(what === "refused" ? "Refused at ten" : "It closes at ten"),
      { says: "It waits." },
    ]);
    const desk = await c.owner();
    const card = await desk.card();
    await until(() => c.ends() === 1);
    const tappedAt = Date.now();
    desk.approve(card);
    await until(() => c.notes.some(({ toSay }) => toSay));
    const { outcomeKnownAt } = c.notes.find(({ toSay }) => toSay)!;
    expect(outcomeKnownAt).toBeGreaterThanOrEqual(tappedAt);
    expect(outcomeKnownAt).toBeLessThanOrEqual(Date.now());
  },
);

test("only what she said since the outcome was known can have told it before the call ended", async () => {
  const judged: Parameters<JobJudge>[0][] = [];
  const c = await at({
    judgeJob: async (input) => {
      judged.push(input);
      return { told: false, stands: "done" };
    },
  });
  await c.begin();
  await c.say("nora", "Tell Nora when it closes", [write("Refused at ten"), { says: "It waits." }]);
  const desk = await c.owner();
  const card = await desk.card();
  await until(() => c.ends() === 1);
  /** `heardFrom` is when they began to hear it, which is long before it is on record. */
  const speaks = (role: "user" | "assistant", text: string, heardFrom?: number) =>
    c.runtime.recordVoiceTurn({
      voiceSessionId: MAC,
      providerSessionId: `rtc_${MAC}`,
      role,
      text,
      startMs: (startMs += 1_000),
      sources: [],
      ...(heardFrom !== undefined && { beganAt: heardFrom, heardFrom }),
    });
  let startMs = 0;
  const before = Date.now();
  speaks("user", "I've sent Nora's message now.", before);
  desk.approve(card);
  await until(() => c.notes.some(({ toSay }) => toSay));
  await until(() => c.helpers()[0]!.status === "completed");
  speaks("assistant", "Perfect, then Nora knows.", before);
  speaks("assistant", "The messenger refused it.");
  speaks("assistant", "Hm, it did not go out.", Date.now());
  speaks("user", "Oh dear.", Date.now());
  const { epoch } = desk.socket;
  await openAiCall(c.runtime, "DELETE", { sessionId: MAC, connectionEpoch: epoch });
  desk.socket.close();
  await until(() => judged.length > 0);
  expect(judged).toMatchObject([
    { said: ["Hm, it did not go out."], asked: ["Oh dear."], isOutcome: true },
  ]);
});

test.each([
  ["on the call, it is followed there until they have heard what came of it", true],
  ["before the call, it is not", false],
])("if a message from the chat is approved %s", async (_, isOnCall) => {
  const c = await at();
  c.work.helpWith(async (...given) => {
    await filesOnce("See you at eight")(...given);
    const told = { outcome: "answered", decision: "Nora has it.", reference: "Her chat" };
    await given[0].invoke("report_result", told, { toolCallId: "told" });
    return "Filed.";
  });
  c.type("nora", "Tell Nora about eight", [write("See you at eight"), { says: "It waits." }]);
  const card = await c.desk.card();
  await c.isOver("nora");
  const isSent = () => until(() => c.helpers()[0]!.status === "completed");
  if (!isOnCall) {
    c.desk.approve(card);
    await isSent();
  }
  await c.begin();
  const tappedAt = Date.now();
  if (isOnCall) (await c.owner()).approve(card);
  await isSent();
  // The card is followed by itself until they have answered it.
  const results = () => c.followed.filter(({ waitsForUser }) => !waitsForUser);
  if (!isOnCall) {
    c.runtime.workerResultsChanged(MAC);
    await Bun.sleep(300);
    expect(results()).toEqual([]);
    return;
  }
  await until(() => results().length > 0);
  const [{ about, outcomeKnownAt, isPending, onTold }] = results() as [Followed];
  expect(about).toContain("Nora has it.");
  expect(outcomeKnownAt).toBeGreaterThanOrEqual(tappedAt);
  expect(isPending!()).toBe(true);
  onTold!();
  expect(c.work.coordinator.results.saidOnCall(MAC, c.helpers()[0]!.id)).toBe("yes");
});

/** What she says on a call that tells them what came of the approval. */
const TELLS = "So, that is what came of it, and now you know all of it.";
/** Something else that they asked for, of which she says nothing on the call. */
const KITCHEN = "The kitchen has a new oven.";

/** The owner is on a call on the phone. What she has to say goes out at once, and nobody hears it. */
async function elsewhere(options: Parameters<typeof session>[0] = {}, persona?: string) {
  // After the call it goes by what she said.
  const c = await at({
    judgeJob: async ({ said, result }) => ({
      told: said.includes(TELLS) && !result.includes(KITCHEN),
      stands: "done",
    }),
    ...options,
  });
  const pocket = await c.work.owner("pocket", "phone");
  const { epoch } = pocket.socket;
  if (persona)
    c.ledger.database.run(
      "UPDATE session_persona_snapshots SET snapshot_json = ? WHERE session_id = 'pocket'",
      [JSON.stringify(loadBundledPersonas().get(persona))],
    );
  await openCall(c.runtime, "pocket", epoch);
  Object.assign(c.realtime, {
    enqueueIdleNudge({ content, onSent }: Nudge) {
      const words = typeof content === "function" ? content() : content;
      if (words) onSent?.();
      return Boolean(words);
    },
  });
  return {
    ...c,
    ended: () => c.followed.find(({ id }) => id?.startsWith("ended:")),
    hangUp: () => openAiCall(c.runtime, "DELETE", { sessionId: "pocket", connectionEpoch: epoch }),
  };
}

describe("a call on another device", () => {
  test.each([
    ["sent", "that means accepted for sending"],
    ["refused", "answered the call with an error"],
    ["unknown", "nobody knows whether it went"],
  ])("learns since when it is known what came of a message: %s", async (what, toHer) => {
    const c = await elsewhere();
    if (what === "unknown") c.work.loseAnswers();
    c.type("nora", "Tell Nora when it closes", [
      write(what === "refused" ? "Refused at ten" : "It closes at ten"),
      { says: "It waits." },
    ]);
    const card = await c.desk.card();
    await c.isOver("nora");
    const tappedAt = Date.now();
    c.desk.approve(card);
    c.desk.socket.close();
    await until(() => c.ended());
    const { outcomeKnownAt } = c.ended()!;
    expect(outcomeKnownAt).toBeGreaterThanOrEqual(tappedAt);
    expect(outcomeKnownAt).toBeLessThanOrEqual(Date.now());
    // Nobody has found it told there, so it is hers to write after the call.
    await c.hangUp();
    await until(() => toTell(c).includes(toHer));
  });

  test.each([
    ["sky", / [A-Z][a-z]{2}, \d+ [A-Z][a-z]{2} \d{4}, /u],
    ["marta", / \d+ de [a-z]+ de \d{4}, /u],
    ["renata", / (?:domenica|sabato|\p{L}+dì) \d+ [a-z]+ \d{4} /u],
  ])("reads since when in the language of %s", async (persona, date) => {
    const c = await elsewhere({}, persona);
    c.type("nora", "Tell Nora when it closes", [write("It closes at ten"), { says: "It waits." }]);
    const card = await c.desk.card();
    await c.isOver("nora");
    c.desk.approve(card);
    c.desk.socket.close();
    const since = () => c.notes.find(({ key }) => key.startsWith("outcome:"))?.brief;
    await until(() => since());
    expect(since()).toMatch(date);
  });

  describe.each([
    ["sent", "that means accepted for sending"],
    ["refused", "No such chat"],
    ["unknown", "got no answer"],
  ])("without a pause: %s", (what, toThem) => {
    /** They approve it in the chat while the answer there may still be unread, and close the app. */
    async function approved(answer = "It waits.") {
      const c = await elsewhere({
        // Only what came of the message ends the wait for that answer to be read.
        jobAlertTiming: { seenWaitMs: 3_600_000, reconnectWaitMs: 3_600_000, startDelayMs: 0 },
      });
      const nudges: Nudge[] = [];
      Object.assign(c.realtime, { enqueueIdleNudge: (nudge: Nudge) => nudges.push(nudge) > 0 });
      if (what === "unknown") c.work.loseAnswers();
      c.type("nora", "Tell Nora when it closes", [
        write(what === "refused" ? "Refused at ten" : "It closes at ten"),
        { says: answer },
      ]);
      const card = await c.desk.card();
      await c.isOver("nora");
      c.desk.approve(card);
      c.desk.socket.close();
      await until(() => c.ended());
      return {
        ...c,
        nudges,
        she: (text: string) =>
          c.runtime.recordVoiceTurn({
            voiceSessionId: "pocket",
            providerSessionId: "rtc_pocket",
            role: "assistant",
            text,
            startMs: 1_000,
            sources: [],
            heardFrom: Date.now(),
          }),
        /** What the chat shows of her answer to the request. */
        inChat: () =>
          c.ledger
            .replay(MAC, 0)
            .events.flatMap(({ type, payload }) =>
              type === "TaskCompleted" ? [payload.summary] : [],
            ),
      };
    }

    test("has it at once all the same, and nothing of it is left once it was told", async () => {
      const c = await approved();
      const { id, about, onTold, isPending } = c.ended()!;
      const note = c.notes.find(({ key }) => key.startsWith("outcome:"))!;
      expect(note).toMatchObject({ voiceSessionId: "pocket", bare: true });
      expect(note.toSay).toBeUndefined();
      for (const fact of [toThem, "It has been known since ", "It replaces what you were told"])
        expect(note.brief).toContain(fact);
      expect(about).toContain(toThem);
      // What she tells by herself takes the place of the one that waits for a pause.
      const [nudge] = c.nudges;
      const words = () =>
        typeof nudge!.content === "function" ? nudge!.content() : nudge!.content;
      expect([c.nudges.length, nudge!.follows, words()]).toEqual([1, id, about]);
      c.she(TELLS);
      onTold!();
      expect([isPending!(), note.isCurrent!(), words()]).toEqual([false, false, ""]);
      await c.hangUp();
      await until(() => !c.ledger.database.query("SELECT 1 FROM job_alerts").get());
      // That it waits was out of date before anybody read it, and is still in the chat.
      expect([toTell(c), c.inbox(), c.inChat()]).toEqual(["", [], ["It waits."]]);
    });

    test("leaves what else the answer says for after the call", async () => {
      const c = await approved(`${KITCHEN} The message waits.`);
      c.she(TELLS);
      c.ended()!.onTold!();
      c.work.follow([takesForKnown, takesForKnown]);
      await c.hangUp();
      await until(() => c.inbox().length > 0);
      expect(c.inbox()).toEqual([expect.stringContaining(KITCHEN)]);
    });

    test.each(["nothing is said of it", "the call takes other words for it"])(
      "has it in the inbox after the call if %s",
      async (how) => {
        const c = await approved();
        c.she("The ferns look fine.");
        if (how !== "nothing is said of it") c.ended()!.onTold!();
        // She is wrong about what they know, so she writes nothing of it either.
        c.work.follow([takesForKnown, takesForKnown]);
        await c.hangUp();
        await until(() => c.inbox().length > 0);
        expect(c.inbox()).toEqual([expect.stringContaining(toThem)]);
        expect(toTell(c)).toContain("clearly shows that they know what came of it");
      },
    );
  });

  test("goes on being asked whether they have heard it once it is given again", async () => {
    const c = await elsewhere();
    const nudges: Nudge[] = [];
    Object.assign(c.realtime, { enqueueIdleNudge: (nudge: Nudge) => nudges.push(nudge) > 0 });
    c.type("nora", "Tell Nora when it closes", [write("At ten"), { says: "It waits." }]);
    const card = await c.desk.card();
    await c.isOver("nora");
    c.desk.approve(card);
    c.desk.socket.close();
    await until(() => c.ended());
    // Newer updates took its place among those that wait for a pause.
    nudges[0]!.onDropped!();
    // She knows it all the same, and has it to say if they leave now.
    expect(c.ended()!.isPending!()).toBe(true);
    const watch = await c.work.owner("watch", "phone");
    await openCall(c.runtime, "watch", watch.socket.epoch);
    await until(() => nudges.length > 1);
    expect(nudges[1]!.voiceSessionId).toBe("pocket");
    // The gateway keeps the first that it follows under an id.
    expect(c.ended()!.isPending!()).toBe(true);
  });

  test("that may not know of it any more is given it neither now nor in a pause", async () => {
    const c = await elsewhere();
    const nudges: Nudge[] = [];
    Object.assign(c.realtime, { enqueueIdleNudge: (nudge: Nudge) => nudges.push(nudge) > 0 });
    c.type("nora", "Tell Nora when it closes", [write("At ten"), { says: "It waits." }]);
    const card = await c.desk.card();
    await c.isOver("nora");
    c.desk.approve(card);
    c.desk.socket.close();
    await until(() => c.ended());
    recordSources(c.ledger.database, MAC, "task-nora", "kept-out");
    const note = c.notes.find(({ key }) => key.startsWith("outcome:"))!;
    const { content } = nudges[0]!;
    expect([note.isCurrent!(), c.ended()!.isPending!(), (content as () => string)()]).toEqual([
      false,
      false,
      "",
    ]);
  });

  test("learns no such time for work that needed no approval", async () => {
    const c = await elsewhere();
    const release = c.work.holdWorkers();
    c.type("ferns", "Note the ferns", [noting("Ferns"), { says: "I am at it." }]);
    await c.isOver("ferns");
    c.desk.socket.close();
    release();
    await until(() => c.ended());
    expect(c.ended()!.outcomeKnownAt).toBeUndefined();
  });
});

test("a card that is declined while she writes of something else is told in her own words too", async () => {
  const c = await at();
  const ferry = Promise.withResolvers<void>();
  onTestFinished(() => ferry.resolve());
  c.work.helpWith(async (...given) => {
    if (!given[1].startsWith("Find the ferry")) return filesOnce("It closes at ten")(...given);
    await ferry.promise;
    return "The ferry is at nine.";
  });
  c.type("kitchen", "Find the ferry and when the kitchen closes, and tell Nora", [
    finds("ferry"),
    write("It closes at ten"),
    { says: "At ten. The message to Nora waits for you, and I still look for the ferry." },
  ]);
  const card = await c.desk.card();
  await c.isOver("kitchen");
  c.desk.socket.close();
  await until(() => !c.runtime.appConnected(MAC));

  // The other worker ends shortly before the card does, and she is at work on that.
  const before = c.work.requests.length;
  const goOn = c.work.keepBusy();
  onTestFinished(goOn);
  ferry.resolve();
  await until(() => c.helpers()[0]!.status === "completed");
  await until(() => c.work.requests.length > before);
  expect(toTell(c)).toContain("The ferry is at nine.");
  expect(toTell(c)).not.toContain("declined it");
  (await c.owner()).approve(card, "deny");
  const [, nora] = c.helpers();
  await until(() => c.work.coordinator.results.messagesOfTurn(nora!.id).length === 1);
  goOn();
  await until(() => toTell(c).includes("and declined it"));
});

test("only what a restart cut off is told as not sent, and not what was replaced before", async () => {
  const c = await at();
  c.work.helpWith(async (tools, given, signal) => {
    const text = given.includes("nine") ? "See you at nine" : "See you at eight";
    const code = `return await tools.messenger.send_message(${JSON.stringify({ text, proof: "v1" })});`;
    await tools.invoke("codemode", { code }, { toolCallId: text });
    // It is not done yet when the daemon ends.
    await new Promise((resolve) => signal.addEventListener("abort", resolve));
    return "Stopped.";
  });
  c.type("eight", "Tell Nora about eight", [write("See you at eight"), { says: "It waits." }]);
  const first = await c.desk.card();
  await c.isOver("eight");
  c.type("nine", "Make it nine", [
    [
      "send_input",
      { target: c.helpers()[0]!.id, message: "Write See you at nine", interrupt: true },
    ],
    { says: "It waits." },
  ]);
  const second = await c.desk.card(first);
  await c.isOver("nine");
  c.desk.approve(second);
  await until(() => c.sent().length === 1);
  await c.work.restart();
  await until(() => c.inbox().some((item) => item.includes("The message to Nora")));
  expect(c.inbox().join("\n")).toContain("was accepted for sending");
  expect(c.inbox().join("\n")).not.toContain("was not sent");
  expect(c.sent()).toEqual(["send_message See you at nine"]);
});

test("a card that waited its turn says that the same message went out meanwhile", async () => {
  const c = await twoCards();
  c.type("again", "Tell Nora about eight", [write("See you at eight"), { says: "It waits too." }]);
  await c.isOver("again");
  await until(() => c.queued() === 2);
  c.desk.approve(c.card);
  await until(() => c.sent().length === 1);
  const second = await c.desk.card(c.card);
  c.desk.approve(second, "deny");
  const third = (await c.desk.card(second)) as PluginMcpApproval;
  expect(third.args.message).toMatchObject({ text: "See you at eight" });
  expect(third.reason).toContain("This message has already been sent to this person.");
});

test("a request goes on as well if the worker asks for another action besides", async () => {
  const c = await cardIsUp();
  c.work.helpWith(async (tools) => {
    const message = JSON.stringify({ text: "The tulips bloom", proof: "v1" });
    const media = { mime_type: "text/plain", data_base64: "TWVudQ==" };
    const file = JSON.stringify({ media, caption: "Here" });
    const code = `return await Promise.allSettled([tools.messenger.attach(${file}), tools.messenger.send_message(${message})]);`;
    await tools.invoke("codemode", { code }, { toolCallId: "both" });
    return "Done.";
  });
  c.type("tulips", "Send Ana the menu, and tell Nora about the tulips", [
    write("The tulips bloom"),
    { says: "Both wait for you." },
  ]);
  await until(() => c.queued() === 2);
  await c.isOver("tulips");
  expect(c.sent()).toEqual([]);
});

/** The worker that a request names last. */
const lastWorker = (request: string) => request.match(/.*agentId[\\": ]+(ag_\w+)/su)![1]!;

const draftWorker = (c: Awaited<ReturnType<typeof at>>) => {
  c.work.helpWith(async (tools, given) => {
    if (!given.startsWith("Write ")) return "Stopped.";
    const args = { text: given.slice(6).split("\n\n")[0], proof: "v1", decision: "send" };
    const code = `return await tools.messenger.confirm_draft(${JSON.stringify(args)});`;
    await tools.invoke("codemode", { code }, { toolCallId: "draft" });
    return "Done.";
  });
};

test.each(["late", "never"])(
  "a restart reports the draft whose card had not come up, if the app answers %s",
  async (response) => {
    const c = await at();
    draftWorker(c);
    c.type("nora", "Tell Nora about eight", [write("See you at eight"), { says: "It waits." }]);
    const { approvalId } = await c.desk.card();
    await c.isOver("nora");
    c.type("tulips", "Tell Nora about the tulips", [
      write("The tulips bloom"),
      { says: "It waits too." },
    ]);
    await c.isOver("tulips");
    await until(() => c.queued() === 1);
    const release = c.work.holdAnswers();
    onTestFinished(release);
    await c.work.restart(() => {
      if (response === "late") release();
    });
    await until(() => c.inbox().some((item) => item.includes(UNSENT)));
    expect(c.inbox().filter((item) => item.includes(UNSENT))).toHaveLength(1);
    // The one that was up waits on.
    expect((await (await c.owner()).card()).approvalId).toBe(approvalId);
    expect(c.work.notes).toEqual([]);
  },
);

test.each(["close_agent", "send_input"])(
  "withdrawing a queued draft with %s leaves the first card alone",
  async (name) => {
    const c = await cardIsUp();
    draftWorker(c);
    c.type("tulips", "Tell Nora about the tulips", [
      write("The tulips bloom"),
      (request) => [
        name,
        {
          target: lastWorker(request),
          ...(name === "close_agent"
            ? { withdraw_card: true }
            : { interrupt: true, message: "Forget that." }),
        },
      ],
      { says: "Withdrawn." },
    ]);
    await c.isOver("tulips");
    expect(c.queued()).toBe(1);
    expect((await c.desk.card()).approvalId).toBe(c.card.approvalId);
    expect(c.work.notes.filter((note) => note.startsWith("cancel "))).toEqual([
      "cancel The tulips bloom",
    ]);
    c.desk.approve(c.card);
    await until(() => c.sent().length === 1);
    expect(c.sent()).toEqual(["send_message See you at eight"]);
  },
);

test("withdrawing a duplicate does not cancel the draft still awaiting approval", async () => {
  const c = await at();
  draftWorker(c);
  c.type("first", "Tell Nora about eight", [write("See you at eight"), { says: "It waits." }]);
  const first = await c.desk.card();
  await c.isOver("first");
  c.type("again", "Check the message", [
    write("See you at eight"),
    (request) => ["close_agent", { target: lastWorker(request), withdraw_card: true }],
    { says: "Only the first is waiting." },
  ]);
  await c.isOver("again");
  expect(c.queued()).toBe(1);
  expect(c.work.notes).toEqual([]);
  c.desk.approve(first);
  await until(() => c.work.notes.length > 0);
  expect(c.work.notes).toEqual(["send See you at eight"]);
});

test("withdrawing the first card keeps the queued copy of its draft sendable", async () => {
  const c = await at();
  draftWorker(c);
  c.type("first", "Tell Nora about eight", [write("See you at eight"), { says: "It waits." }]);
  const first = await c.desk.card();
  await c.isOver("first");
  const target = c.helpers()[0]!.id;
  c.type("again", "Check the message", [
    write("See you at eight"),
    ["close_agent", { target, withdraw_card: true }],
    { says: "Only the second is waiting." },
  ]);
  await c.isOver("again");
  expect(c.queued()).toBe(1);
  c.desk.approve(await c.desk.card(first));
  await until(() => c.work.notes.some((note) => !note.startsWith("cancel ")));
  expect(c.work.notes).toEqual(["send See you at eight"]);
});

test("a card that waits its turn is not taken away in passing", async () => {
  const c = await cardIsUp();
  c.type("tulips", "Tell Nora about the tulips", [
    write("The tulips bloom"),
    (request) => ["close_agent", { target: lastWorker(request) }],
    (request) => ["send_input", { target: lastWorker(request), message: "Add the ferns" }],
    { says: "It waits too." },
  ]);
  await c.isOver("tulips");
  const { text } = c.work.requests.at(-1)!;
  expect(text).toContain("Not closed.");
  expect(text).toContain("Not delivered.");
  c.desk.approve(c.card, "deny");
  c.desk.approve(await c.desk.card(c.card));
  await until(() => c.sent().length === 1);
  expect(c.sent()).toEqual(["send_message The tulips bloom"]);
});

test("what she can say of a message that failed does not point to a request that is over", async () => {
  const text = "Refused at ten";
  const c = await at({ judgeAskedMessage: async () => "aligned" });
  let started = 0;
  c.work.helpWith(async (...given) => {
    if (started++ === 0) return filesOnce(text)(...given);
    await until(() => c.sent().length === 1);
    return "The ferry leaves at nine.";
  });
  const answer = c.work.holdAnswers();
  onTestFinished(answer);
  const { socket } = await c.begin();
  const words = `Look up the ferry, and text Nora, +12025550101: ${text}`;
  const eventId = `voice:rtc_${MAC}:user:words`;
  c.ledger.appendEvent(MAC, socket.epoch, {
    eventId,
    source: "openai",
    ingestionPolicy: "eligible",
    type: "UserTurnFinal",
    payload: { turnId: eventId, text: words },
  });
  // They asked for exactly this, so it goes out without a card.
  await c.say("nora", words, [
    [
      "spawn_agent",
      {
        task_name: "Write to Nora",
        message: `Write ${text}`,
        plugins: ["messenger"],
        owner_asked: { messages: [{ to: "+12025550101", text }] },
        wait: false,
      },
    ],
    ["spawn_agent", { task_name: "Ferry", message: "Look up the ferry", plugins: [] }],
    { says: "The ferry leaves at nine, and the message is on its way." },
  ]);
  await until(() => c.ends() === 1);
  answer();
  await until(() => c.notes.some(({ brief }) => brief.includes("answered with an error")));
  const { brief, toSay } = c.notes.at(-1)!;
  for (const given of [brief, toSay!()]) {
    expect(given).toContain("What the plugin said comes by itself");
  }
});

// Coding work and a draft of her own: "work whose card waits" in cards-anywhere.test.ts.
test("the card of a purchase still holds its request", async () => {
  const c = await at();
  const order = {
    shop: "Paper & Twine",
    items: [{ name: "Blue notebook, A5", quantity: 2 }],
    total: 23.4,
    currency: "EUR",
    delivery: "By post on Tuesday",
    pay_with: "the saved card",
  };
  c.work.helpWith(async (tools) =>
    JSON.stringify(await tools.invoke(PURCHASE_CARD_TOOL, order, { toolCallId: "buy" })),
  );
  const file = await c.desk.upload("menu.txt", "Menu");
  c.work.follow([send("Ana", `overseer-file:${file}`)]);
  const input = task(MAC, c.desk.socket.epoch, "first", "Do it");
  input.payload.attachmentIds.push(file);
  c.desk.socket.send(input);
  await until(() => c.runtime.waitingApproval(MAC, "task-first", "first") !== undefined);
  // The wait for a worker looks at its cards several times in between.
  await Bun.sleep(700);
  await c.desk.leave("next", "Do the ferns need water?", []);
  expect(c.work.state("first")).toBe("active");
});

test("what is said while the approved message goes out is kept, and starts by itself after it", async () => {
  const c = await at();
  await c.begin();
  await c.say("nora", "Tell Nora about eight, then tell me what she says", [
    write("See you at eight"),
    waitsAgain,
    { says: "It is sent." },
  ]);
  const desk = await c.owner();
  const card = await desk.card();
  await until(() => c.work.requests.length === 2);
  const answer = c.work.holdAnswers();
  desk.approve(card);
  await until(() => c.sent().length === 1);
  const said = "I see the message to Nora, so I'm tapping send now";
  await c.runtime.handleOpenAiFunctionCall({
    voiceSessionId: MAC,
    providerSessionId: `rtc_${MAC}`,
    providerCallId: "tapping",
    name: "delegate_to_operator",
    instruction: said,
  });
  expect(c.outputs().at(-1)).toEqual({ status: "queued_after_card", what: said });
  answer();
  await until(() => c.ends() === 2);
  expect(c.work.requests.at(-1)!.text).toContain(said);
  expect(c.sent()).toHaveLength(1);
});

test.each([
  ["a no", "deny"],
  ["what they approved is done", "approve"],
] as const)("after %s, new words meet the rest of the work as ever", async (_, answer) => {
  const c = await at();
  await c.begin();
  await c.say("nora", "Tell Nora about eight, then look up the ferry", [
    write("See you at eight"),
    waitsAgain,
    () => {
      c.work.keepBusy();
      return undefined;
    },
  ]);
  const desk = await c.owner();
  desk.approve(await desk.card(), answer);
  // She has heard what came of the card, and goes on with the rest.
  await until(() => c.work.requests.length === 3);
  expect(c.sent()).toHaveLength(answer === "approve" ? 1 : 0);
  await expect(c.say("ferns", "Do the ferns need water?")).rejects.toBeInstanceOf(HeldByWork);
  expect(c.outputs()).toEqual([]);
});

test("new words after a stop are not told to wait for the card that was answered", async () => {
  const c = await at({ helperStopMs: 1 });
  await c.begin();
  await c.say("nora", "Tell Nora about eight, then look up the ferry", [
    write("See you at eight"),
    waitsAgain,
  ]);
  c.work.holdAnswers();
  const desk = await c.owner();
  const card = await desk.card();
  // It waits again by now, so it asks the model for nothing more that is meant for the new words.
  await until(() => c.work.requests.length === 2);
  desk.approve(card);
  await until(() => c.sent().length === 1);
  const stop = c.runtime.handleOpenAiFunctionCall({
    voiceSessionId: MAC,
    providerSessionId: `rtc_${MAC}`,
    providerCallId: "stop",
    name: "cancel_operator_task",
  });
  // The message still goes out, and what they stopped is just ending.
  await Promise.all([stop, c.say("ferns", "Do the ferns need water?", [{ says: "They do." }])]);
  await until(() => c.outputs().some((given) => JSON.stringify(given).includes("They do.")));
  expect(c.outputs().map(({ status }) => status)).not.toContain("queued_after_card");
});
