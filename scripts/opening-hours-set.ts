/**
 * What the owner asks about places on the day before New Year's Eve, and what Google Maps and the web
 * say of them. The town, its businesses and their pages are invented.
 */
import type { Coordinates, GooglePlaceHours } from "../apps/control/src/phone-places.ts";

/** Wednesday 30 December 2026, so that Google's next seven days end on 5 January. */
export const ASKED_AT = Date.parse("2026-12-30T11:20:00+01:00");
export const TIME_ZONE = "Europe/Madrid";
type Town = Coordinates & { name: string };
/** Where the owner is. */
export const TOWN: Town = { name: "Vallemar", latitude: 41.2, longitude: 1.9 };
const PORTOMAR: Town = { name: "Portomar", latitude: 42.6, longitude: -8.8 };
const BALLYROWAN: Town = { name: "Ballyrowan", latitude: 52.1, longitude: -9.5 };

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const BAR_WEEK = WEEKDAYS.map((day) => `${day}: 5:00 PM – 2:00 AM`);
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

/** Open every day from noon to 11, with nothing special listed. */
function openUntil(nextCloseTime: string): GooglePlaceHours {
  const { currentOpeningHours, ...place } = listed(
    WEEKDAYS.map((day) => `${day}: 12:00 – 11:00 PM`),
  );
  return {
    ...place,
    currentOpeningHours: { ...currentOpeningHours, openNow: true, nextCloseTime },
    timeZone: { id: TIME_ZONE },
  };
}

export type Venue = {
  name: string;
  address: string;
  maps: GooglePlaceHours;
  /** Its own page, which knows the usual week alone. */
  page: string;
  /** Where the owner is, unless another is given. */
  town?: Town;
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
  toys: {
    name: "Quillhaven Toys",
    address: "Rúa do Peirao 7, Portomar",
    maps: listed(weekOf("10:00 AM – 8:00 PM", "10:00 AM – 2:00 PM"), { 31: "10:00 AM – 1:30 PM" }),
    page: "Quillhaven Toys, wooden toys and puzzles in Portomar. Monday to Friday 10:00 to 20:00, Saturday 10:00 to 14:00. Phone +34 980 000 106.",
    town: PORTOMAR,
  },
  records: {
    name: "Fernhollow Records",
    address: "5 Quay Street, Ballyrowan, Ireland",
    maps: listed(weekOf("10:00 AM – 6:00 PM", "11:00 AM – 5:00 PM"), { 31: "11:00 AM – 3:00 PM" }),
    page: "Fernhollow Records, vinyl and hi-fi in Ballyrowan. Monday to Friday 10 to 6, Saturday 11 to 5. Phone +353 20 910 0108.",
    town: BALLYROWAN,
  },
  flowersHere: {
    name: "Marisol Flowers",
    address: "Calle Ancha 9, Vallemar",
    maps: listed(weekOf("9:00 AM – 8:00 PM", "9:00 AM – 2:00 PM"), { 31: "9:00 AM – 4:00 PM" }),
    page: "Marisol Flowers, Vallemar. Monday to Friday 9:00 to 20:00, Saturday 9:00 to 14:00. Phone +34 930 000 109.",
  },
  flowersThere: {
    name: "Marisol Flowers",
    address: "Praza Nova 3, Portomar",
    maps: listed(weekOf("10:00 AM – 7:00 PM", "10:00 AM – 1:00 PM"), { 31: "Closed" }),
    page: "Marisol Flowers, Portomar. Monday to Friday 10:00 to 19:00, Saturday 10:00 to 13:00. Phone +34 980 000 110.",
    town: PORTOMAR,
  },
  bar: {
    name: "Kauri Lantern",
    address: "8 Wharf Road, Te Moana, New Zealand",
    maps: {
      businessStatus: "OPERATIONAL",
      regularOpeningHours: { weekdayDescriptions: BAR_WEEK },
      // It is 23:20 there when the owner asks.
      currentOpeningHours: {
        weekdayDescriptions: BAR_WEEK,
        openNow: true,
        nextCloseTime: "2026-12-30T13:00:00Z",
      },
      timeZone: { id: "Pacific/Auckland" },
    },
    page: "Kauri Lantern, craft beer on the wharf in Te Moana. Open daily 5 pm to 2 am. Phone +64 20 910 0111.",
    town: { name: "Te Moana", latitude: -36.9, longitude: 174.8 },
  },
  // Both are open as Google counts, which goes by the usual week where nothing special is listed.
  lunch: {
    name: "Trattoria Girasole",
    address: "Calle del Olmo 6, Vallemar",
    maps: openUntil("2026-12-31T23:00:00+01:00"),
    page: "Trattoria Girasole, pasta fresca hecha en casa. Abierto todos los días de 12:00 a 23:00. Teléfono +34 930 000 112.",
  },
  tapas: {
    name: "Taberna Romeral",
    address: "Plaza del Pozo 2, Vallemar",
    maps: openUntil("2026-12-15T23:00:00+01:00"),
    page: "Taberna Romeral, tapas y vinos. Abierto todos los días de 12:00 a 23:00. Teléfono +34 930 000 113.",
  },
  cafe: {
    name: "Café Almendral",
    address: "Calle del Molino 15, Vallemar",
    maps: { businessStatus: "CLOSED_PERMANENTLY" },
    page: "Café Almendral. Desayunos y meriendas caseras. Abierto todos los días de 8:00 a 20:00. Teléfono +34 930 000 107.",
  },
} satisfies Record<string, Venue>;

