/**
 * What came back from the camera, a screen or the Mac is for this call alone, so nobody can judge
 * whether the owner heard it. Only the times count.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { FakeSocket } from "./gateway-fixture.ts";
import { type LiveTurn, type LookKind, OpenAiLiveGateway, type VisualQuestion } from "./index.ts";
import { UnheardLooks } from "./unheard-looks.ts";

ownClock();

const SESSION = "session";
const ASKED = "What does the label say?";
const SEEN = "It says 4711 Rosenweg.";
/** How each kind of look comes about. */
const KINDS = ["camera", "capture", "phone screen", "Mac window", "Mac task"] as const;
type Kind = (typeof KINDS)[number];
const isMac = (kind: Kind) => kind.startsWith("Mac");

type Talk = readonly [who: "she" | "they", startMs: number, endMs: number];
type Said = readonly [startMs: number, endMs: number, words: string];

const open: OpenAiLiveGateway[] = [];
afterEach(() => {
  for (const gateway of open.splice(0)) gateway.closeAll();
});

async function call(
  kind: Kind,
  {
    answersLate = true,
    isOpen = () => true,
    generation,
    leftOpen,
    onLooks,
  }: {
    answersLate?: boolean;
    /** What an earlier process had stored of this call, which goes on here. */
    leftOpen?: readonly LookKind[];
    onLooks?: Parameters<OpenAiLiveGateway["setLooksObserver"]>[0];
    isOpen?: () => boolean | Promise<boolean>;
    generation?: number;
  } = {},
) {
  const sockets: FakeSocket[] = [];
  const questions: VisualQuestion[] = [];
  const judged: unknown[] = [];
  const turns: LiveTurn[] = [];
  const log: unknown[] = [];
  const mode = { "Mac window": "read", "Mac task": "on" }[kind as string] as "read" | "on";
  let isLook = true;
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    classify: async () => (!isLook ? "none" : kind === "Mac task" ? "desktop" : "visual"),
    judgeScreen: async () => "screen",
    judgeOpenTurn: async (input) => (judged.push(input), isOpen()),
    judgeHeard: async (input) => {
      judged.push(input);
      return { verdicts: input.results.map(() => "awaited" as const), mayBegin: true };
    },
    onVisualQuestion: (question) => void questions.push(question),
    onDesktopRequest: (question) => void questions.push(question),
    canInspectScreen: () => kind === "capture",
    cameraOn: () => kind === "camera",
    ...(isMac(kind) && { desktopMode: () => mode }),
    snapshotConnectionEpoch: () => 1,
    onFunctionCall: async () => {},
    onDiagnostic: (event) => log.push(event),
    onTurn: (turn) => void turns.push(turn),
    fetch: async () =>
      Response.json({
        session: { id: `live_${sockets.length + 1}` },
        transport: { sdp: "v=0\r\n" },
      }),
    socketFactory: async () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
  });
  open.push(gateway);
  // Not the gateway's own object of the call, which holds all of it.
  gateway.setLooksObserver(
    onLooks &&
      (({ voiceSessionId, providerSessionId }, looks) =>
        onLooks({ voiceSessionId, providerSessionId }, looks)),
  );
  const connect = (isMediaReconnect = false, analysisSwap?: "enter" | "exit") =>
    gateway.createCall({
      voiceSessionId: SESSION,
      sdp: "v=0\r\n",
      isMediaReconnect,
      stillUnheard: leftOpen && (() => ({ answers: [], looks: leftOpen })),
      supportsAnalysisSwap: true,
      ...(analysisSwap && { analysisSwap }),
      callDevice: { kind: "desktop" },
      persona: { effectiveLiveInstructions: "Be Kate.", assistantName: "Kate", voice: "marin" },
    });
  await connect(leftOpen !== undefined);
  const socket = () => sockets.at(-1)!;
  const speaks = (side: "input" | "output") => (startMs: number, endMs: number, delta: string) =>
    socket().emit({
      type: `session.${side}_transcript.delta`,
      event_id: crypto.randomUUID(),
      delta,
      start_ms: startMs,
      end_ms: endMs,
    });
  const owner = speaks("input");
  const she = speaks("output");
  const talkOf = { she, they: owner };
  const placed = new Set<unknown>();
  const arm = () =>
    gateway.armVisualSnapshot({
      voiceSessionId: SESSION,
      armedUntil: Date.now() + 10_000,
      generation,
    });
  if (kind === "capture") arm();
  if (kind === "phone screen")
    gateway.offerAndroidScreen(SESSION, "live_1", {
      connectionEpoch: 1,
      signal: new AbortController().signal,
      finish: () => {},
      read: async () => SEEN,
    });
  owner(100, 900, ASKED);
  socket().emit({ type: "session.delegation.created", event_id: "d", delegation: { id: "d" } });
  await turnEnds();
  expect(questions).toHaveLength(1);
  isLook = false;
  const contents = (type: string) =>
    socket().sent.flatMap((sent) =>
      sent.type === `session.${type}.append` ? [String(sent.content)] : [],
    );
  const c = {
    gateway,
    judged,
    turns,
    log,
    owner,
    she,
    /** She talks from one time to the other, in pieces as short as those of Live, and they too. */
    talk(from: number, to: number, theirs: readonly Said[]) {
      const left = [...theirs];
      for (let at = from; at < to; at += 200) {
        while (left[0] && left[0][0] <= at) owner(...left.shift()!);
        she(at, at + 200, "Rosenweg ");
      }
      for (const said of left) owner(...said);
    },
    /** Who speaks from when to when, in pieces as short as those of Live. */
    exchange(said: readonly Talk[]) {
      const pieces = said.flatMap(([who, from, to]) =>
        Array.from({ length: Math.ceil((to - from) / 200) }, (_, index) => {
          const at = from + index * 200;
          return { who, at, until: Math.min(at + 200, to) };
        }),
      );
      for (const { who, at, until } of pieces.toSorted((a, b) => a.at - b.at))
        talkOf[who](at, until, "Rosenweg ");
    },
    /** They ask about a second capture. */
    asksAgain(startMs: number, endMs: number, question: string) {
      arm();
      c.wantsLook(startMs, endMs, question);
    },
    wantsLook(startMs: number, endMs: number, question: string) {
      isLook = true;
      owner(startMs, endMs, question);
    },
    answer: (which = 0, summary = SEEN) =>
      gateway.deliverVisualAnswer({
        voiceSessionId: SESSION,
        providerSessionId: "live_1",
        turnId: questions[which]!.turnId,
        summary,
        hostLabel: "observed",
      }),
    /** Live puts what it was sent at `atMs` of the call. */
    place(atMs: number) {
      for (const { type, event_id } of socket().sent)
        if (/commentary|thinking/.test(String(type)) && !placed.has(event_id)) {
          placed.add(event_id);
          socket().emit({ type: `${type}ed`, client_event_id: event_id, start_ms: atMs });
        }
    },
    async replace(between = () => {}) {
      void gateway.closeCall(SESSION);
      between();
      await connect(true);
    },
    /** Into Analysis Mode and out again, each on a connection of its own. */
    async analysis() {
      gateway.setAnalysisMode(SESSION, true, { source: "ui" });
      // An app with one connection ends it before it makes the next one.
      if (isMac(kind)) socket().emit({ type: "session.closed", event_id: "closed" });
      await connect(false, "enter");
      owner(100, 900, "Why was that slow?");
      await turnEnds();
      expect(c.notes()).toEqual([]);
      gateway.setAnalysisMode(SESSION, false, { source: "ui" });
      await connect(false, "exit");
    },
    given: () => contents("commentary").filter((text) => text.includes(SEEN)),
    said: () => contents("commentary"),
    silent: () => contents("thinking").filter((text) => text.includes(SEEN)),
    notes: () => contents("thinking").filter((text) => /may not have heard/u.test(text)),
  };
  if (!answersLate) return c;
  c.answer();
  c.place(5_000);
  expect(c.given()).toHaveLength(1);
  return c;
}

