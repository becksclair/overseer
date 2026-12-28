/**
 * What she reads when something was saved for the owner while she was speaking: she can have only
 * promised it in that turn, or gone on to say that it is done. Whether to say so is hers.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { FakeSocket } from "./gateway-fixture.ts";
import { OpenAiLiveGateway, openAiPrompts } from "./index.ts";
import type { HeardJudge, HeardVerdict } from "./intent.ts";

ownClock();

const open: OpenAiLiveGateway[] = [];
afterEach(() => {
  for (const gateway of open.splice(0)) gateway.closeAll();
});

const RULE = "Done: changed among their standing rules, which now have “Half an hour before”.";
const TULIPS = "Done: the reminder “Water the tulips” was saved.";
const noted = (...facts: string[]) =>
  openAiPrompts("en").functionOutput.savedWhileSpeaking(facts.join("\n"));

type Asked = Parameters<HeardJudge>[0];
type Said = { verdict: HeardVerdict; settledIn?: number };
/** Only what the owner said is asked about, so this is whether they want to hear of it. */
const isOfWish = ({ dialogue, unread }: Asked) =>
  unread!.every((turns) => turns.every((turn) => dialogue[turn]!.role === "user"));

async function call({
  /** What the judge finds in their own words. */
  wish = () => ({ verdict: "awaited" }),
  /** What it finds later, of what they have heard. */
  heard = () => ({ verdict: "awaited" }),
  isLeaving = () => false,
  language = "en",
}: {
  wish?: (asked: Asked) => Said | Promise<Said>;
  heard?: (result: string) => Said;
  isLeaving?: () => boolean;
  language?: "en" | "es-ES";
} = {}) {
  let socket = new FakeSocket();
  const sent: { kind: string; content: string }[] = [];
  const wishes: Asked[] = [];
  const startedAt = Date.now();
  const now = () => Date.now() - startedAt;
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    classify: async () => "none",
    judgeOpenTurn: async () => false,
    judgeHeard: async (input) => {
      const isWish = !input.isReplyDue && !input.compare;
      if (isWish) wishes.push(input);
      const said = await Promise.all(
        input.results.map(({ text }) => (isWish ? wish(input) : heard(text))),
      );
      return {
        verdicts: said.map(({ verdict }) => verdict),
        settledIn: said.map(({ settledIn }) => settledIn),
        isMissed: said.map(({ verdict }) => verdict === "awaited"),
        mayBegin: true,
        ...(input.isReplyDue && { mayAdd: true, isLeaving: isLeaving() }),
      };
    },
    onFunctionCall: async () => {},
    onError: () => {},
    fetch: async () =>
      Response.json({ session: { id: "provider" }, transport: { sdp: "v=0\r\n" } }),
    socketFactory: async () => {
      const line = (socket = new FakeSocket());
      const { send } = socket;
      socket.send = (raw) => {
        send.call(line, raw);
        const { type, content, event_id } = JSON.parse(raw) as Record<string, unknown>;
        const kind = /^session\.(\w+)\.append$/u.exec(String(type))?.[1];
        if (!kind) return;
        sent.push({ kind, content: String(content) });
        // Live takes it, and says where on its clock.
        const taken = { type: `${type}ed`, client_event_id: event_id, start_ms: now() };
        setTimeout(() => line.emit(taken), 0);
      };
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
  });
  open.push(gateway);
  const connect = async (isMediaReconnect: boolean) => {
    await gateway.createCall({
      voiceSessionId: "session",
      sdp: "v=0\r\n",
      isMediaReconnect,
      callDevice: { kind: "desktop" },
      persona: {
        effectiveLiveInstructions: "Be Kate.",
        assistantName: "Kate",
        voice: "marin",
        language,
      },
    });
    await Bun.sleep(10);
  };
  await connect(false);
  const talks = async (side: "input" | "output", text: string) => {
    for (const word of text.split(" ")) {
      const startMs = now();
      await Bun.sleep(300);
      socket.emit({
        type: `session.${side}_transcript.delta`,
        event_id: crypto.randomUUID(),
        delta: `${word} `,
        start_ms: startMs,
        end_ms: now(),
      });
    }
  };
  const known: Record<string, boolean[]> = {};
  const CALL = { voiceSessionId: "session", providerSessionId: "provider" };
  return {
    gateway,
    wishes,
    known,
    owner: (text: string) => talks("input", text),
    she: (text: string) => talks("output", text),
    /** Its own update goes to her at once, as while a request goes on. */
    save: (fact = RULE, key = "done:rule", isCurrent = () => true) =>
      gateway.noteWatch({
        ...CALL,
        key,
        brief: `Already done: ${fact}`,
        sources: [],
        bare: true,
        isMinor: true,
        isCurrent,
        saved: { fact, onNoted: (isNoted) => void (known[key] ??= []).push(isNoted) },
      }),
    /** The request has ended, and what it saved is followed until they have heard it. */
    follow: (fact = RULE, key = "done:rule") =>
      gateway.followResult(CALL, {
        id: `ask:${key}`,
        about: fact,
        sources: [],
        states: [],
        isPending: () => known[key]?.at(-1) !== true,
        onHeard: () => {},
        outcomeKnownAt: undefined,
      }),
    result: (summary: string, key = "done:rule") =>
      gateway.sendFunctionOutput({
        ...CALL,
        providerCallId: "ask",
        output: { status: "completed", summary },
        sources: [],
        isNotedAsSaved: () => known[key]?.at(-1) === true,
      }),
    drops: () => gateway.closeCall("session"),
    reconnects: () => connect(true),
    notes: () => sent.filter(({ content }) => / while you were speaking just now/u.test(content)),
    reminders: () => sent.filter(({ content }) => /not have heard|have not heard/u.test(content)),
    cues: () => sent.filter(({ kind }) => kind === "commentary"),
    sent,
  };
}
type Call = Awaited<ReturnType<typeof call>>;

