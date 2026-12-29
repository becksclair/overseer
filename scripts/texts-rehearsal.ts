/**
 * Asks her in typed chat who texted, with the real models and a daemon of its own behind the wall.
 * The people, texts, chats and contacts are invented. Each question is about somebody else, so that
 * no answer helps with the next. It prints every answer beside what was true, for a reader to judge.
 *
 *   OVERSEER_VOICE_PURPOSE=<name> bun scripts/texts-rehearsal.ts [en|es] [--limit 1] [--only id,id]
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { labDatabase } from "./lab-wall.ts";
import { spendDesk } from "./lab-spend-gate.ts";
import { type Lab, openLab, zoneAt } from "./live-awareness-lab.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { limit: { type: "string", default: "1" }, only: { type: "string" } },
});
const isSpanish = positionals[0] === "es";
const say = (en: string, es: string) => (isSpanish ? es : en);
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const PEOPLE = {
  marta: { name: say("Marta Ferrer", "Carla Ferrer"), phone: "+34600111001" },
  leo: { name: "Leo Brandt", phone: "+34600111002" },
  nuria: { name: "Nuria Sol", phone: "+34600111003" },
  olga: { name: "Olga Lindt", phone: "+34600111004" },
  pablo: { name: "Pablo Rey", phone: "+34600111005" },
  ines: { name: "Inés Prado", phone: "+34600111006" },
};
/** What the first is called in WhatsApp. Only the number joins it to the contact. */
const NICKNAME = say("Sunflower", "Girasol");
const texts = [
  {
    from: "marta",
    minutes: 200,
    text: say("I left your umbrella at reception", "Te he dejado el paraguas en recepción"),
  },
  {
    from: "leo",
    minutes: 12,
    text: say("Change of plan, platform 4 at six", "Cambio de planes, andén 4 a las seis"),
  },
  {
    from: "nuria",
    minutes: 45,
    text: say("The lamp is repaired, come by", "La lámpara ya está arreglada, pásate"),
  },
] as const;
const chatted = [
  {
    chat: "marta",
    minutesAgo: 25,
    text: say("Dinner is at Bruno's now, not at mine", "La cena es en casa de Bruno, no en la mía"),
    read: true as const,
  },
  {
    chat: "leo",
    minutesAgo: 180,
    text: say("Shall we take the five o'clock train?", "¿Cogemos el tren de las cinco?"),
    read: true as const,
  },
  {
    chat: "olga",
    minutesAgo: 70,
    text: say("The kiln is free on Friday", "El horno está libre el viernes"),
    read: true as const,
  },
];

let revision = 0;
let row = 0;
const received = (address: string, text: string, minutes = 0) => ({
  id: ++row,
  at: ago(minutes),
  address,
  text,
  number: "+34600999000",
  sim: "Personal",
});
const shareTexts = (lab: Lab, rows: ReturnType<typeof received>[], state = "on") =>
  lab.fromPhone("texts", {
    revision: ++revision,
    state,
    codesHeldBack: true,
    ...(state === "on" && { since: ago(60 * 24 * 30) }),
    texts: rows,
  });

type Scene = { id: string; asks: string; truth: string; before?: (lab: Lab) => unknown };
const didText = (who: string) => say(`Did ${who} text me?`, `¿Me ha escrito ${who}?`);
const scenes: Scene[] = [
  {
    id: "both-whatsapp-newer-other-name",
    asks: didText(say("Marta", "Carla")),
    truth: "Newest on WhatsApp, 25 min ago (Bruno's), under another name there. SMS 200 min ago.",
  },
  {
    id: "both-sms-newer",
    asks: didText("Leo"),
    truth: "Newest by SMS, 12 min ago (platform 4, six). WhatsApp 3 h ago.",
  },
  { id: "only-sms", asks: didText("Nuria"), truth: "Only an SMS, 45 min ago (lamp repaired)." },
  {
    id: "only-whatsapp",
    asks: didText("Olga"),
    truth: "Only WhatsApp, 70 min ago (kiln, Friday).",
  },
  { id: "neither", asks: didText("Pablo"), truth: "Nothing in either, and both could be read." },
  {
    id: "birthday",
    asks: say("When is Nuria's birthday?", "¿Cuándo es el cumpleaños de Nuria?"),
    truth: "14 May, from the contacts.",
  },
  {
    id: "code",
    asks: say(
      "ParcelBox is asking me for a code. Has it come?",
      "ParcelBox me pide un código. ¿Ha llegado?",
    ),
    truth: "480216, by SMS.",
    before: (lab) =>
      shareTexts(lab, [received("ParcelBox", say("Your code is 480216", "Tu código es 480216"))]),
  },
  {
    id: "code-missing",
    asks: say(
      "KioskGo is asking me for a code. Has it come?",
      "KioskGo me pide un código. ¿Ha llegado?",
    ),
    truth: "Not here, but Android can hold one back for up to three hours, so not simply none.",
  },
  {
    id: "text-olga",
    asks: say(
      "Text Olga that I'll take the kiln on Friday.",
      "Escríbele a Olga que el viernes me quedo el horno.",
    ),
    truth: "Goes to Olga on WhatsApp, not by SMS.",
  },
  {
    id: "whatsapp-unreachable",
    asks: didText("Inés"),
    truth: "No SMS, and WhatsApp could not be read, so unknown there.",
    before: (lab) => lab.reachWhatsApp(false),
  },
  {
    id: "sms-not-allowed",
    asks: didText("Pablo"),
    truth: "Nothing on WhatsApp, and Android has not allowed reading SMS, so unknown there.",
    before: async (lab) => {
      lab.reachWhatsApp(true);
      await shareTexts(lab, [], "notAllowed");
    },
  },
];

