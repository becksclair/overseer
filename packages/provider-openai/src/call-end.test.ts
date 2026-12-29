/**
 * Once the owner has taken leave, the line closes by itself. She may still have news for them then,
 * and a goodbye of her own. These say when it closes.
 */
import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { FakeSocket } from "./gateway-fixture.ts";
import { OpenAiLiveGateway } from "./index.ts";

ownClock();

type Word = readonly [atMs: number, startMs: number, text: string, role?: "owner"];

/** Live sends her words about 200 ms at a time. */
const WORD_MS = 200;
/** As recorded: the owner has heard them this long after they came in. */
const HEARD_AFTER_MS = 1_100;

/** A call whose end has just been asked for. Times count from that moment. */
async function leaving(options: { waitForResult?: boolean } = {}) {
  const socket = new FakeSocket();
  let closedAt: number | undefined;
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    fetch: async () =>
      Response.json({ session: { id: "provider" }, transport: { sdp: "v=0\r\n" } }),
    socketFactory: async () => {
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
    classify: async () => "none",
    onFunctionCall: async () => {},
    // Whatever she said of Friday settles what she was given to say of it.
    judgeHeard: async ({ results, dialogue }) => {
      const isTold = dialogue.some(
        ({ role, text }) => role === "assistant" && /Friday/u.test(text),
      );
      return { verdicts: results.map(() => (isTold ? "told" : "awaited")), mayBegin: false };
    },
  });
  const target = { voiceSessionId: "session", providerSessionId: "provider" };
  await gateway.createCall({
    voiceSessionId: target.voiceSessionId,
    sdp: "v=0\r\n",
    isMediaReconnect: false,
    persona: { effectiveLiveInstructions: "Be Kate.", assistantName: "Kate", voice: "marin" },
  });
  await gateway.waitUntilConnected(target);
  const word = ([, startMs, delta, role]: Word) =>
    socket.emit({
      type: `session.${role ? "input" : "output"}_transcript.delta`,
      event_id: crypto.randomUUID(),
      delta,
      start_ms: startMs,
      end_ms: startMs + WORD_MS,
    });
  let armedAt = 0;
  const elapsed = () => Date.now() - armedAt;
  const until = (ms: number) => Bun.sleep(Math.max(0, ms - elapsed()));
  return {
    gateway,
    target,
    /** Gives her a result to say, and has Live take it. */
    async result(summary: string, onTold: () => void) {
      await gateway.sendFunctionOutput({
        ...target,
        providerCallId: "work",
        output: { status: "completed", summary },
        onTold,
      });
      const { event_id: client_event_id } = socket.sent.findLast(
        ({ type }) => type === "session.commentary.append",
      )!;
      socket.emit({
        type: "session.commentary.appended",
        event_id: crypto.randomUUID(),
        client_event_id,
        start_ms: 170_000,
      });
    },
    closedAt: () => closedAt,
    until,
    arm() {
      armedAt = Date.now();
      gateway.requestCallEnd(target, {
        waitForResult: options.waitForResult,
        onEnd: () => {
          closedAt = elapsed();
          gateway.closeCall(target.voiceSessionId);
        },
      });
    },
    /** Says each word at its time, until the line closes. Gives back what was said of them. */
    async say(words: readonly Word[]) {
      const said: Word[] = [];
      for (const one of words) {
        await until(one[0]);
        if (closedAt !== undefined) break;
        word(one);
        said.push(one);
      }
      return said;
    },
  };
}

/** Speech at a steady pace from `fromMs` on. */
const speech = (text: string, fromMs = 0): Word[] =>
  (text.match(/\s*\S+/gu) ?? []).map((word, index) => {
    const at = fromMs + index * 250;
    return [at, 180_000 + at, word];
  });

const textOf = (words: readonly Word[]) =>
  words
    .filter(([, , , role]) => !role)
    .map(([, , text]) => text)
    .join("");

