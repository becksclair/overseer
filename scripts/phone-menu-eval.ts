/**
 * Asks the real judge of phone menus about invented moments of calls, and tells which keys were
 * wrong and which were not pressed. No call is placed. Whole menus are read word by word, as they are
 * transcribed, and the first key that would be pressed counts.
 *
 *   OVERSEER_VOICE_PURPOSE="phone menus" bun scripts/phone-menu-eval.ts --group tuning
 *
 * Work on the wording with `tuning`, and count on `held` once it is final.
 */
import { parseArgs } from "node:util";
import { createPhoneMenuJudge } from "../packages/provider-openai/src/intent.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { BINDING_MENUS, LATER_MENUS, MOMENTS, WHOLE_MENUS } from "./phone-menu-set.ts";
import { paidExtras } from "./voice-selftest.ts";
import { noteCall } from "./voice-spend.ts";

const { values } = parseArgs({
  options: {
    group: { type: "string", default: "tuning" },
    times: { type: "string", default: "1" },
  },
});
const group = values.group as keyof typeof MOMENTS;
const moments = MOMENTS[group];
const apiKey = projectOpenAiKey();
if (!moments || !apiKey) throw new Error("Give --group tuning or held, and an OpenAI key");
const extras = paidExtras();
const note = noteCall({ line: "text", usd: 0.05 });
const ask = createPhoneMenuJudge({ apiKey, onUsage: extras.add });
/** A call asks one after the other. More than a few at once would be refused. */
const AT_ONCE = 8;
const lanes: Promise<unknown>[] = Array.from({ length: AT_ONCE }, () => Promise.resolve());
let next = 0;
const judge: typeof ask = (heard) => {
  const lane = next++ % AT_ONCE;
  const asked = lanes[lane]!.then(() => ask(heard));
  lanes[lane] = asked.catch(() => undefined);
  return asked;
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
let [good, bad, missed] = [0, 0, 0];
for (const { name, language, errand, before = [], says, right } of [
  ...WHOLE_MENUS[group],
  ...LATER_MENUS[group],
  ...BINDING_MENUS[group],
]) {
  const words = says.match(/\S+\s*/gu)!;
  // Read all at once, as nothing that is pressed changes what the menu says next.
  const keys = await Promise.all(
    words.map(async (_, at) => {
      const call = [
        ...before,
        `other end: ${words
          .slice(0, at + 1)
          .join("")
          .trim()}`,
      ];
      return (await judge({ errand, language, ...heardOn(call) }))?.press;
    }),
  );
  const at = keys.findIndex((key) => key !== undefined);
  const key = keys[at];
  if (key ? right.includes(key) : !right.length || right.includes("none")) good += 1;
  else if (key) bad += 1;
  else missed += 1;
  const outcome = key ? `${key}, ${words.length - 1 - at} words before the end` : "nothing";
  console.log(
    `${key && !right.includes(key) ? "WRONG   " : !key && right.length && !right.includes("none") ? "MISSED  " : "right   "} ${language} ${name}: ${outcome}, right is ${right.join(" or ") || "nothing"}`,
  );
}
console.log(`${group}, whole menus: ${good} right, ${bad} wrong keys, ${missed} left for the end`);

took.sort((a, b) => a - b);
const part = (share: number) => Math.round(took[Math.floor((took.length - 1) * share)]!);
note.settle({ usd: 0, seconds: 0, ...extras.spent });
console.log(
  `${group}, moments: ${asked} asked, ${wrong} wrong keys, ${late} not pressed. ${part(0.5)} ms, ${part(0.9)} ms at the 90th percentile`,
);