const turnEnds = () => Bun.sleep(4_000);
const longSilence = () => Bun.sleep(20_000);

/** They talk over the answer, and she reads that they may have missed it. */
const noted = async (kind: Kind) => {
  const c = await call(kind);
  c.talk(5_000, 7_000, [[5_600, 7_500, "Nora wrote about lunch."]]);
  await turnEnds();
  c.owner(30_000, 31_000, "What a day.");
  await turnEnds();
  expect(c.notes()).toHaveLength(1);
  /** What the app gets of her turn: nothing of one that may be about a Mac. */
  const published = (words: string) => c.turns.filter(({ text }) => text === words);
  return {
    ...c,
    async isKeptBack(words: string) {
      await turnEnds();
      if (isMac(kind)) expect(published(words)).toEqual([]);
      else expect(published(words)).toMatchObject([{ visual: true, sources: "kept-out" }]);
    },
    async isPublished(words: string) {
      await turnEnds();
      expect(published(words)).toHaveLength(1);
      expect(published(words)[0]!.visual).toBeFalsy();
    },
  };
};

describe.each([...KINDS])("what came back from a look (%s)", (kind) => {
  test("is noted once at their next words if she never said it", async () => {
    const c = await call(kind);
    await longSilence();
    expect(c.notes()).toEqual([]);
    c.owner(30_000, 31_000, "What a day.");
    expect(c.notes()).toEqual([expect.stringContaining(ASKED)]);
    expect(c.notes()[0]).not.toContain("4711");
    await turnEnds();
    c.owner(40_000, 41_000, "And so on.");
    await turnEnds();
    expect(c.notes()).toHaveLength(1);
    // No judge gets to see it, and the log holds only the length of the note.
    expect(c.judged).toEqual([]);
    expect(JSON.stringify(c.log)).not.toContain("may not have heard");
  });

  test("is not noted if she said something after it that they could hear", async () => {
    const c = await call(kind);
    c.she(5_500, 7_000, "It is 4711 Rosenweg.");
    await turnEnds();
    c.owner(10_000, 11_000, "Thank you.");
    await turnEnds();
    expect(c.notes()).toEqual([]);
  });

  test("stays told when they talk over what she says later", async () => {
    const c = await call(kind);
    c.she(5_500, 7_000, "It is 4711 Rosenweg.");
    await turnEnds();
    c.owner(10_000, 11_000, "Thank you.");
    await turnEnds();
    c.talk(12_000, 14_000, [[12_300, 14_500, "Nora wrote about lunch."]]);
    await turnEnds();
    c.owner(20_000, 21_000, "So.");
    await turnEnds();
    expect(c.notes()).toEqual([]);
  });

  test("is not taken for told by what she said before it reached her", async () => {
    const c = await call(kind, { answersLate: false });
    c.answer();
    c.she(3_000, 4_000, "One moment.");
    c.place(5_000);
    await turnEnds();
    c.owner(10_000, 11_000, "So.");
    expect(c.notes()).toHaveLength(1);
  });

  test("is noted if they talked over her", async () => {
    const c = await call(kind);
    c.she(5_500, 7_000, "It is 4711 Rosenweg.");
    c.owner(5_800, 7_500, "Nora wrote about lunch.");
    await turnEnds();
    c.owner(10_000, 11_000, "So.");
    await turnEnds();
    expect(c.notes()).toHaveLength(1);
  });

  test.each<[string, number, readonly Said[]]>([
    ["thanked her on her last word", 15_000, [[14_900, 15_800, "Yes, thank you."]]],
    ["hummed along once", 15_000, [[9_100, 9_300, "Mhm."]]],
    ["hummed along near the end", 15_000, [[14_500, 14_700, "Mhm."]]],
  ])("is not noted if they %s", async (_how, until, theirs) => {
    const c = await call(kind);
    c.talk(5_000, until, theirs);
    await turnEnds();
    c.owner(20_000, 21_000, "So.");
    await turnEnds();
    expect(c.notes()).toEqual([]);
  });

  test.each<[string, number, readonly Said[]]>([
    [
      "broke off when they began",
      9_600,
      [
        [9_100, 9_400, "Wait,"],
        [9_700, 12_000, "Nora wrote about lunch."],
      ],
    ],
    ["went on while they talked over most of it", 9_000, [[5_600, 8_000, "Nora wrote."]]],
  ])("is noted if she %s", async (_how, until, theirs) => {
    const c = await call(kind);
    c.talk(5_000, until, theirs);
    await turnEnds();
    // What she says next is about something else.
    c.she(13_000, 14_000, "Lunch sounds good.");
    await turnEnds();
    c.owner(20_000, 21_000, "So.");
    await turnEnds();
    expect(c.notes()).toHaveLength(1);
  });

  test.each<[string, readonly Talk[]]>([
    [
      "thank her and ask on without a word over hers",
      [
        ["she", 5_000, 7_000],
        ["they", 7_300, 8_100],
        ["she", 8_400, 9_000],
        ["they", 9_600, 11_000],
      ],
    ],
    [
      "thank her on her last word and ask on",
      [
        ["she", 5_000, 7_000],
        ["they", 6_900, 7_700],
        ["she", 7_900, 8_500],
        ["they", 8_700, 10_000],
      ],
    ],
    [
      "speak in her short pauses",
      [
        ["she", 5_000, 5_600],
        ["they", 5_620, 5_740],
        ["she", 5_760, 6_000],
        ["they", 6_020, 6_300],
      ],
    ],
    [
      "speak right before and right after a short answer",
      [
        ["they", 4_600, 5_400],
        ["she", 5_500, 6_100],
        ["they", 6_200, 7_000],
      ],
    ],
    [
      "talk over what she says later in the same brisk talk",
      [
        ["she", 5_000, 7_000],
        ["they", 7_300, 8_100],
        ["she", 8_400, 10_400],
        ["they", 8_900, 11_000],
      ],
    ],
  ])("is not noted if they %s", async (_how, said) => {
    const c = await call(kind);
    c.exchange(said);
    await turnEnds();
    expect(c.notes()).toEqual([]);
    c.she(13_000, 14_000, "The dentist is at half past nine.");
    await turnEnds();
    c.owner(20_000, 21_000, "So.");
    await turnEnds();
    expect(c.notes()).toEqual([]);
    const next = c.turns.filter(({ text }) => text.includes("dentist"));
    expect(next).toHaveLength(1);
    expect(next[0]!.visual).toBeFalsy();
  });

  test.each<[string, readonly Talk[]]>([
    [
      "a few words and a pause",
      [
        ["she", 5_000, 6_000],
        ["she", 7_400, 9_600],
        ["they", 9_100, 12_000],
      ],
    ],
    [
      "a few words and a long pause",
      [
        ["she", 5_000, 6_000],
        ["she", 9_000, 11_000],
        ["they", 9_400, 12_000],
      ],
    ],
    [
      "a few words that they answered",
      [
        ["she", 5_000, 6_000],
        ["they", 6_300, 6_700],
        ["she", 7_000, 9_600],
        ["they", 9_100, 12_000],
      ],
    ],
    [
      "its beginning and a word of theirs",
      [
        ["she", 5_000, 5_500],
        ["they", 5_700, 6_100],
        ["she", 6_300, 8_500],
        ["they", 8_000, 11_000],
      ],
    ],
    [
      "several remarks",
      [
        ["she", 5_000, 5_600],
        ["they", 5_800, 6_200],
        ["she", 6_400, 7_000],
        ["they", 7_200, 7_600],
        ["she", 7_800, 10_000],
        ["they", 9_500, 12_000],
      ],
    ],
  ])("is noted if she got to it after %s and was cut off", async (_what, said) => {
    const c = await call(kind);
    c.exchange(said);
    await turnEnds();
    c.owner(20_000, 21_000, "So.");
    await turnEnds();
    expect(c.notes()).toHaveLength(1);
  });

  // There, what they ask next takes the place of the look.
  test.if(kind !== "Mac window")(
    "is noted if she first replied to something else and was then cut off",
    async () => {
      const c = await call(kind, { answersLate: false });
      c.owner(2_000, 3_500, "And when is the dentist?");
      await turnEnds();
      c.answer();
      c.place(5_000);
      c.exchange([
        ["she", 5_200, 8_000],
        ["she", 9_500, 11_500],
        ["they", 11_000, 13_000],
      ]);
      await turnEnds();
      c.owner(20_000, 21_000, "So.");
      await turnEnds();
      expect(c.notes()).toHaveLength(1);
    },
  );

  test("is not decided while she has said only a few words", async () => {
    const c = await call(kind);
    c.she(5_000, 6_000, "Hm, let me see.");
    await turnEnds();
    c.owner(7_000, 7_400, "Okay.");
    expect(c.notes()).toEqual([]);
    await turnEnds();
    c.exchange([
      ["she", 8_500, 10_500],
      ["they", 10_000, 12_000],
    ]);
    await turnEnds();
    c.owner(20_000, 21_000, "So.");
    await turnEnds();
    expect(c.notes()).toHaveLength(1);
  });

  test("is said to be open on a new connection if she had said only a few words", async () => {
    const c = await call(kind);
    c.she(5_500, 6_500, "Hm, let me see.");
    await turnEnds();
    await c.replace();
    c.owner(100, 900, "Can you hear me?");
    await turnEnds();
    expect(c.notes()).toHaveLength(1);
  });

  test("is not said to be open there if they were silent after a few words of hers", async () => {
    const c = await call(kind);
    c.she(5_500, 6_500, "No, only one.");
    await turnEnds();
    await Bun.sleep(120_000);
    await c.replace();
    c.owner(100, 900, "Can you hear me?");
    await turnEnds();
    expect(c.notes()).toEqual([]);
  });

  // There, what they say next takes the place of the look.
  test.if(kind !== "Mac window").each([
    ["is not", "six seconds", 11_500, 0],
    ["is", "two seconds", 7_500, 1],
  ])(
    "%s said to be open there if she had spoken for %s after a remark of theirs",
    async (_is, _long, untilMs, notes) => {
      const c = await call(kind, { answersLate: false });
      c.owner(3_000, 3_900, "Take your time.");
      await turnEnds();
      c.answer();
      c.place(5_000);
      c.talk(5_500, untilMs, []);
      await c.replace();
      c.owner(100, 900, "Can you hear me?");
      await turnEnds();
      expect(c.notes()).toHaveLength(notes);
    },
  );

  test("is reported as open until she has told it or read that it is, and without a word of it", async () => {
    const what = isMac(kind) ? "mac" : "look";
    for (const isTold of [true, false]) {
      const reports: unknown[] = [];
      const c = await call(kind, { onLooks: (...report) => void reports.push(report) });
      const leg = { voiceSessionId: SESSION, providerSessionId: "live_1" };
      const isOpen = [leg, [what]];
      expect(reports.at(-1)).toEqual(isOpen);
      if (isTold) c.she(9_000, 12_000, SEEN);
      await turnEnds();
      c.owner(20_000, 21_000, "So.");
      await turnEnds();
      expect(reports).toEqual([[leg, []], isOpen, [leg, []]]);
      expect(c.notes()).toHaveLength(isTold ? 0 : 1);
    }
  });

  test("is reported as told if a silence shows that when the connection ends", async () => {
    const reports: unknown[] = [];
    const c = await call(kind, { onLooks: (_, looks) => void reports.push(looks) });
    c.she(5_500, 6_500, "No, only one.");
    await turnEnds();
    await longSilence();
    void c.gateway.closeCall(SESSION);
    expect(reports.at(-1)).toEqual([]);
  });

  test.each([
    ["one that is still being taken", false],
    ["one whose answer she has", true],
  ])("stays reported as open once the connection has ended (%s)", async (_, answersLate) => {
    const reports: unknown[] = [];
    const onLooks = (_call: unknown, looks: readonly unknown[]) => void reports.push(looks.length);
    const c = await call(kind, { answersLate, onLooks });
    void c.gateway.closeCall(SESSION);
    await longSilence();
    expect(reports).toEqual([0, 1]);
  });

  test("stays reported as open while Analysis Mode lasts", async () => {
    const reports: unknown[] = [];
    const c = await call(kind, { onLooks: (_, looks) => void reports.push(looks.length) });
    expect(reports).toEqual([0, 1]);
    await c.analysis();
    expect(reports.slice(1)).not.toContain(0);
  });

  test.if(kind === "camera")("is open after a restart if that was stored", async () => {
    const c = await call(kind);
    c.gateway.closeAll();
    const next = await call(kind, { answersLate: false, leftOpen: ["look"] });
    expect(next.notes()).toHaveLength(1);
  });

  test("is not taken for told by the end of what she was saying when it reached her", async () => {
    const c = await call(kind, { answersLate: false });
    c.answer();
    c.talk(4_600, 7_200, []);
    c.place(5_000);
    c.talk(8_600, 10_600, [[9_000, 11_500, "Nora wrote about lunch."]]);
    await turnEnds();
    c.owner(20_000, 21_000, "So.");
    await turnEnds();
    expect(c.notes()).toHaveLength(1);
  });

  describe("after the note", () => {
    const REPEATED = "And it is 4711 Rosenweg.";

    test("what she adds to her reply stays for this call alone", async () => {
      const c = await noted(kind);
      c.she(35_500, 37_000, "Those are the worst.");
      await c.isKeptBack("Those are the worst.");
      c.she(39_000, 41_000, REPEATED);
      await c.isKeptBack(REPEATED);
    });

    test("so does her next reply, and the one after that is published", async () => {
      const c = await noted(kind);
      c.she(35_500, 37_000, "Those are the worst.");
      await turnEnds();
      // However often she pauses, it is one reply.
      c.she(38_500, 40_000, "Truly.");
      await turnEnds();
      c.owner(41_000, 42_000, "They are.");
      await turnEnds();
      c.she(43_000, 45_000, REPEATED);
      await c.isKeptBack(REPEATED);
      c.owner(50_000, 51_000, "When is the dentist?");
      await turnEnds();
      c.she(52_000, 53_000, "At half past nine.");
      await c.isPublished("At half past nine.");
      expect(JSON.stringify(c.judged)).not.toContain("4711");
    });

    test("each reply that the app does not get leaves one empty turn in its place", async () => {
      const c = await noted(kind);
      const places = () => c.turns.filter(({ isNotShown }) => isNotShown);
      const expected = (count: number) => (isMac(kind) ? count : 0);
      c.she(35_500, 37_000, "Those are the worst.");
      await turnEnds();
      c.she(38_500, 40_000, REPEATED);
      await turnEnds();
      expect(places()).toHaveLength(expected(1));
      c.owner(41_000, 42_000, "They are.");
      await turnEnds();
      c.she(43_000, 45_000, REPEATED);
      await turnEnds();
      expect(places()).toHaveLength(expected(2));
      c.owner(50_000, 51_000, "When is the dentist?");
      await turnEnds();
      c.she(52_000, 53_000, "At half past nine.");
      await turnEnds();
      expect(places()).toHaveLength(expected(2));
      for (const place of places())
        expect(place).toMatchObject({ role: "assistant", text: "", visual: true });
      // Each comes after the words that it answers, and no judge reads it as hers.
      if (isMac(kind))
        expect(c.turns.map(({ text }) => text).slice(-6)).toEqual([
          "What a day.",
          "",
          "They are.",
          "",
          "When is the dentist?",
          "At half past nine.",
        ]);
      expect(JSON.stringify(c.judged)).not.toMatch(/not shown|""/u);
    });

    test("no such turn answers words that the app does not get either", async () => {
      const c = await noted(kind);
      c.wantsLook(34_000, 34_900, "And the line below?");
      await turnEnds();
      c.she(38_500, 40_000, "Let me look.");
      await turnEnds();
      expect(c.turns.filter(({ isNotShown }) => isNotShown)).toEqual([]);
    });

    test("a clear does not publish what she still knows", async () => {
      const c = await noted(kind);
      c.gateway.clearVisualSnapshot({ voiceSessionId: SESSION });
      c.she(35_500, 37_000, REPEATED);
      await c.isKeptBack(REPEATED);
    });

    test("what she says after a long silence is published", async () => {
      const c = await noted(kind);
      c.she(200_000, 201_000, "The dentist is at half past nine.");
      await c.isPublished("The dentist is at half past nine.");
    });

    test("so it is if she had said nothing since the look", async () => {
      const c = await call(kind);
      c.owner(30_000, 31_000, "What a day.");
      await turnEnds();
      expect(c.notes()).toHaveLength(1);
      c.she(200_000, 201_000, "The dentist is at half past nine.");
      await turnEnds();
      const said = c.turns.find(({ text }) => text.includes("dentist"));
      expect(said).toBeDefined();
      expect(said!.visual).toBeFalsy();
    });
  });

  test("stays for this call alone when she repeats it after the note", async () => {
    const c = await call(kind);
    c.talk(5_000, 7_000, [[5_600, 7_500, "Nora wrote about lunch."]]);
    await turnEnds();
    c.owner(30_000, 31_000, "What a day.");
    expect(c.notes()).toHaveLength(1);
    await turnEnds();
    c.she(35_500, 37_000, "It is 4711 Rosenweg.");
    await turnEnds();
    const repeated = c.turns.filter(({ text }) => text.includes("4711"));
    // The app never gets the words that go with a Mac task.
    if (isMac(kind)) expect(repeated).toEqual([]);
    else expect(repeated).toMatchObject([{ visual: true, sources: "kept-out" }]);
  });

  // With the camera on, what is said may be about what it shows.
  test.if(kind !== "camera")("leaves the next connection its memory", async () => {
    const c = await call(kind);
    await c.replace();
    c.owner(100, 900, "Can you hear me?");
    expect(c.notes()).toHaveLength(1);
    await turnEnds();
    c.she(5_000, 6_000, "Loud and clear.");
    await turnEnds();
    const said = c.turns.find(({ text }) => text === "Loud and clear.")!;
    expect(said.sources).not.toBe("kept-out");
  });

  test("waits until they have finished speaking", async () => {
    const c = await call(kind, { answersLate: false });
    c.owner(5_000, 6_000, "And Nora wrote ");
    c.answer();
    expect(c.given()).toEqual([]);
    c.owner(6_100, 7_000, "about lunch.");
    await longSilence();
    expect(c.given()).toHaveLength(1);
  });

  test.each(["after", "before"])(
    "is said to be open on a new connection that came %s it, without a word of it",
    async (when) => {
      const c = await call(kind, { answersLate: when === "after" });
      await c.replace();
      c.answer();
      await longSilence();
      expect(c.notes()).toEqual([]);
      c.owner(100, 900, "Can you hear me?");
      expect(c.notes()).toHaveLength(1);
      expect(c.notes()[0]).not.toMatch(/label|4711/u);
      await turnEnds();
      c.owner(5_000, 6_000, "Good.");
      await turnEnds();
      expect(c.notes()).toHaveLength(1);
      expect(c.given()).toEqual([]);
    },
  );

  test("is not said to be open there if she told it before", async () => {
    const c = await call(kind);
    c.she(5_500, 7_500, "It is 4711 Rosenweg, on the top line.");
    await turnEnds();
    await c.replace();
    c.owner(100, 900, "Can you hear me?");
    await turnEnds();
    expect(c.notes()).toEqual([]);
  });

  test.each([true, false])(
    "is said to be open after Analysis Mode (came before it: %p)",
    async (isIn) => {
      const c = await call(kind, { answersLate: isIn });
      await c.analysis();
      c.owner(100, 900, "Can you hear me?");
      await turnEnds();
      expect(c.notes()).toHaveLength(1);
      expect(c.notes()[0]).not.toMatch(/label|4711/u);
    },
  );

  test("is not noted if it was still open at a Reset", async () => {
    const c = await call(kind, { answersLate: false });
    c.gateway.forgetConversation(SESSION);
    c.answer();
    c.place(5_000);
    c.owner(30_000, 31_000, "What a day.");
    await turnEnds();
    expect(c.notes()).toEqual([]);
  });

  test.each<[string, (c: Awaited<ReturnType<typeof call>>) => unknown]>([
    ["cleared", (c) => c.gateway.clearVisualSnapshot({ voiceSessionId: SESSION })],
    [
      "cleared in the desktop app",
      (c) => c.gateway.clearVisualSnapshot({ voiceSessionId: SESSION, minClientGeneration: 1 }),
    ],
    ["reset", (c) => c.gateway.forgetConversation(SESSION)],
  ])("is not said to be open if it was %s between two connections", async (_how, act) => {
    const c = await call(kind);
    await c.replace(() => void act(c));
    c.owner(100, 900, "Can you hear me?");
    await turnEnds();
    expect(c.notes()).toEqual([]);
  });

  test.each<[string, (c: Awaited<ReturnType<typeof call>>) => unknown]>([
    ["cleared", (c) => c.gateway.clearVisualSnapshot({ voiceSessionId: SESSION })],
    [
      "cleared in the desktop app",
      (c) => c.gateway.clearVisualSnapshot({ voiceSessionId: SESSION, minClientGeneration: 1 }),
    ],
    ["reset", (c) => c.gateway.forgetConversation(SESSION)],
  ])("is not noted once it was %s", async (_how, act) => {
    const c = await call(kind);
    act(c);
    c.owner(30_000, 31_000, "What a day.");
    await turnEnds();
    expect(c.notes()).toEqual([]);
    act(c);
    await c.replace();
    c.owner(100, 900, "Can you hear me?");
    await turnEnds();
    expect(c.notes()).toEqual([]);
  });

  test("asks for the answer, unless she has told it, only if she has spoken since", async () => {
    const quiet = await call(kind);
    expect(quiet.given()[0]).not.toContain("unless you have already told them");
    const c = await call(kind, { answersLate: false });
    c.she(1_500, 3_000, "Let me look.");
    c.answer();
    await turnEnds();
    expect(c.given()).toHaveLength(1);
    // For a look at the screen of the computer, a judge has read her words by then.
    if (kind === "capture") expect(c.given()[0]).toBe(SEEN);
    else expect(c.given()[0]).toContain("unless you have already told them");
  });
});

