/**
 * Has the real model tell what a finished call settled, and which entry of the owner's calendar it
 * moved or cancelled, on invented calls that were placed for the owner or came in. `reader-eval.ts`
 * says how.
 *
 * Usage: OVERSEER_VOICE_PURPOSE=... OVERSEER_BRAIN_MODEL=gpt-6.1-terra
 *        bun scripts/earlier-entry-eval.ts [--runs 1] [--only it:] [--every 12]
 */
import {
  type BookingCall,
  createAppointmentChangeReader,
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
  entries?: ((typeof ENTRIES)[number] & { isFromCall?: boolean })[];
  /** The start of what the call settled, if anything. */
  settles?: string;
  /** One that stands as it was, which the reader can name or leave out. */
  stands?: string;
  /** The title of the entry, or why there is none. Left out if the call changed nothing that stood. */
  entry?: string;
  /** The titles of those that are the same appointment again, at its new time or a corrected one. */
  again?: string[];
};

const PLACED: Case[] = [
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
    again: ["Dentist, Example Dental"],
  },
];

/** Calls that came in. The assistant speaks first. The second has a goal, as they ring back about it. */
const CAME_IN: (Omit<Case, "venueName" | "goal"> & Partial<Pick<Case, "venueName" | "goal">>)[] = [
  {
    id: "es: the dentist rings and moves it",
    said: [
      "Hola, soy la asistente de Dana. ¿Quién es?",
      "Hola, llamo de la Clínica Dental Ejemplo. Dana tiene cita el jueves catorce a las diez, pero la doctora no está ese día. ¿Le vendría bien el miércoles veinte a las nueve y media?",
      "Sí, el miércoles veinte a las nueve y media le va bien.",
      "Perfecto, pues queda cambiada. Gracias.",
      "Gracias a usted, hasta luego.",
    ],
    settles: at("20", "09:30", "").start,
    entry: "Teeth",
  },
  {
    id: "it: a repair service moves its visit on a call back",
    venueName: "Riparazioni Esempio",
    goal: "Chiedi a Riparazioni Esempio se il tecnico della lavatrice può venire prima.",
    said: [
      "Buongiorno, sono l'assistente di Dana.",
      "Buongiorno, Riparazioni Esempio, la richiamo per la lavatrice. Il tecnico doveva venire mercoledì tredici alle quindici, giusto?",
      "Giusto, mercoledì alle quindici.",
      "Possiamo venire già domani, martedì dodici, alle nove.",
      "Domani alle nove va benissimo.",
      "Allora sposto la visita a domani alle nove. Arrivederci.",
    ],
    entries: [...ENTRIES, { title: "Lavatrice, tecnico", ...at("13", "15:00", "16:00") }],
    settles: at("12", "09:00", "").start,
    entry: "Lavatrice, tecnico",
  },
  {
    id: "en: the dentist rings and cancels",
    said: [
      "Hello, this is Dana's assistant.",
      "Hi, it's Example Dental. I'm afraid we have to cancel the check-up this Thursday at ten, the dentist is ill. Could Dana ring us next week for a new one?",
      "Thanks for telling us. I'll let Dana know.",
      "Thank you, bye.",
    ],
    entry: "Teeth",
  },
  {
    id: "en: a caller whose details fit nothing",
    said: [
      "Hello, this is Dana's assistant.",
      "Hello, Example Physio here. We have to cancel the massage on Friday the fifteenth at six.",
      "All right, I'll pass that on.",
      "Thanks, goodbye.",
    ],
    entry: "missing",
  },
  {
    id: "en: a caller who names another day than the entry has",
    said: [
      "Hello, this is Dana's assistant.",
      "Hi, Example Hair. We need to cancel the haircut on Wednesday the thirteenth at five.",
      "I see. I'll tell Dana.",
      "Thanks, bye.",
    ],
    entry: "missing",
  },
  {
    id: "en: the time was corrected after it was saved",
    said: [
      "Hello, this is Dana's assistant.",
      "Hi, Example Dental. The check-up on Thursday at ten has to move. Wednesday the twentieth at nine?",
      "Wednesday the twentieth at nine is fine. I've put it in the calendar.",
      "Oh, sorry, nine is gone. Half past eleven the same day?",
      "Half past eleven then, that's fine.",
      "Great, half past eleven on the twentieth. Bye.",
    ],
    entries: [
      ...ENTRIES,
      { title: "Example Dental: check-up", ...at("20", "09:00", "09:30"), isFromCall: true },
    ],
    settles: at("20", "11:30", "").start,
    entry: "Teeth",
    again: ["Example Dental: check-up"],
  },
  {
    id: "it: saved on the call, and something else is at that time",
    said: [
      "Buongiorno, sono l'assistente di Dana.",
      "Buongiorno, Studio Dentistico Esempio. Dobbiamo spostare il controllo di giovedì alle dieci. Va bene mercoledì venti alle nove e mezza?",
      "Sì, mercoledì venti alle nove e mezza va bene.",
      "Perfetto, a mercoledì venti. Arrivederci.",
    ],
    entries: [
      ...ENTRIES,
      { title: "Call the bank", ...at("20", "09:30", "09:45") },
      { title: "Controllo dal dentista", ...at("20", "09:30", "10:15"), isFromCall: true },
    ],
    settles: at("20", "09:30", "").start,
    entry: "Teeth",
    again: ["Controllo dal dentista"],
  },
  {
    id: "en: moved, and something else is at that time",
    said: [
      "Hello, this is Dana's assistant.",
      "Example Dental here. Could the check-up on Thursday at ten be on Wednesday the twentieth at half past nine instead?",
      "Wednesday the twentieth at half past nine works.",
      "Lovely, changed. Goodbye.",
    ],
    entries: [...ENTRIES, { title: "Call the bank", ...at("20", "09:30", "09:45") }],
    settles: at("20", "09:30", "").start,
    entry: "Teeth",
  },
  {
    id: "es: the owner still has to decide",
    said: [
      "Hola, soy la asistente de Dana.",
      "Hola, Taller Ejemplo. Lo del coche el martes diecinueve a las nueve, ¿podría ser el miércoles? Si no, se queda como está.",
      "Se lo pregunto a Dana y le decimos algo.",
      "Vale, mientras tanto lo dejo el martes. Adiós.",
    ],
  },
  {
    id: "en: a new one, and the old one confirmed",
    said: [
      "Hello, this is Dana's assistant.",
      "Example Dental, just confirming Thursday at ten. And Dana wanted a cleaning as well. Friday at noon?",
      "Friday at noon is fine, thank you.",
      "Great, so both are in the book.",
    ],
  },
];