const WISH = "From now on remind me half an hour before.";
/** Long enough for a turn to end, and for what follows from it. */
const turnEnds = () => Bun.sleep(2_000);
const longSilence = () => Bun.sleep(20_000);
/** She speaks, and something is saved after the third word. */
async function speaksOver(c: Call, text: string, save: () => unknown = c.save) {
  setTimeout(save, 1_000);
  await c.she(text);
}

describe("what is saved while she is speaking", () => {
  test.each([
    ["only promised it", "And I'll change your rule to half an hour before."],
    ["went on to confirm it", "Let me change that. Done, it is half an hour now."],
  ])("is in one silent note after a turn in which she %s", async (_, text) => {
    const c = await call();
    await c.owner(WISH);
    await turnEnds();
    await speaksOver(c, text);
    // She is not told in the middle of it.
    expect(c.notes()).toEqual([]);
    await turnEnds();
    expect(c.notes()).toEqual([{ kind: "thinking", content: noted(RULE) }]);

    await c.owner("Thanks, and what else is there?");
    await turnEnds();
    await speaksOver(c, "Nothing else for now, as far as I can see.", () => {});
    await longSilence();
    expect(c.notes()).toHaveLength(1);
    // Nothing makes her speak.
    expect(c.cues()).toEqual([]);
    expect(c.known["done:rule"]).toEqual([true]);
  });

  test("says when it was saved, and nothing of what to do with that", () => {
    expect(noted(TULIPS)).toBe(
      `This was saved while you were speaking just now, and not before: “${TULIPS}”`,
    );
    expect(openAiPrompts("es-ES").functionOutput.savedWhileSpeaking("Hecho.")).toBe(
      "Esto se ha guardado mientras hablabas hace un momento, y no antes: «Hecho.»",
    );
  });

  test("shares one note if it is several things", async () => {
    const c = await call();
    await c.owner(WISH);
    await turnEnds();
    await speaksOver(c, "I'll see to both of these for you right away.", () => {
      c.save();
      c.save(TULIPS, "done:reminder");
    });
    await turnEnds();
    expect(c.notes()).toEqual([{ kind: "thinking", content: noted(RULE, TULIPS) }]);
  });

  test("names each of many long ones, and says where one is cut", async () => {
    const c = await call();
    await c.owner(WISH);
    await turnEnds();
    const facts = ["First", "Second", "Third"].map((name) => `${name}: ${"so it is ".repeat(90)}`);
    await speaksOver(c, "I'll see to all of these for you right away.", () => {
      for (const [index, fact] of facts.entries()) c.save(fact, `done:${index}`);
    });
    await turnEnds();
    expect(c.notes()).toHaveLength(1);
    const { content } = c.notes()[0]!;
    expect(content.match(/First|Second|Third/gu)).toHaveLength(3);
    expect(content.match(/\(cut short\)/gu)).toHaveLength(3);
    expect(content).toEndWith("”");
  });
});

test.each([
  ["before she began", 0],
  ["after her last word", 1],
])("what was saved %s is no news about that turn", async (_, after) => {
  const c = await call();
  await c.owner(WISH);
  await turnEnds();
  if (!after) c.save();
  await Bun.sleep(100);
  await c.she("Half an hour before it is.");
  await Bun.sleep(100);
  if (after) c.save();
  await turnEnds();
  await c.owner("Good.");
  await turnEnds();
  await c.she("Anything else?");
  await turnEnds();
  expect(c.notes()).toEqual([]);
  expect(c.known).toEqual({});
});

