/**
 * How work from a call that has ended reaches the owner's later calls. The real daemon, with
 * scripted models and a gateway that records what each call is given.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { ClientDelivery } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { command } from "./brain-driver-fixture.ts";
import { recordTaskSources } from "./conversation-archive.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { controlPrompts } from "./prompts/index.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { type Call, send, startTypedWork, type Step } from "./typed-work-fixture.ts";
import { NO_GOODBYE } from "./spoken-conversation-fixture.ts";

useBrainDaemon();
afterEach(() => void setSystemTime());

const BROKEN = "The AI service that was doing it reported an error";
const FAILED = "The requested work could not be completed. What was done by then stays done.";
const isEnd = ({ type }: { type: string }) =>
  type === "TaskCompleted" || type === "TaskFailed" || type === "TaskCancelled";
type Fact = {
  key: string;
  brief: string;
  toSay?: () => string | undefined;
  onGiven?: () => void;
};

class Calls extends FakePhoneRealtime {
  current = "";
  /** What the setup of a call waits for. */
  mayAnswer: Promise<void> | undefined;
  /** Whether the start of a call is read once more as it is offered, as the gateway does. */
  readsAgain = false;
  /** Whether what she is given waits for the owner. */
  isAway = false;
  isAnalysisMode = () => false;
  readonly noted: (Fact & { providerSessionId: string })[] = [];
  noteWatch(input: Calls["noted"][number]) {
    this.noted.push(input);
    if (!this.isAway) input.onGiven?.();
    return true;
  }
  override async createCall(input: Parameters<FakePhoneRealtime["createCall"]>[0]) {
    const call = await super.createCall(input);
    await this.mayAnswer;
    if (this.readsAgain) input.current!();
    return { ...call, providerSessionId: this.current };
  }
  override isCallActive(input: { voiceSessionId: string; providerSessionId: string }) {
    return this.active.has(input.voiceSessionId) && input.providerSessionId === this.current;
  }
}

/** The owner's Mac, on which they call. A job is judged as told once she has said anything. */
async function mac() {
  const realtime = new Calls();
  const work = await startTypedWork({
    openAiRealtime: realtime,
    judgeJob: async ({ said }) => ({ told: said.length > 0, stands: "done" }),
    judgeEntry: NO_GOODBYE,
    jobAlertTiming: { seenWaitMs: 0, startDelayMs: 0 },
  });
  let desk = await work.owner("mac");
  const { ledger } = work;
  const events = () => ledger.replay("mac", 0).events;
  let calls = 0;
  return {
    ...work,
    get desk() {
      return desk;
    },
    async reconnect() {
      desk = await work.owner("mac");
    },
    realtime,
    async call() {
      realtime.current = `rtc_${++calls}`;
      await openCall(work.runtime, "mac", desk.socket.epoch, { sessionChannel: "standard" });
    },
    async hangUp() {
      const { epoch: connectionEpoch } = desk.socket;
      const ended = await openAiCall(work.runtime, "DELETE", { sessionId: "mac", connectionEpoch });
      expect(ended.ok).toBe(true);
    },
    /**
     * Delegates a job by voice, which goes on until the returned function ends it with these steps.
     * With `reads` she has done that by then, and is at work on what comes next.
     */
    async delegate(steps: Step[], reads?: Call) {
      let release: (() => void) | undefined;
      const isBusy = (): Call => {
        release = work.keepBusy();
        return ["list_reminders"];
      };
      if (!reads) release = work.keepBusy();
      work.follow(reads ? [reads, isBusy, ...steps] : steps);
      const asked = work.requests.length;
      await work.runtime.handleOpenAiFunctionCall({
        voiceSessionId: "mac",
        providerSessionId: realtime.current,
        providerCallId: "job",
        name: "delegate_to_operator",
        instruction: "Compare three hotels",
      });
      await until(() => release !== undefined && work.requests.length > asked);
      return async () => {
        release!();
        await until(() => events().some(isEnd));
      };
    },
    /** Enters or leaves Analysis Mode, on a new connection or on the one that is up. */
    async analysis(active: boolean, how: "swap" | "same connection") {
      realtime.isAnalysisMode = () => active;
      const { current: providerSessionId } = realtime;
      const change = {
        voiceSessionId: "mac",
        providerSessionId,
        active,
        forget: false,
        source: "ui",
      } as const;
      if (how === "same connection")
        return work.runtime.recordVoiceAnalysisMode({ ...change, eventId: crypto.randomUUID() });
      const response = await openAiCall(work.runtime, "POST", {
        sessionId: "mac",
        connectionEpoch: desk.socket.epoch,
        supportsAnalysisSwap: true,
        analysisSwap: active ? "enter" : "exit",
        swapGeneration: active ? 1 : 2,
      });
      expect(response.ok).toBe(true);
    },
    says: (text: string, role: "assistant" | "user" = "assistant") =>
      work.runtime.recordVoiceTurn({
        voiceSessionId: "mac",
        providerSessionId: realtime.current,
        role,
        text,
        startMs: 1_000,
        sources: [],
      }),
    taskId: () => events().find(({ type }) => type === "TaskAccepted")!.taskId!,
    /** What the app was given for the voice, by itself. */
    spoken: () =>
      desk.socket.messages
        .filter(({ type }) => type === "client.delivery")
        .map(({ delivery }) => (delivery as ClientDelivery).payload)
        .flatMap((payload) =>
          payload.kind === "late_outcome" ? [payload.outcome.information] : [],
        ),
    /** What the call that is up now was told of the job. */
    news: () => realtime.noted.filter(({ key }) => key.startsWith("earlier-work:")),
    alerts: () => ledger.phoneErrands.listInboxItems({ kind: "job_result" }),
    settled: () => until(() => ledger.database.query("SELECT 1 FROM job_alerts").get() === null),
  };
}