const time = (start?: string) => (start ? Date.parse(start) : undefined);
type Answer = { start?: string | undefined; entry?: string | undefined; again?: string[] };
if (import.meta.main)
  await evalReader(import.meta.path, {
    cases: [...PLACED, ...CAME_IN],
    async read(reader, one): Promise<Answer> {
      const { venueName, goal, said, entries = ENTRIES } = one;
      const isPlaced = PLACED.some(({ id }) => id === one.id);
      const speakers = isPlaced
        ? (["venue", "assistant"] as const)
        : (["assistant", "caller"] as const);
      const call = {
        callClock: CALL_CLOCK,
        turns: said.map((text, turn) => ({ speaker: speakers[turn % 2]!, text })),
        ...(venueName && { venueName }),
        ...(goal && { goal }),
      };
      let earlier: string | null | undefined;
      let settled: { title: string; start: string; end: string } | undefined;
      if (isPlaced) {
        const reading = await createBookingReader(reader)(call as BookingCall, "eval");
        earlier = reading?.earlier;
        settled = reading?.appointment === "settled" ? reading.event : undefined;
      } else {
        const change = await createAppointmentChangeReader(reader)(call, "eval");
        if (!change) throw new Error("No answer");
        if (change.change !== "none") earlier = change.earlier;
        if (change.change === "moved") settled = change;
      }
      if (!earlier) return { start: settled?.start };
      const found = await createEarlierEntryReader(reader)(
        {
          call,
          earlier,
          settled,
          entries: entries.map((known, index) => ({ entry: index + 1, ...known })),
        },
        "eval",
      );
      if (!found) throw new Error("No answer");
      const titles = (numbers: number[]) => numbers.map((entry) => entries[entry - 1]!.title);
      const { old, isClear, new: again } = found;
      return {
        start: settled?.start,
        entry: isClear ? titles(old).join() : old.length ? "unclear" : "missing",
        again: titles(again),
      };
    },
    fault(answer, { settles, stands, entry, again = [] }) {
      const { start, entry: got, again: also = [] } = answer as Answer;
      if (time(start) !== time(settles) && (!start || time(start) !== time(stands)))
        return `settled ${start}, not ${settles}`;
      if (got !== entry) return `the entry is ${got}, not ${entry}`;
      if (also.join() !== again.join()) return `again is ${also.join()}, not ${again.join()}`;
    },
  });
