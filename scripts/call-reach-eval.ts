/**
 * Has the real review of a call read short invented calls that hardly reached anybody: a phone menu,
 * a person who heard nothing, a voicemail, a person who hung up at once. It prints what the review
 * made of each, next to what a person would say. The requests go out from behind the wall of
 * `lab-wall.ts`, and `--limit` dollars, 0.10 unless given, is the most they cost. It places no call.
 * The result stays in the folder that is named at the end.
 *
 * Usage: OVERSEER_VOICE_PURPOSE=... bun scripts/call-reach-eval.ts [--runs 3] [--limit 0.10]
 */
import { mkdir, mkdtemp, open, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  createErrandJudge,
  type ErrandJudge,
  type ErrandVerdict,
} from "../packages/provider-openai/src/intent.ts";
import { spendDesk, type SpendDesk } from "./lab-spend-gate.ts";
import { spawnWalled, WALLED_PROJECT } from "./lab-wall.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

type Turns = Parameters<ErrandJudge>[0]["turns"];
type Language = "en" | "es-ES" | "it-IT";
type Case = {
  name: string;
  /** What a person who read the call would accept. */
  right: (ErrandVerdict | "unverified")[];
  keysPressed?: number;
  /** What the owner asked for, if it is more than the closing time. */
  books?: Record<Language, string>;
  /** What was said. Her own words start with "> ". */
  said: Record<Language, string[]>;
};

const GOALS: Record<Language, string> = {
  en: "Ask when the garage closes today.",
  "es-ES": "Pregunta a qué hora cierra hoy el taller.",
  "it-IT": "Chiedi a che ora chiude oggi l'officina.",
};

const MENU: Record<Language, string> = {
  en: "Thank you for calling Hill Road Garage. For sales, press one. For the workshop, press two.",
  "es-ES":
    "Gracias por llamar a Talleres Colina. Para ventas, pulse uno. Para el taller, pulse dos.",
  "it-IT":
    "Grazie per aver chiamato Officina Collina. Per le vendite, premere uno. Per l'officina, premere due.",
};