/** When the owner has heard the last of these words. */
const heardAt = (words: readonly Word[]) => words.at(-1)![0] + HEARD_AFTER_MS;

/**
 * Two recorded calls, as the words came in after the end was asked for. The line closed 12.0 s after
 * that. How each goes on from there, after the comment, is made up.
 */
const RECORDED: Record<string, Word[]> = {
  English: [
    [138, 186_800, " Friday"],
    [552, 187_200, " after"],
    [1_273, 187_800, " all,"],
    [1_423, 188_000, " at seven"],
    [1_967, 188_600, ","],
    [2_335, 189_000, " and"],
    [2_869, 189_400, " asked"],
    [3_108, 189_600, " if you"],
    [3_272, 189_800, " can bring"],
    [3_592, 190_200, " your"],
    [3_981, 190_600, " long"],
    [4_180, 190_800, " ladder"],
    [4_361, 191_000, "."],
    [4_960, 191_600, " The"],
    [5_158, 191_800, " coffee"],
    [5_545, 192_200, " message"],
    [6_561, 193_000, " hasn’t"],
    [6_937, 193_400, " gone out"],
    [7_366, 193_800, "; it"],
    [7_550, 194_000, "’s"],
    [7_708, 194_200, " waiting"],
    [8_178, 194_800, " on"],
    [8_562, 195_200, " your"],
    [8_744, 195_400, " tap"],
    [9_226, 195_800, " on the"],
    [9_375, 196_000, " open"],
    [9_745, 196_400, " approval"],
    [10_191, 196_800, " card."],
    [11_144, 197_800, " And"],
    [11_585, 198_200, " now—"],
    // The line closed here.
    [12_100, 198_800, " go"],
    [12_350, 199_000, " draw."],
    [13_950, 200_600, " Bye"],
    [14_150, 200_800, ", love."],
  ],
  Spanish: [
    [155, 166_600, " larga"],
    [581, 167_000, "."],
    [1_494, 167_800, " Y lo"],
    [1_671, 168_000, " del café"],
    [1_824, 168_200, " está"],
    [2_205, 168_600, " esperando"],
    [2_387, 168_800, " tu"],
    [2_536, 169_000, " toque"],
    [2_976, 169_400, " en la"],
    [3_172, 169_600, " tarjeta"],
    [3_401, 169_800, ":"],
    [3_569, 170_000, " pide"],
    [3_777, 170_200, " la"],
    [4_013, 170_400, " bolsa"],
    [4_186, 170_600, " de"],
    [4_332, 170_800, " siempre"],
    [4_790, 171_200, ","],
    [4_968, 171_400, " pero"],
    [5_393, 171_800, " todavía"],
    [5_545, 172_000, " no"],
    [6_072, 172_400, " se ha"],
    [6_253, 172_600, " enviado."],
    [7_770, 174_000, " Y"],
    [8_017, 174_200, " oye,"],
    [8_301, 174_600, " esa"],
    [8_504, 174_800, " costa"],
    [8_919, 175_200, " con"],
    [9_166, 175_400, " marea"],
    [9_372, 175_600, " entrando"],
    [10_088, 176_200, " su"],
    [10_313, 176_400, "ena preciosa"],
    [10_579, 176_600, "."],
    [11_003, 176_800, " Vale", "owner"],
    [11_311, 177_000, ", pues", "owner"],
    [11_495, 177_200, " ya le", "owner"],
    [11_657, 177_400, " dar", "owner"],
    [11_866, 177_600, "é", "owner"],
    [12_001, 177_800, " Dale"],
    // The line closed here.
    [12_300, 178_000, "."],
    [13_900, 179_600, " Hasta"],
    [14_100, 179_800, " luego."],
  ],
};

test.each(Object.entries(RECORDED))(
  "she finishes her news and her goodbye before the line closes, as in the recorded %s call",
  async (_, words) => {
    const call = await leaving();
    call.arm();
    expect(textOf(await call.say(words))).toBe(textOf(words));
    await call.until(20_000);
    expect(call.closedAt()).toBeGreaterThan(heardAt(words));
    expect(call.closedAt()).toBeLessThan(heardAt(words) + 2_000);
  },
);

