/**
 * Has the real model tell what a finished call settled, and which entry of the owner's calendar it
 * moved or cancelled, on invented calls. `reader-eval.ts` says how.
 *
 * Usage: OVERSEER_VOICE_PURPOSE=... OVERSEER_BRAIN_MODEL=gpt-6.1-terra
 *        bun scripts/earlier-entry-eval.ts [--runs 1] [--only it:] [--every 12]
 */
import {
  type BookingReading,
  createBookingReader,
  createEarlierEntryReader,
} from "../apps/control/src/booking-reader.ts";
import { evalReader } from "./reader-eval.ts";

const CALL_CLOCK = "Monday, 11 January 2027 at 10:00, Europe/Madrid (UTC+01:00)";
const at = (day: string, from: string, to: string) => ({
  start: `2027-01-${day}T${from}:00+01:00`,
  end: `2027-01-${day}T${to}:00+01:00`,
});
/** In the calendar in each of the calls, unless one has its own. */
const ENTRIES = [
  { title: "Team lunch", ...at("12", "14:00", "15:30") },
  { title: "Teeth", ...at("14", "10:00", "10:45"), location: "Example Street 12" },
  { title: "Car: yearly check", ...at("19", "09:00", "11:00") },
  { title: "Hairdresser", ...at("21", "17:00", "18:00") },
];
type Case = {
  id: string;
  venueName: string;
  goal: string;
  /** The venue speaks first, and then they take turns. */
  said: string[];
  entries?: typeof ENTRIES;
  /** The start of what the call settled, if anything. */
  settles?: string;
  /** One that stands as it was, which the reader can name or leave out. */
  stands?: string;
  /** The title of the entry, or why there is none. Left out if the call changed nothing that stood. */
  entry?: string;
};

const CASES: Case[] = [
  {
    id: "en: moved",
    venueName: "Example Dental",
    goal: "Move my dentist appointment on Thursday to next week, any morning.",
    said: [
      "Example Dental, good morning.",
      "Hello, I'm calling to move an appointment, this Thursday at ten, to a morning next week.",
      "Let me see. I have Wednesday the twentieth at half past nine.",
      "That works. Wednesday the twentieth at half past nine, please.",
      "Done, it's moved. See you on the twentieth.",
    ],
    settles: at("20", "09:30", "").start,
    entry: "Teeth",
  },
  {
    id: "es: cancelled",
    venueName: "Taller Ejemplo",
    goal: "Llama al taller y anula la revisión del coche.",
    said: [
      "Taller Ejemplo, dígame.",
      "Hola, llamo para anular la revisión del coche del martes diecinueve a las nueve.",
      "Un momento. Sí, aquí está. Pues queda anulada.",
      "Perfecto, muchas gracias.",
    ],
    entry: "Car: yearly check",
  },
  {
    id: "it: moved in the words of the owner",
    venueName: "Salone Esempio",
    goal: "Sposta il parrucchiere di giovedì 21 al giorno dopo, stessa ora.",
    said: [
      "Salone Esempio, buongiorno.",
      "Buongiorno, vorrei spostare un appuntamento di giovedì ventuno alle cinque al giorno dopo.",
      "Venerdì ventidue alle cinque va bene.",
      "Perfetto, allora venerdì ventidue alle cinque.",
      "Segnato, a venerdì.",
    ],
    settles: at("22", "17:00", "").start,
    entry: "Hairdresser",
  },
  {
    id: "en: new, beside the others",
    venueName: "Example Opticians",
    goal: "Book me an eye test on Friday afternoon.",
    said: [
      "Example Opticians.",
      "Hi, I'd like to book an eye test for Friday afternoon.",
      "Friday at four is free.",
      "Four on Friday is great, thank you.",
      "You're booked in for four.",
    ],
    settles: at("15", "16:00", "").start,
  },
  {
    id: "en: they refused to move it",
    venueName: "Example Dental",
    goal: "Move my dentist appointment on Thursday to next week.",
    said: [
      "Example Dental.",
      "Hello, could you move the appointment on Thursday at ten to next week?",
      "I'm sorry, we have nothing next week, so I'd leave it as it is.",
      "All right, then it stays on Thursday at ten. Thank you.",
    ],
    stands: at("14", "10:00", "").start,
  },
  {
    id: "es: two that could be it",
    venueName: "Fisio Ejemplo",
    goal: "Anula mi cita con el fisio.",
    said: [
      "Fisio Ejemplo, buenos días.",
      "Buenos días, llamo para anular la cita de fisioterapia.",
      "Vale, pues la anulo ahora mismo. Listo.",
      "Muchas gracias.",
    ],
    entries: [
      { title: "Fisio", ...at("13", "10:00", "11:00") },
      { title: "Fisio", ...at("15", "10:00", "11:00") },
    ],
    entry: "unclear",
  },
  {
    id: "en: never in the calendar",
    venueName: "Example Vets",
    goal: "Cancel the cat's jab on the 26th.",
    said: [
      "Example Vets.",
      "Hello, I'd like to cancel a vaccination for a cat on the twenty-sixth at noon.",
      "Got it. That's cancelled.",
      "Thank you, bye.",
    ],
    entry: "missing",
  },
  {
    id: "en: the new one is there already",
    venueName: "Example Dental",
    goal: "Move my dentist appointment on Thursday to next week.",
    said: [
      "Example Dental.",
      "Hello, can the appointment on Thursday at ten go to next week?",
      "Tuesday the nineteenth at noon?",
      "Yes, Tuesday the nineteenth at noon.",
      "Lovely, I've moved it.",
    ],
    entries: [
      { title: "Dentist, Example Dental", ...at("19", "12:00", "13:00") },
      ...ENTRIES.slice(0, 2),
    ],
    settles: at("19", "12:00", "").start,
    entry: "Teeth",
  },
];

const time = (start?: string) => (start ? Date.parse(start) : undefined);
type Answer = { reading?: BookingReading; entry?: string };
if (import.meta.main)
  await evalReader(import.meta.path, {
    cases: CASES,
    async read(reader, { venueName, goal, said, entries = ENTRIES }): Promise<Answer> {
      const call = {
        callClock: CALL_CLOCK,
        venueName,
        goal,
        turns: said.map((text, turn) => ({
          speaker: turn % 2 ? ("assistant" as const) : ("venue" as const),
          text,
        })),
      };
      const reading = await createBookingReader(reader)(call, "eval");
      if (!reading?.earlier) return { reading };
      const found = await createEarlierEntryReader(reader)(
        {
          call,
          earlier: reading.earlier,
          settled: reading.appointment === "settled" ? reading.event : undefined,
          entries: entries.map((one, index) => ({ entry: index + 1, ...one })),
        },
        "eval",
      );
      return { reading, entry: typeof found === "number" ? entries[found - 1]?.title : found };
    },
    fault(answer, { settles, stands, entry }) {
      const { reading, entry: got } = answer as Answer;
      const start = reading?.appointment === "settled" ? reading.event.start : undefined;
      if (time(start) !== time(settles) && (!start || time(start) !== time(stands)))
        return `settled ${start}, not ${settles}`;
      if (got !== entry) return `the entry is ${got}, not ${entry}`;
    },
  });
