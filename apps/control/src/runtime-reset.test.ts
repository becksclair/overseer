import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { until } from "@overseer/test-support";
import { CallEpisodeStore } from "./call-episodes.ts";
import { legLimit } from "./call-limits.ts";
import { Ledger } from "./ledger.ts";
import { withdrawPointer } from "./leg-reads.ts";
import {
  LiveContextBriefingBuilder,
  STARTUP_HINDSIGHT_DOSSIER_QUERY,
} from "./live-context-briefing.ts";
import { liveCalls } from "./live-context-test-support.ts";
import {
  beginDeletion,
  exchange,
  reset,
  saveCall,
  startSession,
} from "./main-conversation-fixture.ts";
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

/** A call that ended in the other session, with a recap that later calls are told. */
const saveRecap = () => {
  const recap = saveCall(ledger, SOURCE, "kayak");
  new CallEpisodeStore(ledger.database).save({
    episodeId: recap.refId,
    voiceSessionId: SOURCE,
    providerSessionId: "workshop-leg",
    startedAt: recap.createdAt,
    endedAt: recap.createdAt,
    registerArc: "friendly",
    summary: "They hid the kayak.",
    openLoops: [],
    topics: ["kayak"],
    turnCount: 2,
    source: "deterministic",
  });
  return recap;
};
/** Up to where a call is told on: the owner's words, and her replies. */
const limitOf = (leg: string) => {
  const { user, keptOut } = legLimit(ledger.database, HOME, leg);
  return { owner: user < Infinity, replies: keptOut < Infinity };
};

test.each<[string, (pointerId: string) => void, { owner: boolean; replies: boolean }]>([
  ["is Reset", () => reset(ledger, SOURCE), { owner: true, replies: true }],
  ["is deleted", () => beginDeletion(ledger, HOME, SOURCE)(), { owner: true, replies: true }],
  ["leaves memory", () => ledger.conversation.withhold(SOURCE), { owner: true, replies: true }],
  [
    "turns out to be about a camera",
    (pointerId) => withdrawPointer(ledger.database, pointerId),
    { owner: false, replies: true },
  ],
])(
  "a call that was offered the recap of a session is limited if that %s before it is accepted",
  async (_what, takeBack, limit) => {
    const { pointerId } = saveRecap();
    let told = "";
    const daemon = await liveCalls(ledger, HOME, {
      async createCall({ current }) {
        told = JSON.stringify(current!());
        takeBack(pointerId);
        return { answerSdp: "v=0\r\nanswer", providerSessionId: "live-leg" };
      },
    });
    try {
      expect((await daemon.start()).status).toBe(200);
      expect(told).toContain("They hid the kayak.");
      expect(limitOf("live-leg")).toEqual(limit);
    } finally {
      await daemon.close();
    }
  },
);

test("a call that is offered nothing of a session any more is not limited by its Reset", async () => {
  saveRecap();
  let told = "";
  const daemon = await liveCalls(ledger, HOME, {
    async createCall({ persona, current }) {
      expect(persona.effectiveLiveInstructions).toContain("They hid the kayak.");
      reset(ledger, SOURCE);
      told = JSON.stringify(current!());
      reset(ledger, SOURCE);
      return { answerSdp: "v=0\r\nanswer", providerSessionId: "live-leg" };
    },
  });
  try {
    expect((await daemon.start()).status).toBe(200);
    expect(told).not.toContain("kayak");
    expect(limitOf("live-leg")).toEqual({ owner: false, replies: false });
  } finally {
    await daemon.close();
  }
});

test("a Reset reaches a call that was up when the daemon began again", async () => {
  saveRecap();
  const first = await liveCalls(ledger, HOME);
  expect((await first.start()).status).toBe(200);
  await first.close();
  const second = await liveCalls(ledger, HOME);
  try {
    reset(ledger, SOURCE);
    expect(limitOf("live-leg")).toEqual({ owner: true, replies: true });
  } finally {
    await second.close();
  }
});