describe("nothing is said of a save", () => {
  test("that was undone by the end of the turn, while the others are told", async () => {
    const c = await call();
    let holds = true;
    await c.owner(WISH);
    await turnEnds();
    await speaksOver(c, "I'll see to both of these for you right away.", () => {
      c.save(RULE, "done:rule", () => holds);
      c.save(TULIPS, "done:reminder");
      holds = false;
    });
    await turnEnds();
    expect(c.notes()).toEqual([{ kind: "thinking", content: noted(TULIPS) }]);
  });

  test.each(["withheld or undone", "changed"])(
    "that is %s while the judge is asked",
    async (what) => {
      const verdict = Promise.withResolvers<Said>();
      let holds = true;
      const c = await call({ wish: () => verdict.promise });
      await c.owner(WISH);
      await turnEnds();
      await speaksOver(c, "I'll change that for you right away.", () =>
        c.save(RULE, "done:rule", () => holds),
      );
      await turnEnds();
      expect(c.wishes).toHaveLength(1);
      // She has the later one from its own update, and was silent as it came.
      if (what === "changed") c.save(TULIPS);
      else holds = false;
      verdict.resolve({ verdict: "awaited" });
      await turnEnds();
      expect(c.notes()).toEqual([]);
    },
  );

  test("that was changed again since, but of how it is now", async () => {
    const c = await call();
    const later = RULE.replace("Half an hour", "Ten minutes");
    await c.owner(WISH);
    await turnEnds();
    await speaksOver(c, "I'll change that for you, one moment, right away.", () => {
      c.save();
      setTimeout(() => c.save(later), 600);
    });
    await turnEnds();
    expect(c.notes()).toEqual([{ kind: "thinking", content: noted(later) }]);
  });

  test("of which they want no word, going by what they said and not by what she did", async () => {
    const c = await call({ wish: () => ({ verdict: "told", settledIn: 0 }) });
    await c.owner("Half an hour before, and please say no more about it.");
    await turnEnds();
    await speaksOver(c, "Half an hour before it is, and not a word.");
    await turnEnds();
    expect(c.wishes).toHaveLength(1);
    expect(isOfWish(c.wishes[0]!)).toBe(true);
    expect(c.wishes[0]!.dialogue).toHaveLength(2);
    expect(c.notes()).toEqual([]);
    // Nor is it brought up in another way.
    c.follow();
    await c.owner("So, about lunch.");
    await longSilence();
    expect(c.reminders()).toEqual([]);
  });
});

test("a judge that fails or is in doubt keeps nothing from her", async () => {
  for (const wish of [
    () => Promise.reject(new Error("Down")),
    (): Said => ({ verdict: "likely_told", settledIn: 0 }),
  ]) {
    const c = await call({ wish });
    await c.owner(WISH);
    await turnEnds();
    await speaksOver(c, "I'll change that for you right away.");
    await turnEnds();
    expect(c.notes()).toHaveLength(1);
  }
});

describe("a connection that ends", () => {
  test("does not bring the note back on the next one", async () => {
    const c = await call();
    await c.owner(WISH);
    await turnEnds();
    await speaksOver(c, "I'll change that for you right away.");
    await turnEnds();
    expect(c.notes()).toHaveLength(1);
    void c.drops();
    await c.reconnects();
    await c.owner("Are you there?");
    await turnEnds();
    await c.she("I am, and I can hear you well.");
    await turnEnds();
    expect(c.notes()).toHaveLength(1);
  });

  test("before she could read it leaves the save to be followed like any other", async () => {
    const verdict = Promise.withResolvers<Said>();
    const c = await call({ wish: () => verdict.promise });
    await c.owner(WISH);
    await turnEnds();
    await speaksOver(c, "I'll change that for you right away.");
    await turnEnds();
    void c.drops();
    await c.reconnects();
    verdict.resolve({ verdict: "awaited" });
    await turnEnds();
    expect(c.notes()).toEqual([]);
    expect(c.known["done:rule"]).toEqual([true, false]);
  });
});

/** She was noted of a save. Then its request ends, and they talk on and say goodbye. */
async function goesOn(c: Call, summary: string) {
  await c.owner(WISH);
  await turnEnds();
  await speaksOver(c, "I'll change that for you right away.", () => {
    c.save();
    c.follow();
  });
  await turnEnds();
  await c.result(summary);
  const given = c.cues().length;
  for (const words of ["So, about lunch.", "I will be late.", "Bye then."]) {
    await c.owner(words);
    await turnEnds();
    await c.she("All right.");
    await turnEnds();
  }
  await longSilence();
  return c.cues().length - given;
}

describe("the judge of what they have heard", () => {
  test.each([false, true])(
    "reminds her of nothing that the note told her, also as they leave (%p)",
    async (leaves) => {
      const c = await call({ heard: () => ({ verdict: "done" }), isLeaving: () => leaves });
      expect(await goesOn(c, "I changed the rule.")).toBe(0);
      expect(c.notes()).toHaveLength(1);
      expect(c.reminders()).toEqual([]);
    },
  );

  test("still reminds her of a result that says more than that", async () => {
    const c = await call();
    await goesOn(c, "I changed the rule, but lunch is at two already.");
    expect(c.notes()).toHaveLength(1);
    expect(c.reminders().length).toBeGreaterThan(0);
    expect(c.reminders().every(({ content }) => content.includes("lunch is at two"))).toBe(true);
  });
});
