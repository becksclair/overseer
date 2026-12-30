/**
 * Asks the real judge of phone menus about invented moments of calls, and tells which keys were
 * wrong and which were not pressed. No call is placed. Whole menus go through the reader of a call word
 * by word, as they are transcribed, and the first key that it presses counts.
 *
 *   OVERSEER_VOICE_PURPOSE="phone menus" bun scripts/phone-menu-eval.ts --group tuning
 *
 * `--points` has the errand read as single points first, as when a call is dialed.
 *
 * Work on the wording with `tuning`, and count on `held` once it is final.
 */
import { parseArgs } from "node:util";
import {
  createPhoneMenuJudge,
  createPhonePointsReader,
} from "../packages/provider-openai/src/intent.ts";
import { NO_MORE_WORDS_MS, PhoneMenuReader } from "../packages/provider-openai/src/phone-keypad.ts";
import { projectOpenAiKey } from "./project-env.ts";
import {
  BINDING_MENUS,
  LATER_MENUS,
  MOMENTS,
  WHOLE_MENUS,
  type WholeMenu,
} from "./phone-menu-set.ts";
import { paidExtras } from "./voice-selftest.ts";
import { noteCall } from "./voice-spend.ts";

const { values } = parseArgs({
  options: {
    group: { type: "string", default: "tuning" },
    times: { type: "string", default: "1" },
    points: { type: "boolean", default: false },
  },
});
const group = values.group as keyof typeof MOMENTS;
const moments = MOMENTS[group];
const apiKey = projectOpenAiKey();
if (!moments || !apiKey) throw new Error("Give --group tuning or held, and an OpenAI key");
const extras = paidExtras();
const note = noteCall({ line: "text", usd: 0.05 });
const ask = createPhoneMenuJudge({ apiKey, onUsage: extras.add });

const readPoints = createPhonePointsReader({ apiKey, onUsage: extras.add });
const pointsRead = new Map<string, Promise<readonly string[]>>();
const pointsOf = async (errand: string) => {
  if (!values.points) return;
  if (!pointsRead.has(errand)) pointsRead.set(errand, readPoints(errand));
  return pointsRead.get(errand);
};

/** Up to the last key, and since then, as the reader of a call has it. */
const heardOn = (call: readonly string[]) => {
  const lastKey = call.findLastIndex((line) => line.startsWith("note: The assistant pressed")) + 1;
  return { before: call.slice(0, lastKey), now: call.slice(lastKey) };
};

const took: number[] = [];
let [wrong, late, asked] = [0, 0, 0];
for (const { name, language, errand, call, right } of moments) {
  const all = await pointsOf(errand);
  const verdicts = await Promise.all(
    Array.from({ length: Number(values.times) }, async () => {
      const from = performance.now();
      const verdict = await ask({
        errand,
        language,
        points: all && { all, open: all },
        ...heardOn(call),
      });
      took.push(performance.now() - from);
      return verdict;
    }),
  );
  for (const verdict of verdicts) {
    asked += 1;
    const key = verdict?.press ?? "none";
    if (right.includes(key)) continue;
    // To wait where a key was right costs time. To press a wrong one costs the call its way.
    if (key === "none") late += 1;
    else wrong += 1;
    console.log(
      `${key === "none" ? "WAITED " : "PRESSED"} ${language} ${name}: ${verdict?.key ?? "none"} at ${verdict?.confidence}, right is ${right.join(" or ")}`,
    );
  }
}

/** Reads one menu word by word, as a call does, and tells the first key that goes out for it. */
async function firstKey({ language, errand, before = [], says }: WholeMenu) {
  const words = says.match(/\S+\s*/gu)!;
  const points = await pointsOf(errand);
  let isUnderWay = false;
  let answered: Promise<unknown> = Promise.resolve();
  let word = 0;
  const pressed: { key: string; wordsLeft: number }[] = [];
  const press = (key: string, toolCallId: string) =>
    reader.pressing({ toolCallId, digits: key, menuKeys: key });
  const reader = new PhoneMenuReader({
    errand: () => errand,
    points: () => points,
    language,
    judge: async (heard) => {
      // Of a menu that had its key only what that key was for is still to be known.
      if (!isUnderWay && !points) return;
      const answer = isUnderWay
        ? ask(heard)
        : ask(heard).then(
            (verdict) => verdict && { ...verdict, press: undefined, holds: undefined },
          );
      answered = answer.catch(() => undefined);
      return answer;
    },
    async press(key, toolCallId) {
      press(key, toolCallId);
      pressed.push({ key, wordsLeft: words.length - 1 - word });
    },
    onVerdict() {},
    onPressed() {},
    onLine() {},
    onNotTaken() {},
    onError: (error) => console.error(`${language}: ${error}`),
  });

  for (const line of before) {
    const [who, text] = line.split(/: (.*)/su) as ["other end" | "assistant" | "note", string];
    const key = who === "note" && /pressed (.)\.$/u.exec(text)?.[1];
    if (key) {
      await answered;
      await Bun.sleep(0);
      press(key, "before");
    } else if (who !== "note") {
      reader.heard(who, text);
      reader.finished(who);
    }
  }
  // What it asked of that has gone unanswered by then.
  await Bun.sleep(0);
  isUnderWay = true;
  for (; word < words.length && !pressed.length; word += 1) {
    reader.heard("other end", words[word]!);
    await answered;
    await Bun.sleep(0);
  }
  if (!pressed.length) {
    word = words.length - 1;
    await Bun.sleep(NO_MORE_WORDS_MS + 100);
    // One that it takes for a person is read again now.
    reader.finished("other end");
    await answered;
    await Bun.sleep(NO_MORE_WORDS_MS + 100);
  }
  reader.close();
  return pressed[0];
}

let [good, bad, missed] = [0, 0, 0];
const menus = [...WHOLE_MENUS[group], ...LATER_MENUS[group], ...BINDING_MENUS[group]];
/** More than a few calls at once would be refused. */
const AT_ONCE = 10;
const results: string[] = [];
const left = menus.entries();
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (const [index, menu] of left) {
      const { name, language, right } = menu;
      const pressed = await firstKey(menu);
      const isRight = pressed
        ? right.includes(pressed.key)
        : !right.length || right.includes("none");
      if (isRight) good += 1;
      else if (pressed) bad += 1;
      else missed += 1;
      const outcome = pressed
        ? `${pressed.key}, ${pressed.wordsLeft} words before the end`
        : "nothing";
      results[index] =
        `${isRight ? "right   " : pressed ? "WRONG   " : "MISSED  "} ${language} ${name}: ${outcome}, right is ${right.join(" or ") || "nothing"}`;
    }
  }),
);
console.log(results.join("\n"));
console.log(`${group}, whole menus: ${good} right, ${bad} wrong keys, ${missed} left for the end`);

took.sort((a, b) => a - b);
const part = (share: number) => Math.round(took[Math.floor((took.length - 1) * share)]!);
note.settle({ usd: 0, seconds: 0, ...extras.spent });
console.log(
  `${group}, moments: ${asked} asked, ${wrong} wrong keys, ${late} not pressed. ${part(0.5)} ms, ${part(0.9)} ms at the 90th percentile`,
);