test("a call goes no further if what it was told at its start cannot be recorded", async () => {
  saveRecap();
  ledger.database.exec(`
    CREATE TRIGGER full BEFORE INSERT ON call_told BEGIN SELECT RAISE(ABORT, 'full'); END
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

/** A call whose searches of memory for what is said are answered by hand. */
async function searching() {
  const searches: { query: string; signal: AbortSignal; answer: (text?: string) => void }[] = [];
  const told: string[] = [];
  const daemon = await liveCalls(ledger, HOME, {
    async recallBackground(query, { signal } = {}) {
      if (query === STARTUP_HINDSIGHT_DOSSIER_QUERY) return [];
      const answer = Promise.withResolvers<string | undefined>();
      searches.push({ query, signal: signal!, answer: answer.resolve });
      signal!.addEventListener("abort", () => answer.reject(signal!.reason), { once: true });
      const text = await answer.promise;
      return text ? [{ text, domain: "private:kate-dev" }] : [];
    },
    addBackground({ brief, isCurrent }) {
      if (brief.startsWith("Recalled memories") && isCurrent?.()) told.push(brief);
    },
  });
  expect((await daemon.start()).status).toBe(200);
  const say = (words: string) =>
    daemon.runtime.handleOpenAiMemoryRecall({
      voiceSessionId: HOME,
      providerSessionId: "live-leg",
      conversation: `Her: ${words}`,
    });
  return { daemon, searches, told, say };
}

test("memory is searched once at a time, and then for all that was said meanwhile", async () => {
  const { daemon, searches, told, say } = await searching();
  try {
    say("The lantern is broken");
    for (const words of ["When is my flight?", "Okay", "Okay"]) say(words);
    expect(searches.map(({ query }) => query)).toEqual(["The lantern is broken"]);

    searches[0]!.answer("The lantern hangs in the shed.");
    await until(() => searches.length === 2);
    expect(searches[1]!.query).toBe("When is my flight?\nOkay");
    // By now something else was said, and the text does not claim otherwise.
    expect(told).toEqual([
      "Recalled memories relevant to something Bex said earlier in this call:\n- (memory) The lantern hangs in the shed.",
    ]);
    searches[1]!.answer("The flight is on Thursday.");
    await until(() => told.length === 2);
    say("Good night");
    await until(() => searches.length === 3);
    expect(searches[2]!.query).toBe("Good night");
  } finally {
    await daemon.close();
  }
});

test.each(["a Reset", "a hangup"])(
  "%s ends the search of memory and what waits for it",
  async (end) => {
    const { daemon, searches, told, say } = await searching();
    try {
      say("Where is the kayak?");
      say("And the lantern?");
      expect(searches).toHaveLength(1);
      if (end === "a Reset") await clear(daemon);
      else expect((await daemon.end()).ok).toBe(true);
      await until(() => searches[0]!.signal.aborted);

      if (end === "a Reset") {
        say("Good morning");
        await until(() => searches.length === 2);
        expect(searches[1]!.query).toBe("Good morning");
      } else expect(searches).toHaveLength(1);
      expect(told).toEqual([]);
    } finally {
      await daemon.close();
    }
  },
);

test("the end of a memory that was cut at the start of a call is told when it is asked about", async () => {
  const chat = "We talked about the shelves, the lamp and the garden for a while. ".repeat(20);
  const long = Array.from({ length: 12 }, (_, id) => ({
    text: `Talk ${id}. ${chat}The flight of talk ${id} moved.`,
    domain: "private:kate-dev",
    eventTime: "2026-03-04T10:00:00Z",
    heard: true as const,
  }));
  let atStart = "";
  const after: string[] = [];
  const daemon = await liveCalls(ledger, HOME, {
    async recallBackground(query) {
      // The one that is asked for, then those nearest to it.
      const asked = Number(/Talk (\d+)\?$/.exec(query)?.[1] ?? 0);
      const distance = (talk: (typeof long)[number]) => Math.abs(long.indexOf(talk) - asked);
      return long.toSorted((a, b) => distance(a) - distance(b));
    },
    async createCall({ current }) {
      atStart = JSON.stringify(current!());
      return { answerSdp: "v=0\r\nanswer", providerSessionId: "live-leg" };
    },
    addBackground: ({ brief }) => void after.push(brief),
  });
  const heard = () => [atStart, ...after].join("\n");
  try {
    expect((await daemon.start()).status).toBe(200);
    // The first is in the instructions, and the last had no room there and follows them.
    expect(atStart).toContain("cut short, there is more) Talk 0.");
    expect(atStart).not.toContain("Talk 11.");
    await until(() => after.some((brief) => brief.includes("cut short, there is more) Talk 11.")));
    for (const id of [0, 11]) {
      expect(heard()).not.toContain(`The flight of talk ${id} moved.`);
      daemon.runtime.handleOpenAiMemoryRecall({
        voiceSessionId: HOME,
        providerSessionId: "live-leg",
        conversation: `Her: What was in Talk ${id}?`,
      });
      await until(() => heard().includes(`The flight of talk ${id} moved.`));
    }
  } finally {
    await daemon.close();
  }
});

test.each(["lost media", "Analysis"])(
  "a memory is told again to the connection that comes after %s",
  async (why) => {
    const chat = "We talked about the shelves, the lamp and the garden for a while. ".repeat(20);
    const found = [7, 8].map((id) => ({
      text: `Talk ${id}. ${chat}The flight of talk ${id} moved.`,
    }));
    const told: { providerSessionId: string; brief: string }[] = [];
    let legs = 0;
    const daemon = await liveCalls(ledger, HOME, {
      recallBackground: async (query) => (query === STARTUP_HINDSIGHT_DOSSIER_QUERY ? [] : found),
      createCall: async ({ analysisSwap }) => ({
        answerSdp: "v=0\r\nanswer",
        providerSessionId: `leg-${++legs}`,
        ...(analysisSwap && { replacedProviderSessionId: `leg-${legs - 1}` }),
      }),
      addBackground: (note) => void told.push(note),
    });
    /** Both are cut at first, and the best match is whole once it is found again. */
    const hearsAll = async () => {
      const providerSessionId = `leg-${legs}`;
      const heard = (words: string) =>
        told.some(
          (note) => note.providerSessionId === providerSessionId && note.brief.includes(words),
        );
      const ask = (question: string) =>
        daemon.runtime.handleOpenAiMemoryRecall({
          voiceSessionId: HOME,
          providerSessionId,
          conversation: `Her: ${question}`,
        });
      ask("What was in Talk 7?");
      await until(() => heard("cut short, there is more) Talk 7."));
      ask("And how did Talk 7 end?");
      await until(() => heard("The flight of talk 7 moved."));
    };
    try {
      expect((await daemon.start()).status).toBe(200);
      await hearsAll();
      if (why === "lost media") {
        expect((await daemon.end("media-recovery")).ok).toBe(true);
        expect((await daemon.start()).status).toBe(200);
      } else
        for (const analysisSwap of ["enter", "exit"] as const)
          expect((await daemon.start({ analysisSwap })).status).toBe(200);
      await hearsAll();
    } finally {
      await daemon.close();
    }
  },
);

test("a search of memory that ignores its signal does not hold up the next one", async () => {
  const limits: AbortController[] = [];
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() => {
    limits.push(new AbortController());
    return limits.at(-1)!.signal;
  });
  const searches: string[] = [];
  const daemon = await liveCalls(ledger, HOME, {
    async recallBackground(query) {
      searches.push(query);
      return query.includes("lantern") ? new Promise<never>(() => {}) : [];
    },
  });
  const say = (words: string) =>
    daemon.runtime.handleOpenAiMemoryRecall({
      voiceSessionId: HOME,
      providerSessionId: "live-leg",
      conversation: `Her: ${words}`,
    });
  try {
    expect((await daemon.start()).status).toBe(200);
    say("Where is the lantern?");
    const limit = limits.at(-1)!;
    say("And the kayak?");
    expect(searches.at(-1)).toBe("Where is the lantern?");
    limit.abort();
    await until(() => searches.at(-1) === "And the kayak?");
  } finally {
    timeout.mockRestore();
    await daemon.close();
  }
});