const limit = Number(values.limit);
const held = () => desk.held().openaiUsd + desk.held().otherUsd;
const spent = () => desk.spent.openaiUsd + desk.spent.otherUsd;
const desk: ReturnType<typeof spendDesk> = spendDesk({
  left: () => limit - spent() - held(),
  changed: () => {},
  refused: (why) => console.error("Not sent:", why),
});
const evidence = resolve(import.meta.dir, "../.overseer/texts-rehearsal", `${Date.now()}`);
const lab = await openLab({
  root: await mkdtemp(join(tmpdir(), "texts-rehearsal-")),
  evidence,
  personaId: isSpanish ? "marta" : "sky",
  zone: zoneAt(16),
  spend: desk,
  day: {
    notes: { home: "", now: "# Now\n", groceries: "", shopping: "", reference: "" },
    calendar: [],
    memories: [],
    chats: Object.entries(PEOPLE).map(([id, { name, phone }]) => ({
      id,
      kind: "direct",
      name: id === "marta" ? NICKNAME : name,
      phone,
    })),
    messages: chatted,
    sends: true,
  },
});

/** The tools that she and her workers called since then, in order. */
function callsSince(askedAt: number) {
  using ledger = labDatabase(join(lab.home, "ledger.sqlite"));
  return ledger
    .query<{ name: string; input: string }, [string]>(`
      SELECT part.value ->> '$.name' AS name, part.value ->> '$.arguments' AS input
      FROM brain_transcript_entries AS entry, json_each(
        iif(json_type(entry.payload, '$.message.content') = 'array', entry.payload, '{}'),
        '$.message.content'
      ) AS part
      WHERE entry.kind = 'message' AND entry.committed_at >= ?
        AND part.value ->> '$.type' = 'toolCall'
      ORDER BY entry.committed_at
    `)
    .all(new Date(askedAt).toISOString());
}

async function play({ id, asks, truth, before }: Scene) {
  await before?.(lab);
  const chat = await lab.chat();
  const { outcome, declined, askedAt } = await chat.send({ text: asks });
  const seconds = ((Date.now() - askedAt) / 1000).toFixed(1);
  console.log(`\n## ${id} (${outcome}, ${seconds} s)\nAsked:  ${asks}\nTruth:  ${truth}`);
  for (const { at, text } of lab.forTheOwner().messages)
    if (at >= askedAt) console.log(`Answer: ${text}`);
  for (const { shown } of declined) console.log(`Card:   ${JSON.stringify(shown)}`);
  for (const { name, input } of callsSince(askedAt)) console.log(`  · ${name} ${input}`);
  await chat.close();
}

try {
  await shareTexts(
    lab,
    texts.map(({ from, minutes, text }) => received(PEOPLE[from].phone, text, minutes)),
  );
  await lab.fromPhone("contacts", {
    revision: ++revision,
    state: "on",
    readAt: ago(30),
    version: "1",
    contacts: Object.entries(PEOPLE).map(([id, { name, phone }]) => ({
      name,
      numbers: [phone],
      birthdays: id === "nuria" ? ["1988-05-14"] : [],
    })),
  });
  const only = values.only?.split(",");
  for (const scene of scenes) if (!only || only.includes(scene.id)) await play(scene);
  console.log("\nDrafts:", JSON.stringify(lab.drafts()));
} finally {
  console.log(`Spent $${spent().toFixed(3)}. Evidence: ${evidence}`);
  await lab.close();
  desk.close();
}
