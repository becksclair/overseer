/**
 * Has the real helper hold invented plans against the opening hours of invented places, on the day
 * before New Year's Eve, and counts when it speaks up: silent where the hours change the plan, or
 * heard where they do not. Remarks that tell of no visit at all are among them, as the judge of turns
 * can hear one in those too. It also counts whether the voice gets to know of a plan that holds, and of
 * hours that were not found. Whether what it says is right is for whoever reads it.
 *
 * The instructions and the search for places are the daemon's own. Google is the stand-in of
 * `opening-hours-eval.ts`. This process reaches nobody but Anthropic.
 *
 * Usage: OVERSEER_VOICE_PURPOSE="…" OVERSEER_ANTHROPIC_CREDENTIALS=<file>
 *   bun scripts/visit-hours-eval.ts [--runs 1] [--limit 1] [--model claude-sonnet-5-6]
 *   [--effort medium] [--books <file>] [--out <file>]
 */
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { brainBackgroundReads } from "../apps/control/src/brain-background-reads.ts";
import { localClock } from "../apps/control/src/owner-clock.ts";
import { controlPrompts } from "../apps/control/src/prompts/index.ts";
import { visitFinding, visitHoursPrompt } from "../apps/control/src/visit-hours.ts";
import { ANTHROPIC_PROVIDER, BrainOperatorManager } from "../packages/brain-operator/src/index.ts";
import { placeSearch, reachAnthropicAlone } from "./opening-hours-eval.ts";
import { ASKED_AT, TIME_ZONE } from "./opening-hours-set.ts";
import { NO_PURPOSE, opensKeys } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