test("a pause between two things she tells does not close the line", async () => {
  // The longest that was recorded in a goodbye.
  const words = [
    ...speech(" The hang is on Friday.", 500),
    ...speech(" And your drill is next door. Bye!", 500 + 4 * 250 + 2_110),
  ];
  const call = await leaving();
  call.arm();
  expect(await call.say(words)).toEqual(words);
  await call.until(20_000);
  expect(call.closedAt()).toBeGreaterThan(heardAt(words));
});

test("a line on which she says nothing more closes soon", async () => {
  const call = await leaving();
  call.arm();
  await call.until(20_000);
  expect(call.closedAt()).toBe(2_500);
});

test("a line whose result never comes, and on which she says nothing, closes", async () => {
  const call = await leaving({ waitForResult: true });
  call.arm();
  await call.until(20_000);
  expect(call.closedAt()).toBe(10_500);
});

test("a time of her words that is far off does not hold the line", async () => {
  const call = await leaving();
  call.arm();
  await call.say([
    [100, 180_000, " No, nothing", "owner"],
    [500, 9_000_000, " Bye!"],
  ]);
  await call.until(60_000);
  expect(call.closedAt()).toBe(12_500);
});

test("nothing is left to close once the owner has hung up", async () => {
  const call = await leaving();
  call.arm();
  await call.say(speech(" Before you go: the hang is", 500));
  call.gateway.closeCall(call.target.voiceSessionId, { hungUp: true });
  await call.until(200_000);
  expect(call.closedAt()).toBeUndefined();
});

test("a transcript of nothing but a space does not hold the line", async () => {
  const call = await leaving();
  call.arm();
  await call.say([
    [500, 180_500, " Bye!"],
    [2_000, 182_000, " "],
  ]);
  await call.until(20_000);
  expect(call.closedAt()).toBe(3_000);
});

/** A voice that goes on and on, and is cut off after two minutes. */
const STORY = speech(" And then the tide came in.".repeat(100));
const LIMIT_MS = 120_000;

test.each([
  // She had said it, but the line closed before it was played.
  { saidAt: LIMIT_MS - 500, isHeard: false },
  { saidAt: LIMIT_MS - 10_000, isHeard: true },
])(
  "a voice without end is cut off, and only what was played counts as told: %j",
  async ({ saidAt, isHeard }) => {
    let isTold = false;
    const call = await leaving();
    // Their own words place hers in time, about a second after they come in.
    await call.say([[0, 180_000 - HEARD_AFTER_MS, " Bye!", "owner"]]);
    await call.result("The hang is on Friday.", () => (isTold = true));
    call.arm();
    const news: Word = [saidAt, 180_000 + saidAt, " It is on Friday."];
    await call.say([...STORY.filter(([at]) => at !== saidAt), news].toSorted(([a], [b]) => a - b));
    expect(call.closedAt()).toBe(LIMIT_MS);
    await call.until(LIMIT_MS + 60_000);
    expect(isTold).toBe(isHeard);
  },
);

test.each([
  ["of other work does not end", true, 10_500],
  ["of the work that they wait for ends", false, undefined],
])("a question %s the wait for the result", async (_, isElsewhere, closesAt) => {
  const call = await leaving({ waitForResult: true });
  call.arm();
  await call.until(1_000);
  await call.gateway.sendFunctionOutput({
    ...call.target,
    providerCallId: "work",
    output: { status: "question", prompt: "Which colour?", isParked: true },
    isElsewhere,
  });
  await call.until(9_000);
  expect(call.closedAt() !== undefined).toBe(!isElsewhere);
  if (closesAt === undefined) return;
  await call.until(20_000);
  expect(call.closedAt()).toBeGreaterThanOrEqual(closesAt);
});
