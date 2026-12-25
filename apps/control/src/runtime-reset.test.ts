import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { until } from "@overseer/test-support";
import { CallEpisodeStore } from "./call-episodes.ts";
import { Ledger } from "./ledger.ts";
import { LiveContextBriefingBuilder } from "./live-context-briefing.ts";
import { liveCalls } from "./live-context-test-support.ts";
import { exchange, saveCall, startSession } from "./main-conversation-fixture.ts";
import { resetCommand } from "./runtime-fixture.ts";

const HOME = "home";
const SOURCE = "workshop";
let ledger: Ledger;
beforeEach(() => {
  ledger = new Ledger(":memory:");
  startSession(ledger, SOURCE);
  startSession(ledger, HOME);
});
afterEach(() => ledger.close());

type Daemon = Awaited<ReturnType<typeof liveCalls>>;
/** The owner clears the conversation on the desktop. */
const clear = async ({ desktop }: Daemon) => {
  desktop.send(resetCommand(HOME, desktop.epoch));
  await until(() => ledger.operatorGeneration(HOME)?.threadGeneration === 2);
};
/** Reaches a point, and waits there until it is let go on. */
const gate = () => {
  const reached = Promise.withResolvers<void>();
  const open = Promise.withResolvers<void>();
  let isFirst = true;
  return {
    reached: reached.promise,
    open: open.resolve,
    async pass() {
      if (!isFirst) return;
      isFirst = false;
      reached.resolve();
      await open.promise;
    },
  };
};

test.each(["its briefing is prepared", "its audio is negotiated"])(
  "a call that a Reset overtakes while %s offers nothing, and the next one starts afresh",
  async (moment) => {
    exchange(ledger, HOME, "What is the surprise?", "A kayak.");
    const held = gate();
    const prepare = LiveContextBriefingBuilder.prototype.prepareOwnerBriefing;
    const isBriefing = moment.includes("briefing");
    const briefing = spyOn(
      LiveContextBriefingBuilder.prototype,
      "prepareOwnerBriefing",
    ).mockImplementation(async function (this: LiveContextBriefingBuilder, input) {
      if (isBriefing) await held.pass();
      return prepare.call(this, input);
    });
    const offers: unknown[] = [];
    const daemon = await liveCalls(ledger, HOME, {
      async createCall({ current }) {
        if (!isBriefing) await held.pass();
        // As the gateway does, right before the offer.
        const start = current!();
        if (!start) throw new Error("The conversation changed while the call was starting");
        offers.push(start);
        return { answerSdp: "v=0\r\nanswer", providerSessionId: "live-leg" };
      },
    });
    try {
      const overtaken = daemon.start();
      await held.reached;
      await clear(daemon);
      held.open();
      expect((await overtaken).ok).toBe(false);
      expect(offers).toEqual([]);

      expect((await daemon.start()).status).toBe(200);
      expect(offers).toHaveLength(1);
      expect(JSON.stringify(offers)).not.toContain("kayak");
    } finally {
      held.open();
      briefing.mockRestore();
      await daemon.close();
    }
  },
);

test("a call goes no further if what it was told at its start cannot be recorded", async () => {
  const { refId, createdAt } = saveCall(ledger, SOURCE, "kayak");
  new CallEpisodeStore(ledger.database).save({
    episodeId: refId,
    voiceSessionId: SOURCE,
    providerSessionId: "workshop-leg",
    startedAt: createdAt,
    endedAt: createdAt,
    registerArc: "friendly",
    summary: "They hid the kayak.",
    openLoops: [],
    topics: ["kayak"],
    turnCount: 2,
    source: "deterministic",
  });
  ledger.database.exec(`
    CREATE TRIGGER full BEFORE INSERT ON call_reads BEGIN SELECT RAISE(ABORT, 'full'); END
  `);
  const errors: string[] = [];
  const daemon = await liveCalls(ledger, HOME, { onError: (error) => errors.push(String(error)) });
  try {
    expect((await daemon.start()).ok).toBe(false);
    expect(errors.join()).toContain("full");
    ledger.database.exec("DROP TRIGGER full");
    expect((await daemon.start()).status).toBe(200);
  } finally {
    await daemon.close();
  }
});

test("a call goes on being told of other calls after a Reset, but not what it looked up before", async () => {
  const waiting: { brief: string; isCurrent?: () => boolean }[] = [];
  const daemon = await liveCalls(ledger, HOME, {
    addBackground: (input) => void waiting.push(input),
  });
  const { runtime } = daemon;
  const call = { voiceSessionId: HOME, providerSessionId: "live-leg" };
  const recall = (topic: string) =>
    runtime.handleOpenAiMemoryRecall({ ...call, conversation: `What about the ${topic}?` });
  const isTold = (topic: string) =>
    waiting.some(({ brief, isCurrent }) => brief.includes(topic) && isCurrent?.() !== false);
  try {
    expect((await daemon.start()).status).toBe(200);
    saveCall(ledger, SOURCE, "kayak");
    recall("kayak");
    runtime.handleOpenAiContextCompacted(call);
    const before = waiting.filter(({ brief }) => brief.includes("kayak"));
    expect(before.length).toBeGreaterThan(1);

    await clear(daemon);
    expect(isTold("kayak")).toBe(false);

    saveCall(ledger, SOURCE, "sunflower");
    recall("sunflower");
    expect(isTold("sunflower")).toBe(true);
    waiting.length = 0;
    runtime.handleOpenAiContextCompacted(call);
    expect(isTold("sunflower")).toBe(true);
  } finally {
    await daemon.close();
  }
});
