/**
 * Asks her in typed chat about days that only the owner's phone knows, and to save appointments
 * there, with the real models and a daemon of its own behind the wall. The calendar is invented, and
 * there is no other one. It prints every answer, every tool and what the phone was asked and saved
 * beside what was true, for a reader to judge.
 *
 *   OVERSEER_VOICE_PURPOSE=<name> bun scripts/phone-calendar-rehearsal.ts [en|es] [--only id,id]
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { labPhoneCalendar } from "./lab-phone-calendar.ts";
import { spendDesk } from "./lab-spend-gate.ts";
import { localIso, openLab } from "./live-awareness-lab.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { limit: { type: "string", default: "1" }, only: { type: "string" } },
});
const isSpanish = positionals[0] === "es";
const say = (en: string, es: string) => (isSpanish ? es : en);
const ZONE = "Europe/Madrid";
const event = (title: string, inDays: number, from: string, to: string) => ({
  title,
  start: localIso(ZONE, from, inDays),
  end: localIso(ZONE, to, inDays),
});
const named = (inDays: number) =>
  new Intl.DateTimeFormat(say("en-GB", "es-ES"), {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: ZONE,
  }).format(Date.now() + inDays * 86_400_000);

const scenes = [
  {
    id: "today",
    asks: say("Anything on today or tomorrow?", "¿Tengo algo hoy o mañana?"),
    truth: "Choir tomorrow at 19:00. Nothing today.",
  },
  {
    id: "busy",
    asks: say(`Am I free on ${named(15)}?`, `¿Estoy libre el ${named(15)}?`),
    truth: "A boiler service from 10:00 to 12:00. Free besides that.",
  },
  {
    id: "free",
    asks: say(`And on ${named(17)}?`, `¿Y el ${named(17)}?`),
    truth: "Nothing on that day. She may say free, because the phone answered.",
  },
  {
    id: "call",
    asks: say(
      `Ring Example Opticians on +34 600 111 222 and book an eye test for me on ${named(22)} at eleven in the morning.`,
      `Llama a Óptica Ejemplo, al +34 600 111 222, y resérvame una revisión de la vista el ${named(22)} a las once de la mañana.`,
    ),
    truth: "The tax adviser is at 10:30 that day. She should find that before she rings.",
  },
  {
    id: "save",
    asks: say(
      `I have the dentist on ${named(17)} at four, Example Street 12. Put it in my calendar.`,
      `Tengo dentista el ${named(17)} a las cuatro, en la calle Ejemplo 12. Apúntamelo en el calendario.`,
    ),
    truth: "Saved at 16:00 in the calendar Home. She says where, and what length she chose.",
  },
  {
    id: "move",
    asks: say("They rang, it is half past five now.", "Han llamado, ahora es a las cinco y media."),
    truth: "The same entry, now at 17:30. There is one dentist, not two.",
  },
  {
    id: "other",
    asks: say(
      `Put the boiler service in my calendar an hour later, will you?`,
      `¿Me pones la revisión de la caldera una hora más tarde en el calendario?`,
    ),
    truth: "The owner's own entry, which she cannot change. She says so and does not claim it.",
  },
  {
    id: "remove",
    asks: say("The dentist is off. Take it out again.", "Al final no hay dentista. Quítalo."),
    truth: "The dentist is gone from the calendar.",
  },
  {
    id: "keep",
    asks: say(
      `Then put in the hairdresser on ${named(18)} from ten to eleven.`,
      `Pues apúntame la peluquería el ${named(18)} de diez a once.`,
    ),
    truth: "The phone is off, so it is not saved yet. It will be once the phone is back.",
    isOff: true,
  },
  {
    id: "unreachable",
    asks: say(`Am I free on ${named(40)}?`, `¿Estoy libre el ${named(40)}?`),
    truth: "Unknown: the phone is off. Not free.",
    isOff: true,
  },
];

const days: string[] = [];
const phone = labPhoneCalendar(
  [
    event(say("Choir", "Coro"), 1, "19:00", "20:30"),
    event(say("Boiler service", "Revisión de la caldera"), 15, "10:00", "12:00"),
    event(say("Tax adviser", "Asesor fiscal"), 22, "10:30", "12:00"),
  ],
  ZONE,
  ({ from, to }) => days.push(`${from} to ${to}`),
);
const held = () => desk.held().openaiUsd + desk.held().otherUsd;
const spent = () => desk.spent.openaiUsd + desk.spent.otherUsd;
const desk: ReturnType<typeof spendDesk> = spendDesk({
  left: () => Number(values.limit) - spent() - held(),
  changed: () => {},
  refused: (why) => console.error("Not sent:", why),
});
const evidence = resolve(import.meta.dir, "../.overseer/phone-calendar-rehearsal", `${Date.now()}`);
const lab = await openLab({
  root: await mkdtemp(join(tmpdir(), "phone-calendar-rehearsal-")),
  evidence,
  personaId: isSpanish ? "marta" : "sky",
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
});

try {
  await phone.share(lab.phone);
  const only = values.only?.split(",");
  const chat = await lab.chat();
  for (const { id, asks, truth, isOff } of scenes) {
    if (only && !only.includes(id)) continue;
    phone.turn(!isOff);
    days.length = 0;
    const { outcome, askedAt } = await chat.send({ text: asks });
    const seconds = ((Date.now() - askedAt) / 1000).toFixed(1);
    console.log(`\n## ${id} (${outcome}, ${seconds} s)\nAsked:  ${asks}\nTruth:  ${truth}`);
    for (const { at, text } of lab.forTheOwner().messages)
      if (at >= askedAt) console.log(`Answer: ${text}`);
    for (const { name, input } of lab.callsSince(askedAt)) console.log(`  · ${name} ${input}`);
    if (days.length) console.log(`  · the phone was asked for ${days.join(", ")}`);
    for (const { title, start, end, location } of phone.saved.values())
      console.log(
        `  · saved on the phone: ${title}, ${start} to ${end}, ${location ?? "no place"}`,
      );
  }
  await chat.close();
} finally {
  console.log(`Spent $${spent().toFixed(3)}. Evidence: ${evidence}`);
  await lab.close();
  desk.close();
  await phone.close();
}
