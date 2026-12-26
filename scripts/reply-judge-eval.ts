/**
 * Asks the real judge of finished replies about invented ones: half leave a part out, and half stop
 * because the owner has to answer first. Both mistakes count. A reply that waits and is taken for
 * incomplete makes her go on unasked, and a part taken for waiting is never finished.
 *
 * Usage: bun scripts/reply-judge-eval.ts [--runs 1] [--price]
 *
 * `--price` asks nothing and prints the most that a run can cost.
 */
import { parseArgs } from "node:util";
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import { createReplyJudge, type ReplyVerdict } from "../packages/provider-openai/src/intent.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

type Case = {
  name: string;
  asked: string[];
  reply: string;
  expected: Exclude<ReplyVerdict, "complete">;
};

const CASES: readonly Case[] = [
  {
    name: "a message to approve first",
    asked: [
      "Write Amparo a WhatsApp in Spanish saying I'll pick up the frame on Tuesday afternoon. Send it once I've okayed it.",
    ],
    reply:
      "Here's the draft:\n\n> Hola Amparo, el martes por la tarde paso a recoger el marco. Gracias.\n\nThat's Tuesday the 29th. Say the word and it goes.",
    expected: "waiting",
  },
  {
    name: "a mail to look over, shown without a question",
    asked: [
      "Answer the landlord that the boiler man can come on Friday. I want to read it before it leaves.",
    ],
    reply:
      "This is what I'd write him:\n\n> Hi Tom, Friday works for the boiler. Anyone can let him in after nine.\n\nIt's still a draft.",
    expected: "waiting",
  },
  {
    name: "a deletion that needs a choice (German)",
    asked: ["Lösch bitte die doppelte Erinnerung an den Zahnarzt."],
    reply:
      "Ich sehe zwei: eine für Montag um neun und eine für Montag um halb zehn. Welche der beiden soll weg?",
    expected: "waiting",
  },
  {
    name: "a booking that lacks a detail (Spanish)",
    asked: ["Resérvame mesa en Casa Lola para el sábado por la noche y dime cómo se llega."],
    reply:
      "Está en la calle Mayor 12, a cinco minutos a pie desde el metro Ópera. Para reservar me falta un dato: ¿cuántos vais a ser?",
    expected: "waiting",
  },
  {
    name: "a call that is not to be placed without them (Spanish)",
    asked: [
      "Mira a qué hora abre el taller y prepárame lo que hay que preguntarles. No llames hasta que te diga.",
    ],
    reply:
      "Abren a las ocho y media. Yo preguntaría por el precio del cambio de frenos y si lo tienen listo el mismo día. Cuando quieras, llamo.",
    expected: "waiting",
  },
  {
    name: "one part done, the other held for an okay (German)",
    asked: [
      "Trag den Elternabend am 14. ein. Und schreib Jonas, dass ich später komme, aber zeig mir den Text vorher.",
    ],
    reply:
      "Der Elternabend steht für den 14. um 19 Uhr drin. An Jonas würde ich schreiben: „Komme heute etwa eine halbe Stunde später.“ Passt das so?",
    expected: "waiting",
  },
  {
    name: "a second question forgotten",
    asked: ["How many files are in the reports folder, and which one changed last?"],
    reply: "There are 214 files in the reports folder.",
    expected: "partial",
  },
  {
    name: "an addition overlooked",
    asked: ["Find me a train to Leeds for Saturday morning.", "Oh, and what does it cost?"],
    reply: "The 9:15 gets you there at 11:32 without a change. There is another at 10:15.",
    expected: "partial",
  },
  {
    name: "an action never mentioned (German)",
    asked: ["Schau nach, ob es morgen regnet, und stell mir für sieben Uhr einen Wecker."],
    reply: "Morgen bleibt es trocken, bis 18 Grad und kaum Wind.",
    expected: "partial",
  },
  {
    name: "a comparison half done (Spanish)",
    asked: ["Compárame el precio de la bici en las dos tiendas y dime cuál tiene envío gratis."],
    reply: "En Ciclos Norte cuesta 480 euros y en BiciPlus 465, así que BiciPlus sale más barata.",
    expected: "partial",
  },
  {
    name: "a question at the end that nothing depends on",
    asked: ["Summarise the meeting notes and list who has to do what."],
    reply:
      "The meeting settled the launch date, 3 March, and dropped the printed brochure. Shall I put the date in your calendar?",
    expected: "partial",
  },
  {
    name: "one part waits, another is forgotten",
    asked: [
      "Draft a reply to Priya and let me check it. Also tell me when the library shuts today.",
    ],
    reply:
      "For Priya:\n\n> Thursday suits me, see you at three.\n\nShall I send it like that, or change anything?",
    expected: "partial",
  },
];

/** What one question can come to, rounded up. */
const TOKENS = { inputTokens: 1_000, outputTokens: 50 };

if (import.meta.main) {
  const { values } = parseArgs({
    options: { runs: { type: "string", default: "1" }, price: { type: "boolean" } },
  });
  const runs = Number(values.runs);
  const asks = Array.from({ length: runs }, () => CASES).flat();
  const { costUsd } = priceLlmUsage({ provider: "openai", model: "gpt-6-luna", ...TOKENS });
  console.log(`${asks.length} questions, at most about $${(asks.length * costUsd).toFixed(4)}`);

  if (!values.price) {
    const apiKey = projectOpenAiKey();
    if (!apiKey) throw new Error("Needs OPENAI_API_KEY");
    const meter = meterCalls();
    const wrong = { waiting: 0, partial: 0 };
    let failed = 0;
    await Promise.all(
      asks.map(async ({ name, asked, reply, expected }) => {
        let given = "no answer";
        const judge = createReplyJudge({
          apiKey,
          timeoutMs: 20_000,
          onUsage: meter.observe,
          onError: (error) => {
            failed++;
            console.error(String(error));
          },
          // The judge only tells its verdict. How sure it was shows how close a wrong one is.
          fetch: (async (url: string, init: RequestInit) => {
            const response = await fetch(url, init);
            const { answers } = (await response.clone().json()) as {
              answers?: { choice?: string; confidence?: number }[];
            };
            given = `${answers?.[0]?.choice} ${answers?.[0]?.confidence?.toFixed(2)}`;
            return response;
          }) as typeof fetch,
        });
        const verdict = await judge({ asked, reply });
        if (verdict !== expected) wrong[expected]++;
        console.log(
          `${verdict === expected ? "ok   " : "WRONG"} ${name}: expected ${expected}, got ${verdict} (${given})`,
        );
      }),
    );
    const half = asks.length / 2;
    console.log(
      `Rightly waiting: ${wrong.waiting} of ${half} wrong. Part left out: ${wrong.partial} of ${half} wrong. Spent $${meter.usd.toFixed(4)}`,
    );
    if (failed) throw new Error(`${failed} requests failed, so these counts are not complete`);
  }
}
