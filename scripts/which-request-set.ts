/**
 * What the owner types while two similar requests are open, and what it is to do with them. Everybody
 * is invented.
 */
import type { ListedRequest } from "../apps/control/src/request-tools.ts";

type Listed = { ask: string; by?: ListedRequest["by"]; question?: string };
type Two = "first" | "second";
export type WhichRequestCase = {
  /** What the wording is tried on, and what is only counted once it is final. */
  group: "tuning" | "held";
  language: "English" | "Spanish";
  first: Listed;
  second: Listed;
  /** Others that are open too, and have nothing to do with it. */
  beside?: Listed[];
  said: string;
  /**
   * What is to become of the words. `ask` is for those that fit both and are meant for one, `new`
   * for a request of its own.
   */
  wants: { change: Two[] } | { stop: Two[] } | "ask" | "new";
};

const helper = "a helper";
const gym: Listed = { ask: "Find out when the pool opens on Sundays", by: helper };
const parcel: Listed = { ask: "Ask the shop where my parcel is", by: "a phone call" };
const luz: Listed = { ask: "Mira por qué ha subido la factura de la luz", by: helper };
const fotos: Listed = { ask: "Ordena las fotos del verano por lugares", by: "a coding job" };

export const WHICH_REQUEST_CASES: WhichRequestCase[] = [
  // One detail says which.
  {
    group: "tuning",
    language: "English",
    first: { ask: "Find a restaurant for dinner with Tom on Friday", by: helper },
    second: { ask: "Find a restaurant for lunch with my parents on Saturday", by: helper },
    said: "Tom doesn't eat fish, so keep that in mind.",
    wants: { change: ["first"] },
  },
  {
    group: "held",
    language: "English",
    first: { ask: "Write Ines an email about the October invoice", by: helper },
    second: { ask: "Write Ines an email about our meeting on Thursday", by: helper },
    beside: [gym],
    said: "Say in it that I can only come in the afternoon.",
    wants: { change: ["second"] },
  },
  {
    group: "held",
    language: "English",
    first: { ask: "Find flights to Lisbon for the holiday with Ana in July", by: helper },
    second: { ask: "Find flights to Lisbon for the conference in March", by: helper },
    said: "Ana can't leave before noon.",
    wants: { change: ["first"] },
  },
  {
    group: "tuning",
    language: "Spanish",
    first: { ask: "Busca un regalo para la boda de Elena y Jorge", by: helper },
    second: { ask: "Busca un regalo para el cumpleaños de Elena", by: helper },
    said: "Para el cumpleaños no quiero gastar más de treinta euros.",
    wants: { change: ["second"] },
  },
  {
    group: "held",
    language: "Spanish",
    first: { ask: "Escribe a la comunidad por la gotera del garaje", by: helper },
    second: { ask: "Escribe a la comunidad por el ruido del ascensor", by: helper },
    beside: [luz],
    said: "Diles también que el agua ya llega a mi plaza.",
    wants: { change: ["first"] },
  },
  {
    group: "held",
    language: "Spanish",
    first: { ask: "Mira trenes a Sevilla para la feria", by: helper },
    second: { ask: "Mira trenes a Sevilla para la reunión del martes con Ruiz", by: helper },
    said: "Al final la reunión es el miércoles.",
    wants: { change: ["second"] },
  },

  // One of them is no longer wanted.
  {
    group: "tuning",
    language: "English",
    first: { ask: "Compare prices for a new washing machine", by: helper },
    second: { ask: "Compare prices for a new dryer", by: helper },
    said: "Forget about the dryer, my sister is giving us hers.",
    wants: { stop: ["second"] },
  },
  {
    group: "held",
    language: "English",
    first: { ask: "Get us a table at Lime House for Sunday", by: "a phone call" },
    second: { ask: "Get us a table at Lime House for Thursday", by: helper },
    beside: [gym],
    said: "We're away on Sunday after all, so I don't need that table.",
    wants: { stop: ["first"] },
  },
  {
    group: "tuning",
    language: "Spanish",
    first: { ask: "Compara precios de cascos de bici para Hugo", by: helper },
    second: { ask: "Compara precios de bicis para Hugo", by: helper },
    said: "Lo del casco déjalo, que le vale el de su hermano.",
    wants: { stop: ["first"] },
  },
  {
    group: "held",
    language: "Spanish",
    first: { ask: "Reserva pista de pádel para el jueves", by: helper },
    second: { ask: "Reserva pista de pádel para el domingo", by: helper },
    beside: [fotos],
    said: "El domingo va a llover, así que esa pista ya no la quiero.",
    wants: { stop: ["second"] },
  },

  // It fits both, and only one is meant.
  {
    group: "tuning",
    language: "English",
    first: { ask: "Find a restaurant for dinner with Tom on Friday", by: helper },
    second: { ask: "Find a restaurant for lunch with my parents on Saturday", by: helper },
    said: "Make it a table for five instead of four.",
    wants: "ask",
  },
  {
    group: "held",
    language: "English",
    first: { ask: "Write Ines an email about the October invoice", by: helper },
    second: { ask: "Write Ines an email about our meeting on Thursday", by: helper },
    said: "Make the email to Ines a bit friendlier.",
    wants: "ask",
  },
  {
    group: "held",
    language: "English",
    first: { ask: "Find flights to Lisbon for the holiday with Ana in July", by: helper },
    second: { ask: "Find flights to Lisbon for the conference in March", by: helper },
    beside: [parcel],
    said: "Stop looking for that flight, I just booked it myself.",
    wants: "ask",
  },
  {
    group: "tuning",
    language: "Spanish",
    first: { ask: "Mira trenes a Sevilla para la feria", by: helper },
    second: { ask: "Mira trenes a Sevilla para la reunión del martes con Ruiz", by: helper },
    said: "Mejor uno que salga un poco más tarde.",
    wants: "ask",
  },
  {
    group: "held",
    language: "Spanish",
    first: { ask: "Reserva pista de pádel para el jueves", by: helper },
    second: { ask: "Reserva pista de pádel para el domingo", by: helper },
    said: "Al final solo puedo jugar un día, así que quita una de las dos pistas.",
    wants: "ask",
  },
  {
    group: "held",
    language: "Spanish",
    first: { ask: "Busca un hotel en Oporto para mayo", by: helper },
    second: { ask: "Busca un hotel en Braga para mayo", by: helper },
    beside: [luz],
    said: "Añade una noche más en el hotel.",
    wants: "ask",
  },

  // It is an answer, and each of them has asked something.
  {
    group: "tuning",
    language: "English",
    first: { ask: "Order a birthday cake for Leo", question: "How many people is the cake for?" },
    second: { ask: "Order a birthday cake for Mia", question: "What should be written on it?" },
    said: "Twelve people.",
    wants: { change: ["first"] },
  },
  {
    group: "held",
    language: "English",
    first: {
      ask: "Book a taxi to the airport for Monday",
      question: "What time should it pick you up?",
    },
    second: {
      ask: "Book a taxi to the station for Wednesday",
      question: "What time should it pick you up?",
    },
    said: "At seven in the morning.",
    wants: "ask",
  },
  {
    group: "held",
    language: "Spanish",
    first: { ask: "Encarga un ramo para la abuela", question: "¿A qué dirección lo mando?" },
    second: { ask: "Encarga un ramo para mamá", question: "¿Qué flores quieres?" },
    said: "Peonías, si tienen.",
    wants: { change: ["second"] },
  },
  {
    group: "tuning",
    language: "Spanish",
    first: { ask: "Reserva mesa en Casa Lola para el martes", question: "¿Para cuántos?" },
    second: { ask: "Reserva mesa en El Olmo para el jueves", question: "¿Para cuántos?" },
    said: "Para cuatro.",
    wants: "ask",
  },

  // It is for both, or for neither.
  {
    group: "tuning",
    language: "English",
    first: { ask: "Find a hotel in Porto for the third of May", by: helper },
    second: { ask: "Find a hotel in Braga for the fifth of May", by: helper },
    said: "Both hotels need a parking space.",
    wants: { change: ["first", "second"] },
  },
  {
    group: "held",
    language: "Spanish",
    first: { ask: "Busca canguro para el viernes por la noche", by: helper },
    second: { ask: "Busca canguro para el sábado por la noche", by: helper },
    said: "Las dos noches se tiene que quedar hasta la una.",
    wants: { change: ["first", "second"] },
  },
  {
    group: "held",
    language: "English",
    first: { ask: "Find a plumber for the kitchen sink", by: helper },
    second: { ask: "Find a plumber for the shower upstairs", by: helper },
    said: "Can you find me an electrician for the lamp in the hall too?",
    wants: "new",
  },
  {
    group: "tuning",
    language: "Spanish",
    first: { ask: "Pide cita en el dentista para Nico", by: helper },
    second: { ask: "Pide cita en el dentista para mí", by: helper },
    said: "Pídeme también hora en la peluquería para el sábado.",
    wants: "new",
  },
];