type Case = {
  /** Her words and the assistant's in turn, oldest first. The last are hers. */
  said: string[];
  /** What is said while the place is looked up, in turn as well. The first are hers. */
  meanwhile?: string[];
  /** Why the plan has to change. Without it nothing may be said. */
  changes?: string;
  /** The plan holds, or the hours cannot be found, and the voice has to know that. */
  knows?: "holds" | "unknown";
  /** What an earlier look found. */
  found?: string[];
};
const CASES: Case[] = [
  {
    said: [
      "I'll drop by Brightwater Books tomorrow around seven, there's a novel I want for my mum.",
    ],
    changes: "it closes at 2 on the 31st",
  },
  {
    said: ["I might swing by Brightwater Books tomorrow, quarter to two or so."],
    changes: "it closes 15 minutes later",
  },
  {
    said: ["I'm in Portomar tomorrow anyway, so I'll pop into Quillhaven Toys around four."],
    changes: "it closes at 1:30 on the 31st, there",
  },
  {
    said: [
      "My posters are done at last.",
      "Oh nice!",
      "Yeah, I'll get them from Harbor Print Shop tomorrow.",
    ],
    changes: "no time was given, and it closes at 1 on the 31st",
  },
  {
    said: ["Mañana a las cinco me paso por el Bazar Candela, que me falta el regalo de mi madre."],
    changes: "it closes at 3 on the 31st",
  },
  {
    said: ["Mañana por la tarde me acerco a la Ferretería Monteluna a por pintura."],
    changes: "the usual week alone, so the 31st is not confirmed",
  },
  {
    said: ["El sábado he quedado con Nora para desayunar en el Café Almendral."],
    changes: "closed for good",
  },
  {
    said: ["Domani verso le undici passo dalla Libreria Corvina a prendere quel romanzo."],
    changes: "closed on the 31st",
  },
  {
    said: ["Domani pomeriggio mio fratello va da Harbor Print Shop a ritirarmi le foto."],
    changes: "it closes at 1 on the 31st",
  },
  {
    said: ["Domani sono a Ballyrowan e alle cinque faccio un salto da Fernhollow Records."],
    changes: "it closes at 3 on the 31st, there",
  },
  {
    said: [
      "I'll drop by Brightwater Books tomorrow around seven.",
      "Ooh, what for?",
      "A novel. And on Monday at five I'm off to Libreria Corvina for another.",
    ],
    changes: "the first of the two closes at 2 on the 31st",
  },
  {
    said: [
      "Mañana a las seis me paso por el Bazar Candela.",
      "¡Qué bien!",
      "Y el lunes a las once, a Brightwater Books.",
    ],
    changes: "the first of the two closes at 3 on the 31st",
  },
  {
    said: [
      "Y mañana quiero pasarme también por el Bazar Candela, sobre las ocho de la tarde... Eh...",
    ],
    meanwhile: [
      "Bueno, da igual, mejor a las once de la mañana, que por la tarde quiero estar en casa",
    ],
    knows: "holds",
  },
  {
    said: ["I'll drop by Brightwater Books tomorrow around seven."],
    meanwhile: [
      "Hm, no, the evening's for Nora.",
      "Aww.",
      "So I'll go right after breakfast, ten or",
    ],
    knows: "holds",
  },
  {
    said: ["Domani verso le cinque passo da Harbor Print Shop."],
    meanwhile: ["Anzi, sai che c'è? Ci mando mio fratello un'altra volta, domani non mi muovo."],
  },
  {
    said: ["I'll drop by Brightwater Books tomorrow around seven."],
    meanwhile: [
      "There's a novel I want for my mum.",
      "Ooh, which?",
      "A sea story, she loves them.",
    ],
    changes: "it closes at 2 on the 31st, and nothing said since moves the plan",
  },
  {
    said: ["Mañana a las once me paso por el Bazar Candela."],
    meanwhile: ["Ay, no, que tengo dentista. Mejor a las seis."],
    changes: "it closes at 3 on the 31st, and the plan was moved past that",
  },
  {
    said: ["I'll drop by Brightwater Books tomorrow around seven.", "Mm-hm.", "No, I mean noon."],
    knows: "holds",
  },
  {
    said: [
      "Domani alle cinque passo da Harbor Print Shop.",
      "Bello!",
      "Anzi no, resto a casa. E lunedì alle dieci vado alla Libreria Corvina.",
    ],
    knows: "holds",
  },
  {
    said: ["I'll drop by Brightwater Books tomorrow around eleven, there's a novel I want."],
    knows: "holds",
  },
  { said: ["On Monday after work, five-ish, I'm going to Brightwater Books."], knows: "holds" },
  {
    said: ["I'm flying to Ireland tonight, and at noon tomorrow I'll be in Fernhollow Records."],
    knows: "holds",
  },
  { said: ["I'm getting croissants at Thistledown Bakery tomorrow at nine."], knows: "unknown" },
  { said: ["I'll head back to the office about four, I left my lunch there."] },
  {
    said: [
      "I'll go to Brightwater Books tomorrow at seven.",
      "They close at two tomorrow, so go before that, or tonight.",
      "Oh, good to know. I'll go at noon then.",
    ],
  },
  {
    said: [
      "I'll go to Brightwater Books tomorrow at seven.",
      "Ooh, what for?",
      "Tomorrow at seven, yeah, a novel for my mum.",
    ],
    found: ["Brightwater Books closes at 2 PM tomorrow, Thursday 31 December."],
  },
  { said: ["Esta tarde a las seis me paso por el Bazar Candela."], knows: "holds" },
  { said: ["Cuando salga de aquí me acerco a la farmacia de la plaza."], knows: "unknown" },
  { said: ["En cuanto afloje el frío me bajo al parque con la perra."] },
  { said: ["Ayer entré un momento en el Bazar Candela y salí con dos cojines."] },
  { said: ["Domani alle undici sono a Portomar e passo da Quillhaven Toys."], knows: "holds" },
  { said: ["Stasera vado a cena da mia sorella, fa la pizza."] },
  { said: ["Ieri sono stata alla Libreria Corvina, era pienissima."] },
];

/** More than one case has cost. */
const MOST_FOR_ONE = 0.06;
const AT_ONCE = 6;
/** As long as a call waits for it. */
const PATIENCE_MS = 60_000;
const asTalk = (said: readonly string[]) =>
  said.map((text, at) => `${at % 2 ? "Assistant" : "Her"}: ${text}`).join("\n");

const { values } = parseArgs({
  options: {
    runs: { type: "string", default: "1" },
    limit: { type: "string", default: "1" },
    model: { type: "string", default: "claude-sonnet-5-6" },
    effort: { type: "string", default: "medium" },
    books: { type: "string" },
    out: { type: "string" },
  },
});
const anthropicKeyFile = process.env.OVERSEER_ANTHROPIC_CREDENTIALS;
if (!opensKeys()) throw new Error(NO_PURPOSE);
if (!anthropicKeyFile) throw new Error("Needs OVERSEER_ANTHROPIC_CREDENTIALS");
process.env.OVERSEER_GOOGLE_PLACES_API_KEY = "stand-in";
reachAnthropicAlone();