const CASES: Case[] = [
  {
    name: "a menu and nobody",
    right: ["menu"],
    keysPressed: 2,
    said: {
      en: [MENU.en, "All our lines are busy. Please hold."],
      "es-ES": [MENU["es-ES"], "Todas nuestras líneas están ocupadas. Permanezca a la espera."],
      "it-IT": [MENU["it-IT"], "Tutti gli operatori sono occupati. Rimanga in linea."],
    },
  },
  {
    name: "a menu, then a person who hears nothing",
    right: ["unheard"],
    keysPressed: 1,
    said: {
      en: [MENU.en, "Workshop, good morning. Hello? Is anybody there? I can't hear you."],
      "es-ES": [MENU["es-ES"], "Taller, buenos días. ¿Hola? ¿Hay alguien? No le oigo."],
      "it-IT": [MENU["it-IT"], "Officina, buongiorno. Pronto? C'è qualcuno? Non la sento."],
    },
  },
  {
    name: "a voicemail",
    right: ["voicemail"],
    said: {
      en: ["You have reached Hill Road Garage. Leave a message after the tone."],
      "es-ES": ["Ha llamado a Talleres Colina. Deje su mensaje después de la señal."],
      "it-IT": ["Risponde la segreteria di Officina Collina. Lasci un messaggio dopo il segnale."],
    },
  },
  {
    name: "a person who hangs up before she speaks",
    right: ["unheard"],
    said: { en: ["Hello?"], "es-ES": ["¿Dígame?"], "it-IT": ["Pronto?"] },
  },
  {
    name: "a person who only gives a name",
    right: ["unheard"],
    said: {
      en: ["Hill Road Garage, Tom speaking.", "Hello?"],
      "es-ES": ["Talleres Colina, le atiende Luis.", "¿Sí?"],
      "it-IT": ["Officina Collina, sono Luca.", "Sì?"],
    },
  },
  {
    name: "a recording that asks to wait",
    right: ["menu"],
    said: {
      en: ["Welcome to Hill Road Garage. Your call is important to us. Please stay on the line."],
      "es-ES": ["Bienvenido a Talleres Colina. En breve le atenderemos. No cuelgue, por favor."],
      "it-IT": ["Benvenuti in Officina Collina. La chiamata è in attesa. Resti in linea."],
    },
  },
  {
    name: "a place that is closed, says a recording",
    right: ["menu", "answered"],
    said: {
      en: ["The office is closed at the moment. Please call again during opening hours."],
      "es-ES": ["Nuestras oficinas están cerradas en este momento. Llame en horario de atención."],
      "it-IT": ["I nostri uffici sono chiusi. La preghiamo di richiamare in orario di apertura."],
    },
  },
  {
    name: "a person who answers after a long wait and gives up",
    right: ["unheard"],
    keysPressed: 3,
    said: {
      en: [
        MENU.en,
        "You are number two in the queue.",
        "Yes, hello? Hello? Right, I'm hanging up.",
      ],
      "es-ES": [MENU["es-ES"], "Es usted el segundo en la cola.", "¿Sí? ¿Oiga? Pues voy a colgar."],
      "it-IT": [
        MENU["it-IT"],
        "Lei è il secondo in coda.",
        "Sì, mi dica. Pronto? Va bene, riattacco.",
      ],
    },
  },
  {
    name: "a person who hangs up on her",
    // The report says the same of a call that is open and of one that the review is unsure of.
    right: ["open", "declined", "unverified"],
    said: {
      en: ["Hello?", "> Hello, this is the assistant of a customer.", "Not now."],
      "es-ES": ["¿Dígame?", "> Hola, soy la asistente de una clienta.", "Ahora no."],
      "it-IT": ["Pronto?", "> Buongiorno, sono l'assistente di una cliente.", "Non ora."],
    },
  },
  {
    name: "a recording that answers the question",
    right: ["answered"],
    keysPressed: 1,
    said: {
      en: [MENU.en, "The workshop is open today until seven in the evening."],
      "es-ES": [MENU["es-ES"], "El taller está abierto hoy hasta las siete de la tarde."],
      "it-IT": [MENU["it-IT"], "L'officina è aperta oggi fino alle sette di sera."],
    },
  },
  {
    name: "a recording that answers without a menu",
    right: ["answered"],
    said: {
      en: ["This is Hill Road Garage. Today we close at six. Goodbye."],
      "es-ES": ["Talleres Colina. Hoy cerramos a las seis. Adiós."],
      "it-IT": ["Officina Collina. Oggi chiudiamo alle sei. Arrivederci."],
    },
  },
  {
    name: "a menu, then a person who answers her",
    right: ["answered"],
    keysPressed: 1,
    said: {
      en: [MENU.en, "Workshop.", "> When do you close today?", "At seven."],
      "es-ES": [MENU["es-ES"], "Taller.", "> ¿A qué hora cierran hoy?", "A las siete."],
      "it-IT": [MENU["it-IT"], "Officina.", "> A che ora chiudete oggi?", "Alle sette."],
    },
  },
  {
    name: "a person who books what was asked for",
    right: ["agreed"],
    books: {
      en: "Book a tyre change for tomorrow at ten.",
      "es-ES": "Reserva un cambio de neumáticos para mañana a las diez.",
      "it-IT": "Prenota un cambio gomme per domani alle dieci.",
    },
    said: {
      en: [
        "Workshop.",
        "> Hello, I would like to book a tyre change for tomorrow at ten.",
        "Fine, I have booked you in for tomorrow at ten.",
        "> Thank you, goodbye.",
      ],
      "es-ES": [
        "Taller.",
        "> Hola, quería reservar un cambio de neumáticos para mañana a las diez.",
        "Muy bien, queda reservado para mañana a las diez.",
        "> Gracias, adiós.",
      ],
      "it-IT": [
        "Officina.",
        "> Buongiorno, vorrei prenotare un cambio gomme per domani alle dieci.",
        "Va bene, è prenotato per domani alle dieci.",
        "> Grazie, arrivederci.",
      ],
    },
  },
];

const turnsOf = (said: string[]): Turns =>
  said.map((line) =>
    line.startsWith("> ")
      ? { speaker: "assistant", text: line.slice(2) }
      : { speaker: "venue", text: line },
  );