test.each([
  [6, 0],
  [5, 1],
])(
  "a clear that comes late (as number %p) leaves %p notes of a fifth capture",
  async (minClientGeneration, notes) => {
    const c = await call("capture", { generation: 5 });
    c.gateway.clearVisualSnapshot({
      voiceSessionId: SESSION,
      preserveArm: true,
      minClientGeneration,
    });
    c.owner(30_000, 31_000, "What a day.");
    await turnEnds();
    expect(c.notes()).toHaveLength(notes);
  },
);

test("a missed look at a room does not publish what she may repeat of the Mac", () => {
  const looks = new UnheardLooks();
  looks.noted("mac");
  looks.noted("look");
  expect(looks.begins("assistant")).toEqual({ kind: "mac", isNewReply: true });
});

test.each([...KINDS])("is still noted if a newer capture is uploaded (%s)", async (kind) => {
  const c = await call(kind);
  const upload = ({ gateway }: typeof c) =>
    void gateway.clearVisualSnapshot({
      voiceSessionId: SESSION,
      preserveArm: true,
      minClientGeneration: 1,
      isReplaced: true,
    });
  upload(c);
  c.owner(30_000, 31_000, "What a day.");
  expect(c.notes()).toHaveLength(1);
  await turnEnds();

  const other = await call(kind);
  await other.replace(() => upload(other));
  upload(other);
  other.owner(100, 900, "Can you hear me?");
  expect(other.notes()).toHaveLength(1);
});

