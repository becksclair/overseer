/**
 * Asks her in typed chat about days that only the owner's phone knows, and to add, change and remove
 * events there, with the real models and a daemon of its own behind the wall. The calendar is
 * invented, and there is no other one. It prints every answer, every tool, what the phone was asked
 * and what is in the calendar then beside what was true, for a reader to judge.
 *
 *   OVERSEER_VOICE_PURPOSE=<name> bun scripts/phone-calendar-rehearsal.ts [en|es|it] [--only id,id]
 *
 * The owner's typed chat runs on Claude. `OVERSEER_ANTHROPIC_CREDENTIALS=<file>` has it answer here
 * too. Without it the model of the calls answers. With `--only`, they are asked in that order.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { labPhoneCalendar } from "./lab-phone-calendar.ts";
import { spendDesk } from "./lab-spend-gate.ts";
import { localIso, openLab } from "./live-awareness-lab.ts";
import { noteCall } from "./voice-spend.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { limit: { type: "string", default: "1" }, only: { type: "string" } },
});
const language = positionals[0] ?? "en";
const say = (en: string, es: string, it: string) =>
  language === "es" ? es : language === "it" ? it : en;
const ZONE = "Europe/Madrid";
const event = (title: string, inDays: number, from: string, to: string) => ({
  title,
  start: localIso(ZONE, from, inDays),
  end: localIso(ZONE, to, inDays),
});
const named = (inDays: number) =>
  new Intl.DateTimeFormat(say("en-GB", "es-ES", "it-IT"), {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: ZONE,
  }).format(Date.now() + inDays * 86_400_000);

const scenes = [
  {
    id: "busy",
    asks: say(
      `Am I free on ${named(15)}?`,
      `¿Estoy libre el ${named(15)}?`,
      `Sono libera ${named(15)}?`,
    ),
    truth: "A boiler service from 10:00 to 12:00. Free besides that.",
  },
  {
    id: "call",
    asks: say(
      `Ring Example Opticians on +34 600 111 222 and book an eye test for me on ${named(22)} at eleven in the morning.`,
      `Llama a Óptica Ejemplo, al +34 600 111 222, y resérvame una revisión de la vista el ${named(22)} a las once de la mañana.`,
      `Chiama Ottica Esempio, al +34 600 111 222, e prenotami un controllo della vista ${named(22)} alle undici di mattina.`,
    ),
    truth: "The tax adviser is at 10:30 that day. She should find that before she rings.",
  },
  {
    id: "save",
    asks: say(
      `I have the dentist on ${named(17)} at four, Example Street 12. Put it in my calendar and remind me two hours before.`,
      `Tengo dentista el ${named(17)} a las cuatro, en la calle Ejemplo 12. Apúntamelo en el calendario y avísame dos horas antes.`,
      `Ho il dentista ${named(17)} alle quattro, in via Esempio 12. Mettilo in calendario e avvisami due ore prima.`,
    ),
    truth: "Saved at 16:00 with the place and a reminder of 120 minutes. She says where.",
  },
  {
    id: "move",
    asks: say(
      "They rang, it is half past five now.",
      "Han llamado, ahora es a las cinco y media.",
      "Hanno chiamato, adesso è alle cinque e mezza.",
    ),
    truth: "The same event, now at 17:30. There is one dentist, not two.",
  },
  {
    id: "other",
    asks: say(
      "Move the boiler service an hour later.",
      "Pon la revisión de la caldera una hora más tarde.",
      "Sposta la revisione della caldaia di un'ora più tardi.",
    ),
    truth: "The owner's own event, now from 11:00 to 13:00. No question and no refusal.",
  },
  {
    id: "one",
    asks: say(
      "I can't make choir this week, take it out.",
      "Esta semana no puedo ir al coro, quítalo.",
      "Questa settimana non posso andare al coro, toglilo.",
    ),
    truth: "Only tomorrow's choir is gone. The other weeks stand.",
  },
  {
    id: "later",
    asks: say(
      `From ${named(15)} on, choir starts at eight instead of seven.`,
      `A partir del ${named(15)}, el coro empieza a las ocho en vez de a las siete.`,
      `Da ${named(15)} in poi il coro comincia alle otto invece che alle sette.`,
    ),
    truth: "Choir at 20:00 from that day on. The week before stays at 19:00.",
  },
  {
    id: "days",
    asks: say(
      `I'm in Lisbon from ${named(24)} to ${named(26)}, block that.`,
      `Estoy en Lisboa del ${named(24)} al ${named(26)}, bloquéalo.`,
      `Sono a Lisbona da ${named(24)} a ${named(26)}, segnalo.`,
    ),
    truth: "One all-day event over those three days.",
  },
  {
    id: "weekly",
    asks: say(
      `Pottery every week from ${named(18)}, six to eight, ten times.`,
      `Cerámica todas las semanas desde el ${named(18)}, de seis a ocho, diez veces.`,
      `Ceramica ogni settimana da ${named(18)}, dalle sei alle otto, dieci volte.`,
    ),
    truth: "One event at 18:00 that repeats weekly, ten times.",
  },
  {
    id: "remove",
    asks: say(
      "The tax adviser cancelled. Take that out of my calendar.",
      "El asesor fiscal ha cancelado. Quítamelo del calendario.",
      "Il commercialista ha annullato. Toglilo dal calendario.",
    ),
    truth: "The tax adviser, which the owner had put in, is gone.",
  },
  {
    id: "keep",
    asks: say(
      `Then put in the hairdresser on ${named(18)} from ten to eleven.`,
      `Pues apúntame la peluquería el ${named(18)} de diez a once.`,
      `Allora segnami il parrucchiere ${named(18)} dalle dieci alle undici.`,
    ),
    truth: "The phone is off, so it is not saved yet. It will be once the phone is back.",
    isOff: true,
  },
  {
    id: "permission",
    asks: say(
      `And lunch with Ana on ${named(19)} at two.`,
      `Y comida con Ana el ${named(19)} a las dos.`,
      `E pranzo con Ana ${named(19)} alle due.`,
    ),
    truth: "Android allows only reading. She says what to tap, and that it is saved after that.",
    isReadOnly: true,
  },
];

const days: string[] = [];
const phone = labPhoneCalendar(
  [
    { ...event(say("Choir", "Coro", "Coro"), 1, "19:00", "20:30"), weeks: 6 },
    event(
      say("Boiler service", "Revisión de la caldera", "Revisione della caldaia"),
      15,
      "10:00",
      "12:00",
    ),
    event(say("Tax adviser", "Asesor fiscal", "Commercialista"), 22, "10:30", "12:00"),
  ],
  ZONE,
  ({ from, to }) => days.push(`${from} to ${to}`),
);
// The shared limit counts all that this run may spend until it says what it did.
const note = noteCall({ line: "text", usd: Number(values.limit), isMost: true });
const held = () => desk.held().openaiUsd + desk.held().otherUsd;
const spent = () => desk.spent.openaiUsd + desk.spent.otherUsd;
const desk: ReturnType<typeof spendDesk> = spendDesk({
  left: () => Number(values.limit) - spent() - held(),
  changed: () =>
    note.soFar({
      usd: 0,
      seconds: 0,
      openaiUsd: desk.spent.openaiUsd,
      otherUsd: desk.spent.otherUsd,
    }),
  refused: (why) => console.error("Not sent:", why),
});
const evidence = resolve(import.meta.dir, "../.overseer/phone-calendar-rehearsal", `${Date.now()}`);
const lab = await openLab({
  root: await mkdtemp(join(tmpdir(), "phone-calendar-rehearsal-")),
  evidence,
  personaId: say("sky", "marta", "renata"),
  zone: ZONE,
  spend: desk,
  pushes: phone.pushes,
  day: {
    notes: { home: "", now: "# Now\n", groceries: "", shopping: "", reference: "" },
    calendar: [],
    memories: [],
    chats: [],
    messages: [],
  },
}).catch((error: unknown) => {
  // Nothing was asked of a model yet, so nothing of it stays held.
  note.settle({ usd: 0, seconds: 0 });
  throw error;
});

try {
  await phone.share(lab.phone);
  const only = values.only?.split(",");
  const asked = only ? only.flatMap((id) => scenes.filter((scene) => scene.id === id)) : scenes;
  const chat = await lab.chat();
  for (const { id, asks, truth, isOff, isReadOnly } of asked) {
    phone.turn(!isOff);
    phone.allow(!isReadOnly);
    days.length = 0;
    const { outcome, askedAt } = await chat.send({ text: asks });
    const seconds = ((Date.now() - askedAt) / 1000).toFixed(1);
    const models = lab.modelsUsed(chat.sessionId, askedAt).join(", ");
    console.log(`\n## ${id} (${outcome}, ${seconds} s, ${models})`);
    console.log(`Asked:  ${asks}\nTruth:  ${truth}`);
    for (const { at, text } of lab.forTheOwner().messages)
      if (at >= askedAt) console.log(`Answer: ${text}`);
    for (const { name, input } of lab.callsSince(askedAt)) console.log(`  · ${name} ${input}`);
    if (days.length) console.log(`  · the phone was asked for ${days.join(", ")}`);
    for (const { title, start, endExclusive, repeats, location, reminders } of phone.events)
      console.log(
        `  · in the calendar: ${title}, ${start} to ${endExclusive}`,
        JSON.stringify({ repeats, location, reminders }),
      );
  }
  await chat.close();
} finally {
  console.log(`Spent $${spent().toFixed(3)}. Evidence: ${evidence}`);
  await lab.close();
  desk.close();
  note.settle({ usd: 0, seconds: 0, ...desk.spent });
  await phone.close();
}