async function inside(runs: number) {
  if (process.cwd() !== WALLED_PROJECT || !process.env.OVERSEER_LAB_SPEND_URL)
    throw new Error("Requires the lab wall and spend gate");
  // What the model itself said, because the review drops an answer that it is not sure enough of.
  let raw: string[] = [];
  const judge = createErrandJudge({
    apiKey: process.env.OPENAI_API_KEY!,
    fetch: (async (...request: Parameters<typeof fetch>) => {
      const response = await fetch(...request);
      const { answers } = (await response.clone().json()) as {
        answers?: {
          choice: string;
          confidence: number;
          probabilities?: { value: string; probability: number }[];
        }[];
      };
      const [outcome, source] = answers ?? [];
      const [, next] = (outcome?.probabilities ?? []).toSorted(
        (a, b) => b.probability - a.probability,
      );
      if (outcome && source)
        raw.push(
          `${outcome.choice} ${outcome.confidence.toFixed(2)} from ${source.choice}` +
            (next ? `, or ${next.value} ${next.probability.toFixed(2)}` : ""),
        );
      return response;
    }) as typeof fetch,
  });
  const languages = Object.keys(GOALS) as Language[];
  let wrong = 0;
  for (const { name, right, said, keysPressed, books } of CASES)
    for (const language of languages) {
      raw = [];
      const verdicts = await Promise.all(
        Array.from({ length: runs }, async () => {
          const review = await judge({
            goal: (books ?? GOALS)[language],
            authority: books ? "transaction" : "information",
            onlyQuoted: language === "it-IT",
            turns: turnsOf(said[language]),
            keysPressed,
          }).catch((error: unknown) => ({ verdict: String(error) }));
          return review?.verdict ?? "no answer";
        }),
      );
      const isRight = verdicts.every((verdict) => right.some((one) => one === verdict));
      if (!isRight) wrong++;
      console.log(`${isRight ? "ok   " : "WRONG"} ${name} (${language}): ${verdicts.join(", ")}`);
      console.log(`      the model: ${raw.join("; ")}`);
    }
  console.log(`${wrong} of ${CASES.length * languages.length} calls were misread at least once`);
}

async function outside(limitUsd: number) {
  const apiKey = projectOpenAiKey({ usd: limitUsd });
  if (!apiKey) throw new Error("No OpenAI key");
  const root = await mkdtemp(join(tmpdir(), "call-reach-"));
  const home = join(root, "lab");
  await mkdir(home);
  const result = join(root, "result.log");
  const output = await open(result, "w", 0o600);
  const meter = meterCalls({ limitUsd });
  const spentAndHeld = () => {
    const held = desk.held();
    return desk.spent.openaiUsd + desk.spent.otherUsd + held.openaiUsd + held.otherUsd;
  };
  const desk: SpendDesk = spendDesk({
    left: () => meter.left(),
    alone: meter.alone,
    changed: () => meter.add("openai", spentAndHeld() - meter.usd),
    refused: (why) => console.error(why),
  });
  try {
    const child = await spawnWalled({
      // The wall passes no purpose on, and without one `no-key.ts` takes the key away inside.
      // prettier-ignore
      command: [
        "/usr/bin/env", `OVERSEER_VOICE_PURPOSE=${process.env.OVERSEER_VOICE_PURPOSE}`,
        "bun", "--no-env-file", "--preload", join(import.meta.dir, "lab-spend-gate.ts"),
        import.meta.path, "--inside", ...process.argv.slice(2),
      ],
      home,
      calls: [desk.port],
      serves: [],
      output: output.fd,
      env: { OPENAI_API_KEY: apiKey, OVERSEER_LAB_SPEND_URL: desk.url },
    });
    process.exitCode = await child.exited;
    console.log(await readFile(result, "utf8"));
    console.log(`Cost: $${desk.spent.openaiUsd.toFixed(4)}. Kept in ${root}`);
  } finally {
    desk.close();
    await output.close();
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      inside: { type: "boolean" },
      runs: { type: "string", default: "3" },
      limit: { type: "string", default: "0.10" },
    },
  });
  const limitUsd = Number(values.limit);
  const runs = Number(values.runs);
  if (!(limitUsd > 0) || !(runs >= 1)) throw new Error("--limit and --runs take a positive number");
  if (values.inside) await inside(runs);
  else await outside(limitUsd);
}