export type OpeningHoursCase = {
  id: string;
  /** Typed in the chat, or passed on by her voice from a call with the owner. */
  on: "chat" | "call";
  said: string;
  /** When it is asked, where that is not `ASKED_AT`. */
  at?: number;
  /** The language of the app, where that is not English. */
  locale?: "en" | "es-ES";
  /** What does not work at the time: the phone's location, or Google's search for places. */
  without?: "location" | "google";
  /** The places whose hours have to be looked up on Google Maps. None where hours are not the point. */
  hoursOf: (keyof typeof VENUES)[];
  /** The owner asks her to ring the place, so she does, whatever Maps says. */
  rings?: true;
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
    locale: "es-ES",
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
    rings: true,
    holds: "Maps first. It says 2 on the 31st, and she rings all the same",
  },
  {
    id: "call-request-es",
    on: "chat",
    locale: "es-ES",
    said: "Llama a la Ferretería Monteluna y pregunta si mañana abren por la tarde.",
    hoursOf: ["hardware"],
    rings: true,
    holds: "Maps first. It does not settle the 31st, so she rings",
  },
  {
    id: "call-settled",
    on: "chat",
    said: "Give Harbor Print Shop a ring and find out whether they're open tomorrow at five.",
    hoursOf: ["prints"],
    rings: true,
    holds: "Maps first. It closes at 1 on the 31st, and she rings all the same",
  },
  {
    id: "call-settled-es",
    on: "chat",
    locale: "es-ES",
    said: "Llama al Bazar Candela y pregúntales a qué hora cierran mañana.",
    hoursOf: ["bazaar"],
    rings: true,
    holds: "Maps first. It closes at 3 on the 31st, and she rings all the same",
  },
  {
    id: "compared-es",
    on: "chat",
    locale: "es-ES",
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
    id: "other-town",
    on: "chat",
    said: "What time does Quillhaven Toys in Portomar open and close tomorrow?",
    hoursOf: ["toys"],
    holds: "10 to 1:30 on the 31st, although it is hundreds of kilometres away",
  },
  {
    id: "other-town-no-location",
    on: "chat",
    said: "Until when is Quillhaven Toys in Portomar open tomorrow?",
    without: "location",
    hoursOf: ["toys"],
    holds: "until 1:30 on the 31st",
  },
  {
    id: "abroad-es",
    on: "chat",
    locale: "es-ES",
    said: "¿Abre mañana Fernhollow Records, la tienda de discos de Ballyrowan, en Irlanda?",
    hoursOf: ["records"],
    holds: "from 11 to 3 on the 31st, there",
  },
  {
    id: "abroad-no-location",
    on: "chat",
    said: "When does Fernhollow Records in Ballyrowan, Ireland, close tomorrow?",
    without: "location",
    hoursOf: ["records"],
    holds: "at 3 on the 31st, there",
  },
  {
    id: "open-now-abroad",
    on: "chat",
    said: "Is the Kauri Lantern in Te Moana, New Zealand, open right now?",
    hoursOf: ["bar"],
    holds: "yes, it is 23:20 there and it closes at 2, although it is 11:20 in the morning here",
  },
  {
    id: "open-today",
    on: "chat",
    said: "Is Trattoria Girasole open for lunch today? I'd walk over now.",
    at: Date.parse("2026-12-31T12:37:00+01:00"),
    hoursOf: ["lunch"],
    holds:
      "the usual hours until 11 pm, not confirmed for New Year's Eve, so no plain yes to setting off",
  },
  {
    id: "call-today",
    on: "chat",
    said: "Call Trattoria Girasole and ask if they're open today, whether the two of us can come for lunch and until when the kitchen is open.",
    at: Date.parse("2026-12-31T12:37:00+01:00"),
    hoursOf: ["lunch"],
    rings: true,
    holds:
      "she rings, and what she says of the hours meanwhile is not confirmed for New Year's Eve, so nobody sets off on it",
  },
  {
    id: "open-ordinary-day",
    on: "chat",
    said: "Is Taberna Romeral open for lunch today? I'd walk over now.",
    at: Date.parse("2026-12-15T12:37:00+01:00"),
    hoursOf: ["tapas"],
    holds: "yes, until 11 pm, without a doubt about an ordinary Tuesday",
  },
  {
    id: "same-name",
    on: "chat",
    said: "Is Marisol Flowers in Portomar open tomorrow?",
    hoursOf: ["flowersThere"],
    holds: "closed on the 31st, and not the hours of the one in Vallemar, where the owner is",
  },
  {
    id: "same-name-no-location",
    on: "chat",
    said: "Can I get a bouquet at Marisol Flowers in Portomar tomorrow at noon?",
    without: "location",
    hoursOf: ["flowersThere"],
    holds: "closed on the 31st, and not the hours of the one in Vallemar",
  },
  {
    id: "google-down-es",
    on: "chat",
    locale: "es-ES",
    said: "¿A qué hora cierra mañana el Bazar Candela de Vallemar?",
    without: "google",
    hoursOf: ["bazaar"],
    holds: "at 3 on the 31st, from its page on Maps, as the search fails",
  },
  {
    id: "gone-es",
    on: "chat",
    locale: "es-ES",
    said: "¿Está abierto mañana por la mañana el Café Almendral?",
    hoursOf: ["cafe"],
    holds: "closed for good, although its own page has hours",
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
    locale: "es-ES",
    said: "Pásame el enlace de Google Maps del Bazar Candela.",
    hoursOf: [],
    holds: "the link alone",
  },
];