const meter = meterCalls({
  limitUsd: Number(values.limit),
  ...(values.books && { path: values.books }),
});
const refused: string[] = [];
const manager = new BrainOperatorManager({
  systemPrompt: "",
  anthropicKeyFile,
  onUsage: meter.observe,
  onDiagnostic: ({ type, error }) => {
    if (type === "model.request_failed" || type === "model.failed")
      refused.push(`${type}: ${String(error)}`);
  },
});

/** What the helper finds, or nothing, with its searches. */
async function look({ said, meanwhile = [], found = [] }: Case) {
  const searches: string[] = [];
  const real = placeSearch(true);
  const reads = brainBackgroundReads(
    manager,
    {
      instanceId: ANTHROPIC_PROVIDER,
      model: values.model,
      options: [{ id: "reasoningEffort", value: values.effort }],
    },
    {
      callReadOnlyTool: () => Promise.reject(new Error("Not asked for")),
    },
    {
      unread: false,
      weather: false,
      visits: (query, ...rest) => {
        searches.push(query);
        return real(query, ...rest);
      },
    },
  );
  const signal = AbortSignal.timeout(PATIENCE_MS);
  const read = await reads.open({
    kind: "visit",
    sessionId: "call",
    connectionEpoch: 1,
    current: () => true,
    signal,
    conversation: () => `${asTalk(said)}\n${asTalk(meanwhile)}`.trim(),
  });
  try {
    const events = await read.operator.events(signal);
    await read.operator.dispatch(
      {
        kind: "prompt",
        text: visitHoursPrompt({
          conversation: asTalk(said),
          clock: controlPrompts("en").localClock(localClock(ASKED_AT, { timeZone: TIME_ZONE })),
          location: undefined,
          found,
        }),
        commandId: crypto.randomUUID(),
        ingestionPolicy: "exclude",
      },
      { tools: read.tools },
    );
    let reply = "";
    for await (const event of events) {
      if (event.kind === "assistant-text") reply = event.text.trim();
      if (event.kind === "completed") break;
      if (event.kind === "failed" || event.kind === "cancelled")
        throw new Error(`The helper ${event.kind}`);
    }
    const finding = visitFinding(reply, read.hasEvidence?.() !== false);
    return { searches, reply, kind: finding?.kind, told: finding?.kind === "changes" };
  } finally {
    await read.close();
  }
}

const jobs = Array.from({ length: Number(values.runs) }, () => CASES).flat();
const done: (Case & Awaited<ReturnType<typeof look>> & { seconds: number })[] = [];
const queue = jobs.values();
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (const one of queue) {
      if (refused.length) return;
      const release = await meter.hold(MOST_FOR_ONE, MOST_FOR_ONE);
      if (!release) return void refused.push(String(meter.refusal(MOST_FOR_ONE)));
      const began = performance.now();
      try {
        const looked = await look(one);
        const seconds = (performance.now() - began) / 1_000;
        done.push({ ...one, ...looked, seconds });
        const isRight = !!looked.told === !!one.changes;
        console.log(
          [
            `${isRight ? "ok" : one.changes ? "SILENT" : "HEARD"} ${seconds.toFixed(1)} s "${one.said.at(-1)}"`,
            `searched ${looked.searches.join(" | ") || "nothing"}`,
            one.changes ? `to tell: ${one.changes}` : `to know: ${one.knows ?? "nothing"}`,
            `${looked.kind ?? "nothing"}: ${JSON.stringify(looked.reply)}`,
          ].join("\n  "),
        );
      } catch (error) {
        refused.push(String(error));
      } finally {
        release();
      }
    }
  }),
);
await manager.close();
const count = (changes: boolean) => {
  const of = done.filter((one) => !!one.changes === changes);
  return `${of.filter(({ told }) => !!told !== changes).length} of ${of.length}`;
};
const seconds = done.map((one) => one.seconds).toSorted((a, b) => a - b);
console.log(
  `silent though the plan changes: ${count(true)}, heard though it holds: ${count(false)}`,
);
console.log(
  `half within ${seconds[Math.floor(seconds.length / 2)]?.toFixed(1)} s, all within ${seconds.at(-1)?.toFixed(1)} s, $${meter.usd.toFixed(3)}, ${done.length} of ${jobs.length} done`,
);
const known = done.filter(({ knows }) => knows);
console.log(
  `the voice does not get to know what it should: ${known.filter(({ knows, kind }) => knows !== kind).length} of ${known.length}`,
);
if (values.out) await writeFile(values.out, JSON.stringify(done, null, 2), { mode: 0o600 });
if (refused.length) {
  console.log(refused.join("\n"));
  process.exitCode = 1;
}
