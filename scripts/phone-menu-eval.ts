/**
 * Asks the real judge of phone menus about invented moments of calls, and tells which keys were
 * wrong and which were not pressed. No call is placed. Whole menus go through the reader of a call word
 * by word, as they are transcribed, and the first key that it presses counts.
 *
 *   OVERSEER_VOICE_PURPOSE="phone menus" bun scripts/phone-menu-eval.ts --group tuning
 *
 * One run of a group costs up to $0.45, and it ends where the limit of all paid runs is reached.
 *
 * Work on the wording with `tuning`, and count on `held` once it is final.
 */
import { parseArgs } from "node:util";
import {
  createPhoneMenuJudge,
  type PhoneMenuJudge,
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
import { LimitReached, meterCalls } from "./voice-spend.ts";

const { values } = parseArgs({
  options: {
    group: { type: "string", default: "tuning" },
    times: { type: "string", default: "1" },
  },
});
const group = values.group as keyof typeof MOMENTS;
const moments = MOMENTS[group];
if (!moments) throw new Error("Give --group tuning or held");
/** The dearest run by the end of December 2026. */
const RUN_USD = 0.45;
/** Well over what one reading costs, so that those under way cannot pass the limit together. */
const READING_USD = 0.001;
const apiKey = projectOpenAiKey({ usd: RUN_USD });
if (!apiKey) throw new Error("OPENAI_API_KEY is needed");
const meter = meterCalls();
const judge = createPhoneMenuJudge({ apiKey, onUsage: meter.observe });
const ask: PhoneMenuJudge = async (heard) => {
  const release = await meter.openai.hold(READING_USD).catch((error: unknown) => {
    if (!(error instanceof LimitReached)) throw error;
    // What is counted so far would be read as a whole run.
    console.error(`Stopped before the end, so this counts nothing. ${error.message}`);
    process.exit(2);
  });
  let isAnswered = false;
  try {
    const verdict = await judge(heard);
    isAnswered = true;
    return verdict;
  } finally {
    release(!isAnswered);
  }
};
/** Up to the last key, and since then, as the reader of a call has it. */
const heardOn = (call: readonly string[]) => {
  const lastKey = call.findLastIndex((line) => line.startsWith("note: The assistant pressed")) + 1;
  return { before: call.slice(0, lastKey), now: call.slice(lastKey) };
};

const took: number[] = [];
let [wrong, late, asked] = [0, 0, 0];
for (const { name, language, errand, call, right } of moments) {
  const verdicts = await Promise.all(
    Array.from({ length: Number(values.times) }, async () => {
      const from = performance.now();
      const verdict = await ask({ errand, language, ...heardOn(call) });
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
  let isUnderWay = false;
  let answered: Promise<unknown> = Promise.resolve();
  let word = 0;
  const pressed: { key: string; wordsLeft: number }[] = [];
  const press = (key: string, toolCallId: string) =>
    reader.pressing({ toolCallId, digits: key, menuKeys: key });
  const reader = new PhoneMenuReader({
    errand: () => errand,
    language,
    judge: async (heard) => {
      if (!isUnderWay) return;
      const answer = ask(heard);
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
    if (key) press(key, "before");
    else if (who !== "note") {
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
console.log(
  `${group}, moments: ${asked} asked, ${wrong} wrong keys, ${late} not pressed. ${part(0.5)} ms, ${part(0.9)} ms at the 90th percentile`,
);