/** What the last call started with of the jobs. */
const tasks = ({ realtime }: Awaited<ReturnType<typeof mac>>) =>
  realtime.created.at(-1)!.contextSnapshot!.tasks;
const alerted = ({ alerts }: Awaited<ReturnType<typeof mac>>) =>
  alerts().map(({ summary }) => summary);
/** A job of a call failed after it. */
async function failed(sources?: "kept-out") {
  const at = await mac();
  await at.call();
  const ends = await at.delegate(["fails", "fails"]);
  if (sources) recordTaskSources(at.ledger.database, "mac", at.taskId(), sources);
  await at.hangUp();
  await ends();
  await at.settled();
  return at;
}

describe("a job that ends without a result after its call", () => {
  test("is given to the voice with the reason, once, and alerts the owner", async () => {
    const at = await mac();
    await at.call();
    const ends = await at.delegate(["fails", "fails"]);
    await at.hangUp();
    await ends();
    await at.settled();
    expect(at.spoken()).toEqual([`${FAILED} Reason: ${BROKEN}`]);
    expect(at.alerts()).toMatchObject([{ summary: BROKEN, job: { status: "failed" } }]);
  });

  test("a stop by Overseer never reads as if the owner had cancelled it", async () => {
    const at = await mac();
    const pocket = await at.owner("attic");
    await pocket.say("picnic", "The picnic is on Saturday", [], []);
    await at.call();
    const [from, to] = [-1, 1].map((hours) => (Date.now() + hours * 3_600_000).toString(36));
    const ends = await at.delegate([], ["peek_context", { pointerId: `said_${from}_${to}` }]);
    await at.hangUp();
    at.ledger.conversation.withhold("attic");
    await ends();
    const [said, ...more] = at.spoken();
    expect(more).toEqual([]);
    expect(said).toContain("The owner did not cancel it.");
    expect(said).toContain("something it was using was removed");
    expect(said).not.toContain("cancelled");
  });

  test("a reason from a source that is kept out stays out, and hearing only that it failed leaves the alert", async () => {
    const at = await mac();
    await at.call();
    const ends = await at.delegate(["fails", "fails"]);
    recordTaskSources(at.ledger.database, "mac", at.taskId(), "kept-out");
    await at.hangUp();
    await at.call();
    await ends();
    expect(at.spoken()).toEqual([FAILED]);
    at.says("The hotels did not work out.");
    await at.hangUp();
    await at.settled();
    expect(at.alerts()).toMatchObject([{ job: { status: "failed" } }]);
  });
});