test("an upload ends the note about an older capture", async () => {
  const c = await call("capture", { generation: 1 });
  c.gateway.clearVisualSnapshot({
    voiceSessionId: SESSION,
    preserveArm: true,
    minClientGeneration: 2,
    isReplaced: true,
  });
  c.owner(30_000, 31_000, "What a day.");
  await turnEnds();
  expect(c.notes()).toEqual([]);
});

describe("what a look at the computer screen saw, once she has answered the question herself", () => {
  const HERS = "It says 4711 Rosenweg, as far as I know.";

  test("is hers to add, and no judge reads it", async () => {
    const c = await call("capture", { answersLate: false, isOpen: () => false });
    c.she(1_500, 3_000, HERS);
    c.answer();
    await turnEnds();
    expect(c.given()).toEqual([]);
    expect(c.silent()).toEqual([expect.stringContaining("already spoken about this")]);
    // The handoff has to close, and that is heard.
    expect(c.said()).toEqual(["Mm."]);
    expect(c.judged).toEqual([{ said: ASKED, reply: HERS }]);
    c.owner(10_000, 11_000, "Thank you.");
    await turnEnds();
    expect(c.notes()).toEqual([]);
    // The log says that it was given, not what it says.
    expect(JSON.stringify(c.log)).not.toContain(SEEN);
  });

  test.each<[string, () => boolean | Promise<boolean>]>([
    ["finds the question open", () => true],
    ["fails", () => Promise.reject(new Error("offline"))],
    ["does not answer", () => new Promise(() => {})],
  ])("is told if the judge %s", async (_what, isOpen) => {
    const c = await call("capture", { answersLate: false, isOpen });
    c.she(1_500, 3_000, HERS);
    c.answer();
    await longSilence();
    expect(c.given()).toHaveLength(1);
    expect(c.silent()).toEqual([]);
  });

  test("is judged without what she says of an earlier look", async () => {
    const c = await call("capture");
    c.she(5_500, 7_000, "It says 4711 Rosenweg.");
    c.asksAgain(6_000, 6_900, "And the line below?");
    for (let at = 7_000; at < 12_000; at += 1_000) {
      await Bun.sleep(1_000);
      c.she(at, at + 1_000, " Rosenweg is a street.");
    }
    expect(c.answer(1, "A phone number.")).toBeDefined();
    await turnEnds();
    expect(JSON.stringify(c.judged)).not.toContain("4711");
    expect(c.said()).toContainEqual(expect.stringContaining("A phone number."));
  });

  test("is judged without what she repeats in her second reply after a note", async () => {
    const c = await call("capture");
    c.talk(5_000, 7_000, [[5_600, 7_500, "Nora wrote about lunch."]]);
    await turnEnds();
    c.owner(30_000, 31_000, "What a day.");
    await turnEnds();
    expect(c.notes()).toHaveLength(1);
    c.she(35_500, 37_000, "Those are the worst.");
    await turnEnds();
    c.asksAgain(41_000, 41_900, "And the line below?");
    await turnEnds();
    c.she(46_000, 48_000, "It says 4711 Rosenweg.");
    await turnEnds();
    c.answer(1, "A phone number.");
    await longSilence();
    expect(JSON.stringify(c.judged)).not.toContain("4711");
    expect(c.said()).toContainEqual(expect.stringContaining("A phone number."));
  });

  test("is not told after a clear that came while the judge read", async () => {
    const verdict = Promise.withResolvers<boolean>();
    const c = await call("capture", { answersLate: false, isOpen: () => verdict.promise });
    c.she(1_500, 3_000, HERS);
    c.answer();
    c.gateway.clearVisualSnapshot({ voiceSessionId: SESSION });
    verdict.resolve(true);
    await turnEnds();
    expect([...c.given(), ...c.silent()]).toEqual([]);
  });
});
