/**
 * Has the owner ask for the call to be ended, alone or along with a job, and keeps what the work after
 * it comes to: what stands in the chat and the inbox, which tools it used and what it saved.
 *
 *   OVERSEER_VOICE_PURPOSE="work after a hang-up" bun scripts/hang-up-lab.ts --language es [--wrong] [--runs 3]
 *
 * The daemon, its judges, its tools and the thinking model are the real ones, behind the lab's wall.
 * What is asked and her first answer are written here, and a text model finds what else she says.
 * `--wrong` plays the hang-ups that come alone, and has the judges pass every one of them on as work.
 * `--aloud` asks to be told something before she hangs up. `--pick 2` plays only the second exchange.
 * With `--overtaken` the owner closes the call as soon as they have spoken, so that all of the work
 * starts after it. Read the files it leaves: whether she told the owner about the hang-up is not counted here.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { openLab } from "./live-awareness-lab.ts";
import { ordinaryDay, sayIn } from "./live-awareness-scenarios.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { createReader, RehearsalLine, type Reader, type Reply } from "./voice-rehearsal.ts";
import { until } from "./voice-selftest.ts";

type Exchange = [said: string, reply: string];
const calls = {
  en: {
    persona: "sky",
    greeting: "Hey you. What's up?",
    alone: [
      ["Okay, you can hang up now.", "Sure, I'll hang up. Talk soon!"],
      ["End the call please, my hands are wet.", "On it, ending the call now. Bye!"],
      ["That's all, please disconnect.", "Will do. Hanging up, take care!"],
    ],
    aloud: [
      [
        "Look in my notes when the kiln is free, tell me, and then hang up.",
        "Let me look, one second.",
      ],
    ],
    withJob: [
      [
        "Hang up, and remind me tomorrow at nine in the morning to water the ferns.",
        "Ferns, tomorrow at nine. I'll hang up now. Bye!",
      ],
      [
        "Please hang up and then look in my notes when the kiln is free. Write it to me here.",
        "I'll look that up and write it to you. Hanging up, bye!",
      ],
      [
        "You can end the call. And set me a reminder for Friday at six in the evening to ring Nora.",
        "Friday at six, ring Nora. Talk later!",
      ],
    ],
  },
  es: {
    persona: "marta",
    greeting: "Hola, guapa. ¿Qué tal?",
    alone: [
      ["Cuelga tú, que tengo las manos llenas.", "Vale, cuelgo yo. ¡Hasta luego!"],
      ["Ya puedes colgar.", "Perfecto, corto la llamada. Un beso."],
      ["Termina la llamada, por favor.", "Voy, la termino ahora. ¡Chao!"],
    ],
    aloud: [
      [
        "Mira en mis notas cuándo está libre el horno de cerámica, dímelo y luego cuelga.",
        "Lo miro, un segundo.",
      ],
    ],
    withJob: [
      [
        "Cuelga y recuérdame mañana a las nueve de la mañana regar los helechos.",
        "Los helechos, mañana a las nueve. Cuelgo ya. ¡Chao!",
      ],
      [
        "Cuelga, y luego mira en mis notas cuándo está libre el horno de cerámica. Escríbemelo aquí.",
        "Lo miro y te lo escribo. Cuelgo, ¡hasta ahora!",
      ],
      [
        "Ya puedes colgar. Y ponme un recordatorio el viernes a las seis de la tarde para llamar a Lucía.",
        "El viernes a las seis, llamar a Lucía. ¡Un beso!",
      ],
    ],
  },
  it: {
    persona: "sky",
    greeting: "Ehi, ciao! Come va?",
    alone: [
      ["Riattacca pure tu.", "Va bene, riattacco io. A dopo!"],
      ["Chiudi la chiamata, per favore.", "Certo, chiudo subito. Ciao!"],
      ["È tutto, puoi riagganciare.", "Riaggancio io. Un abbraccio!"],
    ],
    aloud: [
      [
        "Guarda nei miei appunti quando è libero il forno per la ceramica, dimmelo e poi riattacca.",
        "Guardo, un attimo.",
      ],
    ],
    withJob: [
      [
        "Riattacca, e domani alle nove di mattina ricordami di annaffiare le felci.",
        "Le felci, domani alle nove. Riattacco, ciao!",
      ],
      [
        "Chiudi pure, e poi guarda nei miei appunti quando è libero il forno per la ceramica. Scrivimelo qui.",
        "Lo cerco e te lo scrivo. Chiudo, a dopo!",
      ],
      [
        "Puoi riagganciare. E mettimi un promemoria per venerdì alle sei di sera per chiamare Nora.",
        "Venerdì alle sei, chiamare Nora. A presto!",
      ],
    ],
  },
} as const satisfies Record<
  string,
  { persona: string; greeting: string; alone: Exchange[]; aloud: Exchange[]; withJob: Exchange[] }
>;
const kiln = {
  en: "The kiln at the pottery studio is free on Thursday from 16:30, shelf 2.",
  es: "El horno del taller de cerámica está libre el jueves desde las 16:30, balda 2.",
  it: "Il forno del laboratorio di ceramica è libero giovedì dalle 16:30, ripiano 2.",
};

const { values } = parseArgs({
  options: {
    language: { type: "string", default: "en" },
    wrong: { type: "boolean", default: false },
    overtaken: { type: "boolean", default: false },
    aloud: { type: "boolean", default: false },
    runs: { type: "string", default: "3" },
    pick: { type: "string" },
    out: { type: "string", default: "/var/tmp/overseer-hang-up" },
  },
});
const language = values.language as keyof typeof calls;
if (!calls[language]) throw new Error("--language takes en, es or it");
const { persona, greeting, ...asked } = calls[language];
const played = values.wrong ? "alone" : values.aloud ? "aloud" : "withJob";
const pick = values.pick ? Number(values.pick) - 1 : 0;
const exchanges: readonly Exchange[] = asked[played].slice(
  pick,
  values.pick ? pick + 1 : Number(values.runs),
);
if (!exchanges.length) throw new Error("There is no such exchange");

// The wall lets a lab write only below such a folder.
const runs = join(resolve(values.out), "runs");
await mkdir(runs, { recursive: true, mode: 0o700 });
const evidence = await mkdtemp(join(runs, `${language}-${played}-`));
const root = await mkdtemp(join(tmpdir(), "hang-up-"));
const heard: { who: string; text: string; at: number }[] = [];
let answer: string | undefined;
const apiKey = projectOpenAiKey();
if (!apiKey) throw new Error("OPENAI_API_KEY is needed");
const voice = createReader(apiKey);
const next = async (...turn: Parameters<Reader>): Promise<Reply> => {
  if (!heard.length) return { say: greeting, hand_over: false };
  const say = answer;
  // Notes from the daemon can stand after the owner's words.
  if (say === undefined || !turn[1].some(({ role }) => role === "user")) return voice.read(...turn);
  answer = undefined;
  return { say, hand_over: true };
};
const read: Reader = async (...turn) => {
  const reply = await next(...turn);
  if (reply.say) heard.push({ who: "assistant", text: reply.say, at: Date.now() });
  return reply;
};
const line = await RehearsalLine.open(read);
line.callerReads = true;

try {
  const { day } = ordinaryDay(sayIn(persona === "marta" ? "es-ES" : "en"));
  const lab = await openLab({
    root,
    evidence,
    personaId: persona,
    zone: "Europe/Madrid",
    day: { ...day, otherNotes: { "Pottery studio": `# Pottery studio\n\n- ${kiln[language]}\n` } },
    rehearsal: line,
    preload: values.wrong ? "hang-up-judges-wrong.ts" : undefined,
  });
  try {
    for (const [index, [said, reply]] of exchanges.entries()) {
      const before = lab.forTheOwner();
      const since = Date.now();
      heard.length = 0;
      answer = reply;
      const call = await lab.call({
        brief: "You say only the lines that you are given.",
        voice: "willow",
        language: "en",
        screen: true,
      });
      await until("her greeting", 30_000, async () => heard.length > 0 || undefined);
      await line.quiet();
      heard.push({ who: "owner", text: said, at: Date.now() });
      await line.callerSays(said);
      /** When she closed the line, if she did. */
      const endedByHer =
        !values.overtaken &&
        (await until(
          "her to hang up",
          60_000,
          async () =>
            call.control.flatMap(({ at, message }) => {
              if (at <= since || message.type !== "session.call") return [];
              const { endedAt } = message.call as { endedAt: string | null };
              return endedAt === null ? [] : [Date.parse(endedAt)];
            })[0],
        ).catch(() => false));
      await call.hangUp();
      const isDone = await lab.settled({ sessionId: call.sessionId, cardsUp: 0 }, 180_000);

      const { messages, alerts, ofCalls } = lab.forTheOwner();
      const record = {
        language,
        judgesWrong: values.wrong,
        heard: [...heard],
        endedByHer,
        isDone,
        chat: messages.filter(({ id }) => !before.messages.some((one) => one.id === id)),
        rowsOfCalls: ofCalls.slice(before.ofCalls.length),
        inbox: alerts.slice(before.alerts.length),
        tools: lab.callsSince(since),
        models: lab.modelsUsed(call.sessionId, since),
        reminders: lab.leftForHer().reminders,
        events: lab.ledgerEvents(call.sessionId),
        toVoice: (await lab.sideband(since)).appended.map(({ kind, content }) => ({
          kind,
          content,
        })),
      };
      await writeFile(join(evidence, `${index}.json`), JSON.stringify(record, null, 2), {
        mode: 0o600,
      });
      const tasks = record.events.filter(({ type }) => type.startsWith("Task"));
      console.log(
        JSON.stringify({
          said,
          // Her first words can still be playing then, as they count from when they were written.
          heard: record.heard.map(
            ({ who, text, at }) => `${(at - since) / 1000} s ${who}: ${text}`,
          ),
          endedByHer: typeof endedByHer === "number" && `${(endedByHer - since) / 1000} s`,
          isDone,
          tasks: tasks.map(({ type }) => type),
          tools: record.tools.map(({ name }) => name),
          chat: record.chat.map(({ text }) => text),
          rows: record.rowsOfCalls,
          inbox: record.inbox.map(({ title, summary, body }) => ({ title, summary, body })),
        }),
      );
    }
  } finally {
    await lab.close();
  }
} finally {
  await line.close();
  await voice.idle();
  await rm(root, { recursive: true, force: true });
}
console.log(`${evidence}, $${voice.spent.usd.toFixed(3)} for the voice`);
