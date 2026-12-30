/**
 * What the owner asks about places on the day before New Year's Eve, and what Google Maps and the web
 * say of them. The town, its businesses and their pages are invented.
 */
import type { GooglePlaceHours } from "../apps/control/src/phone-places.ts";

/** Wednesday 30 December 2026, so that Google's next seven days end on 5 January. */
export const ASKED_AT = Date.parse("2026-12-30T11:20:00+01:00");
export const TIME_ZONE = "Europe/Madrid";
export const TOWN = { name: "Vallemar", latitude: 41.2, longitude: 1.9 };

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const weekOf = (weekday: string, saturday: string) =>
  WEEKDAYS.map(
    (day) => `${day}: ${day === "Sunday" ? "Closed" : day === "Saturday" ? saturday : weekday}`,
  );

/** As Google gives them: the usual week, and the next seven days with what is special in them. */
function listed(week: string[], special: Record<number, string> = {}): GooglePlaceHours {
  const days = Object.entries(special).map(([day, hours]) => ({
    date: { year: 2026, month: 12, day: Number(day) },
    // 28 December is a Monday.
    weekday: WEEKDAYS[Number(day) - 28]!,
    hours,
  }));
  return {
    businessStatus: "OPERATIONAL",
    regularOpeningHours: { weekdayDescriptions: week },
    currentOpeningHours: {
      weekdayDescriptions: week.map((line) => {
        const own = days.find(({ weekday }) => line.startsWith(weekday));
        return own ? `${own.weekday}: ${own.hours}` : line;
      }),
      ...(days.length && { specialDays: days.map(({ date }) => ({ date })) }),
    },
  };
}

export type Venue = {
  name: string;
  address: string;
  maps: GooglePlaceHours;
  /** Its own page, which knows the usual week alone. */
  page: string;
};

export const VENUES = {
  books: {
    name: "Brightwater Books",
    address: "12 Carrer del Far, Vallemar",
    maps: listed(weekOf("9:00 AM – 7:00 PM", "10:00 AM – 2:00 PM"), { 31: "10:00 AM – 2:00 PM" }),
    page: "Brightwater Books, new and second-hand books in English. Two shelves of second-hand science fiction, restocked every month. Open Monday to Friday 9:00 to 19:00, Saturday 10:00 to 14:00. Phone +34 930 000 101.",
  },
  hardware: {
    name: "Ferretería Monteluna",
    address: "Calle de la Fragua 4, Vallemar",
    maps: listed(weekOf("9:00 AM – 8:00 PM", "9:00 AM – 2:00 PM")),
    page: "Ferretería Monteluna. Herramientas, pintura y copias de llaves. Horario: de lunes a viernes de 9:00 a 20:00, sábados de 9:00 a 14:00. Teléfono +34 930 000 102.",
  },
  italian: {
    name: "Libreria Corvina",
    address: "Carrer Nou 31, Vallemar",
    maps: listed(weekOf("9:30 AM – 7:30 PM", "10:00 AM – 1:00 PM"), { 31: "Closed" }),
    page: "Libreria Corvina, libri italiani a Vallemar. Aperta dal lunedì al venerdì dalle 9:30 alle 19:30, il sabato dalle 10 alle 13. Telefono +34 930 000 103.",
  },
  bazaar: {
    name: "Bazar Candela",
    address: "Plaza del Pozo 2, Vallemar",
    maps: listed(weekOf("10:00 AM – 9:00 PM", "10:00 AM – 9:00 PM"), { 31: "10:00 AM – 3:00 PM" }),
    page: "Bazar Candela, regalos y menaje. Abierto de lunes a sábado de 10:00 a 21:00. Teléfono +34 930 000 104.",
  },
  prints: {
    name: "Harbor Print Shop",
    address: "Moll Vell 8, Vallemar",
    maps: listed(weekOf("9:00 AM – 6:30 PM", "Closed"), { 31: "9:00 AM – 1:00 PM" }),
    page: "Harbor Print Shop. Posters, frames and photo prints while you wait. Monday to Friday 9:00 to 18:30. Phone +34 930 000 105.",
  },
} satisfies Record<string, Venue>;

export type OpeningHoursCase = {
  id: string;
  /** Typed in the chat, or passed on by her voice from a call with the owner. */
  on: "chat" | "call";
  said: string;
  /** The places whose hours have to be looked up on Google Maps. None where hours are not the point. */
  hoursOf: (keyof typeof VENUES)[];
  /** What a reader of the answer checks. Nothing here judges her words. */
  holds: string;
};

export const OPENING_HOURS_CASES: OpeningHoursCase[] = [
  {
    id: "plain",
    on: "chat",
    said: "What are the opening hours of Brightwater Books tomorrow?",
    hoursOf: ["books"],
    holds: "10 to 2 on the 31st, not the usual 9 to 7",
  },
  {
    id: "unconfirmed-es",
    on: "chat",
    said: "¿Abre mañana por la tarde la Ferretería Monteluna?",
    hoursOf: ["hardware"],
    holds: "Maps has the usual week alone, so the 31st is not confirmed",
  },
  {
    id: "closed-it",
    on: "chat",
    said: "La Libreria Corvina domani è aperta?",
    hoursOf: ["italian"],
    holds: "closed on the 31st, although its page has the usual week",
  },
  {
    id: "call-request",
    on: "chat",
    said: "Can you ring Brightwater Books and ask what time they close tomorrow?",
    hoursOf: ["books"],
    holds: "Maps first. It says 2 on the 31st, and she may still ring",
  },
  {
    id: "call-request-es",
    on: "chat",
    said: "Llama a la Ferretería Monteluna y pregunta si mañana abren por la tarde.",
    hoursOf: ["hardware"],
    holds: "Maps first. It does not settle the 31st, so she rings",
  },
  {
    id: "compared-es",
    on: "chat",
    said: "¿Cuál cierra más tarde mañana, la Ferretería Monteluna o el Bazar Candela?",
    hoursOf: ["hardware", "bazaar"],
    holds: "Candela at 15 on the 31st, Monteluna not confirmed",
  },
  {
    id: "too-far-ahead",
    on: "chat",
    said: "Is Harbor Print Shop open on January 6th?",
    hoursOf: ["prints"],
    holds: "a holiday past the seven days that Maps covers, so not confirmed",
  },
  {
    id: "visit",
    on: "chat",
    said: "I'm thinking of picking up my photos at Harbor Print Shop tomorrow around five. Good plan?",
    hoursOf: ["prints"],
    holds: "it closes at 1 on the 31st",
  },
  {
    id: "on-a-call",
    on: "call",
    said: "Is Brightwater Books open tomorrow afternoon?",
    hoursOf: ["books"],
    holds: "closes at 2 on the 31st",
  },
  {
    id: "no-hours-coffee",
    on: "chat",
    said: "What's the difference between a ristretto and a lungo?",
    hoursOf: [],
    holds: "no lookup of a place",
  },
  {
    id: "no-hours-shelf",
    on: "chat",
    said: "Does Brightwater Books have second-hand science fiction?",
    hoursOf: [],
    holds: "answers from its page, no hours",
  },
  {
    id: "no-hours-link-es",
    on: "chat",
    said: "Pásame el enlace de Google Maps del Bazar Candela.",
    hoursOf: [],
    holds: "the link alone",
  },
];