describe.each(["on a call", "in the chat"])("an answer to a job asked for %s", (where) => {
  const KILN = "The kiln is free on Thursday from two to six.";
  /** The job also left a message with a worker, which waits for the owner's okay. */
  async function besideCard() {
    const at = await mac();
    const id = await at.desk.upload("menu.txt", "Menu");
    const [name, args] = send("Ana", `overseer-file:${id}`);
    const steps: Step[] = [[name, { ...args, wait: false }], { says: KILN }];
    if (where === "on a call") {
      await at.desk.say("menu", "This is the menu", [id], []);
      await at.settled();
      for (const { itemId } of at.alerts()) at.ledger.phoneErrands.removeInboxItem(itemId);
      await at.call();
      const ends = await at.delegate(steps);
      await at.hangUp();
      await ends();
    } else await at.desk.say("kiln", "Send Ana the menu, and when is the kiln free?", [id], steps);
    return { at, card: await at.desk.card() };
  }

  test.each(["approve", "deny"] as const)(
    "reaches them once while a card of it waits, which still works (%s)",
    async (decision) => {
      const { at, card } = await besideCard();
      await until(() => at.alerts().length > 0);
      expect(alerted(at)).toEqual([KILN]);
      const inChat = () =>
        at.ledger
          .replay("mac", 0)
          .events.filter(({ type, payload }) =>
            type === "AssistantTurnFinal" ? (payload as { text: string }).text === KILN : false,
          );
      expect(inChat()).toHaveLength(1);
      expect(at.received).toEqual([]);

      at.desk.approve(card, decision);
      await at.settled();
      expect(at.received).toHaveLength(decision === "approve" ? 1 : 0);
      expect(alerted(at).filter((summary) => summary.includes(KILN))).toEqual([
        `${KILN}\n\n${controlPrompts("en").endedSince}`,
      ]);
      expect(inChat()).toHaveLength(1);
    },
  );
});

describe("a job of an earlier call that ends during this one", () => {
  test.each([
    ["fails", ["fails", "fails"], BROKEN],
    ["is done", [{ says: "Hotel Sol, 90 euros" }], "Hotel Sol, 90 euros"],
  ] as [string, Step[], string][])(
    "is told also once somebody has spoken, when it %s",
    async (_how, steps, outcome) => {
      const at = await mac();
      await at.call();
      const ends = await at.delegate(steps);
      await at.hangUp();
      await at.call();
      at.says("Hello again", "user");
      await ends();
      await until(() => at.news().length > 0);
      expect(at.spoken()).toEqual([]);
      const [fact, ...more] = at.news();
      expect(more).toEqual([]);
      expect(fact!.providerSessionId).toBe("rtc_2");
      for (const text of [fact!.brief, fact!.toSay!()!]) {
        expect(text).toContain("Compare three hotels");
        expect(text).toContain(outcome);
      }
      expect(fact!.toSay!()).toContain("of use to them now");

      at.says("About the hotels: this is what came of it.");
      await at.hangUp();
      await at.settled();
      expect(at.alerts()).toEqual([]);
      // Nothing gives it to them a second time.
      expect(at.ledger.hiddenLateOutcomeReentries("mac")).toEqual([]);
      await at.call();
      expect(at.news()).toHaveLength(1);
    },
  );

  test("does not count as told while word of it still waits for them", async () => {
    const at = await mac();
    await at.call();
    const ends = await at.delegate(["fails", "fails"]);
    await at.hangUp();
    await at.call();
    at.says("Hold on, the door", "user");
    at.realtime.isAway = true;
    await ends();
    await until(() => at.news().length > 0);
    const untold = () => at.ledger.hiddenLateOutcomeReentries("mac").length;
    expect(untold()).toBe(1);
    at.news()[0]!.onGiven!();
    expect(untold()).toBe(0);
  });

  test("is told as well if it ended while this call was being set up", async () => {
    const at = await mac();
    await at.call();
    const ends = await at.delegate(["fails", "fails"]);
    await at.hangUp();
    // Her last words of the first call are recorded after it.
    at.says("Talk to you later");
    const { promise, resolve } = Promise.withResolvers<void>();
    at.realtime.mayAnswer = promise;
    const isUp = at.call();
    await until(() => at.realtime.created.length === 2);
    await ends();
    expect(at.news()).toEqual([]);
    resolve();
    await isUp;
    expect(at.news()).toMatchObject([
      { providerSessionId: "rtc_2", brief: expect.stringContaining(BROKEN) },
    ]);
  });

  test("alerts the owner after the call if she did not tell them", async () => {
    const at = await mac();
    await at.call();
    const ends = await at.delegate(["fails", "fails"]);
    await at.hangUp();
    await at.call();
    at.says("Hello again", "user");
    await ends();
    await until(() => at.news().length > 0);
    expect(at.alerts()).toEqual([]);
    await at.hangUp();
    await at.settled();
    expect(at.alerts()).toMatchObject([{ summary: BROKEN }]);
  });

  test("is not told if the owner cancelled it", async () => {
    const at = await mac();
    await at.call();
    const ends = await at.delegate([]);
    await at.hangUp();
    await at.call();
    at.says("Hello again", "user");
    const taskId = at.taskId();
    at.desk.socket.send({
      ...command("mac", at.desk.socket.epoch, "cancel"),
      type: "TaskCancel",
      taskId,
      payload: {},
    });
    await until(() => at.ledger.taskCancelRequested("mac", taskId));
    await ends();
    await at.hangUp();
    await at.settled();
    expect(at.news()).toEqual([]);
    expect(at.alerts()).toEqual([]);
  });
});

describe("leaving Analysis Mode", () => {
  test.each(["swap", "same connection"] as const)(
    "does not tell again what the call was given at its start (%s)",
    async (how) => {
      const at = await mac();
      await at.call();
      const ends = await at.delegate(["fails", "fails"]);
      await at.hangUp();
      at.says("Talk to you later");
      await ends();
      await at.settled();
      await at.call();
      expect(tasks(at)).toMatchObject([{ status: "failed" }]);
      at.says("Hello again", "user");
      await at.analysis(true, how);
      await at.analysis(false, how);
      expect(at.news()).toEqual([]);
      expect(at.spoken()).toEqual([]);
    },
  );

  test.each(["swap", "same connection"] as const)(
    "tells once what ended during it (%s)",
    async (how) => {
      const at = await mac();
      await at.call();
      const ends = await at.delegate(["fails", "fails"]);
      await at.hangUp();
      await at.call();
      at.says("Hello again", "user");
      await at.analysis(true, how);
      await ends();
      expect(at.news()).toEqual([]);
      for (const isLast of [how === "swap", true]) {
        await at.analysis(false, how);
        expect(at.news()).toMatchObject([{ brief: expect.stringContaining(BROKEN) }]);
        if (isLast) break;
        await at.analysis(true, how);
      }
    },
  );
});

test.each([
  ["and not why", "kept-out", 1],
  ["with the reason", undefined, 0],
] as const)(
  "a call that starts knowing that a job failed, %s, leaves this many alerts",
  async (_what, sources, alerts) => {
    const at = await mac();
    await at.call();
    const ends = await at.delegate(["fails", "fails"]);
    if (sources) recordTaskSources(at.ledger.database, "mac", at.taskId(), sources);
    await at.hangUp();
    at.says("Talk to you later");
    // It fails while the next call is set up, whose start then has it.
    const { promise, resolve } = Promise.withResolvers<void>();
    Object.assign(at.realtime, { mayAnswer: promise, readsAgain: true });
    const isUp = at.call();
    await until(() => at.realtime.created.length === 2);
    await ends();
    resolve();
    await isUp;
    expect(at.news()).toEqual([]);
    at.says("The hotels did not work out.");
    await at.hangUp();
    await at.settled();
    expect(at.alerts()).toHaveLength(alerts);
  },
);

test("a caller who is on the line hears nothing of the owner's work", async () => {
  const at = await mac();
  await at.call();
  const ends = await at.delegate(["fails", "fails"]);
  await at.hangUp();
  at.realtime.current = "rtc_caller";
  await at.phoneCall("mac", at.desk.socket.epoch);
  await ends();
  expect(at.spoken()).toEqual([]);
  expect(at.news()).toEqual([]);
});

describe("after a job of an ended call that has no result", () => {
  test("the next call starts with the reason", async () => {
    const at = await failed();
    await at.call();
    // Read once more when the call is offered.
    expect(at.realtime.created.at(-1)!.current!()!.contextSnapshot!.tasks).toEqual(tasks(at));
    expect(tasks(at)).toMatchObject([
      {
        status: "failed",
        title: "Compare three hotels",
        summary: `${FAILED} Reason: ${BROKEN}`,
      },
    ]);
  });

  test("the next typed request brings it once, and names what was asked for", async () => {
    const at = await failed();
    const first = await at.desk.say("plan", "What about the hotels?", [], []);
    const [told] = first.map(({ text }) => text);
    expect(told).toContain('Compare three hotels\\", asked for on a call. The work ended before');
    expect(told).toContain(BROKEN);
    const [later] = await at.desk.say("later", "Thanks", [], []);
    expect(later!.text.split(BROKEN)).toHaveLength(told!.split(BROKEN).length);
  });

  test("a job that drew on something that is kept out is told without its reason or name", async () => {
    const at = await failed("kept-out");
    const [request] = await at.desk.say("plan", "What about it?", [], []);
    expect(request!.text).toContain(
      "Something that a call asked for, which is not repeated here. The work ended before",
    );
    expect(request!.text).not.toContain(BROKEN);
    await at.call();
    const task = tasks(at).find(({ status }) => status === "failed");
    expect(task).not.toHaveProperty("summary");
  });

  test("one that the daemon stopped never reads as cancelled", async () => {
    const at = await mac();
    await at.call();
    await at.delegate([]);
    await at.hangUp();
    await at.restart();
    await at.reconnect();
    await at.call();
    expect(tasks(at)[0]!.summary).toContain("The owner did not cancel it. Reason: ");
    expect(tasks(at)[0]!.summary).toContain("Overseer restarted");
  });
});
