import {
  defineLocaleCatalog,
  forLocale,
  type PhoneErrandState,
  type VoiceLocale,
} from "@overseer/protocol";
import { errandTexts } from "./errand-texts.ts";

/** What a goal's stopped call leaves in its errand, for the model that reads the goal. */
export const CALLS_STOPPED = "Further calls stopped. Check anything already agreed.";

/** What Overseer itself tells the owner of a goal's calls and payments when nobody writes it. */
const EN = {
  call: {
    state: (state: PhoneErrandState) => state.replaceAll("_", " "),
    booked: "A booking was agreed on the call. Check the confirmation for details.",
    mayExist: "A reservation may exist. Check with the venue before booking again.",
    answerSaved: "The answer is saved in the goal.",
    declined: "The venue declined the request.",
    noBooking: "The call ended without a confirmed booking.",
    stopped: CALLS_STOPPED,
    notHungUp: "Could not confirm the phone hung up. Check what was agreed.",
    retry: (at: string) => `Retry at ${at}`,
    callback: (at: string) => `Checking on the callback at ${at}`,
    paymentAsked:
      "A payment or guarantee was requested. The call alone does not establish its outcome.",
    notPlaced: "The queued call was not placed.",
    interrupted: "The call was interrupted before its outcome was recorded.",
  },
  /** Of a conversation that was deleted, so none of these names anybody. */
  deleted: {
    booked: "A booking was agreed. Check the confirmation before making other plans.",
    cancelled: "A reservation was cancelled. Check the confirmation for details.",
    mayExist:
      "A reservation may have gone through before the conversation was deleted. Check for confirmation before trying again.",
  },
  payment: {
    bankPrompt: (amount: string) =>
      `Check for a bank prompt now. I haven't verified the ${amount} payment or guarantee yet.`,
    withBooking: (amount: string) => `Your booking and the ${amount} payment are confirmed.`,
    bookedUncharged: (amount: string) =>
      `No ${amount} charge was made. The reservation was confirmed, but it may depend on the deposit.`,
    checking: (amount: string, { isBooked = false, isAlerted = false }) =>
      `${isBooked ? "The reservation was confirmed. " : ""}The ${amount} payment or guarantee may have gone through. ${isAlerted ? "" : "Check for a bank prompt now. "}Payment verification continues.`,
    unverifiedBooking: "The reservation is still unverified.",
    confirmed: (amount: string) => `The ${amount} payment is confirmed.`,
    uncharged: (amount: string) => `No ${amount} charge was made.`,
  },
  order: {
    named: (title: string, quantity: number, amount: string) =>
      `${title} (${quantity} items, ${amount} total)`,
    unnamed: (amount: string, at: string) => `The ${amount} payment at ${at}`,
    unchecked: (order: string) =>
      `${order} may have gone through. Checks have stopped because the original conversation was removed. Please check the shop or bank, or tell me in chat or on a call to resume checking this order.`,
    checking: (order: string) =>
      `${order} may have gone through. Check for a bank prompt now. Order verification is still in progress.`,
    confirmed: (order: string) => `Purchase confirmed: ${order}.`,
    notMade: (order: string) => `No order or charge was made for ${order}.`,
  },
};

export type GoalTexts = typeof EN;

const ES_STATES: Record<PhoneErrandState, string> = {
  ...errandTexts("es-ES").title.outcome,
  pending_dial: "llamada pendiente",
  dialing: "llamando",
  active: "en llamada",
  awaiting_venue_callback: "a la espera de que llamen",
  awaiting_owner_input: "necesita tu decisión",
  scheduled_retry: "llamada programada",
  cancelled: "cancelado",
};

const ES: GoalTexts = {
  call: {
    state: (state) => ES_STATES[state],
    booked: "En la llamada se acordó una reserva. Mira los detalles en la confirmación.",
    mayExist: "Puede que haya una reserva. Pregunta al local antes de volver a reservar.",
    answerSaved: "La respuesta está guardada en el objetivo.",
    declined: "El local dijo que no.",
    noBooking: "La llamada terminó sin una reserva confirmada.",
    stopped: "No se harán más llamadas. Comprueba lo que ya estuviera acordado.",
    notHungUp: "No se pudo confirmar que el teléfono colgara. Comprueba qué se acordó.",
    retry: (at) => `Próximo intento: ${at}`,
    callback: (at) => `Si no llaman, lo compruebo: ${at}`,
    paymentAsked:
      "Pidieron un pago o una garantía. Con la llamada sola no se sabe si llegó a hacerse.",
    notPlaced: "La llamada pendiente no llegó a hacerse.",
    interrupted: "La llamada se interrumpió antes de que quedara guardado el resultado.",
  },
  deleted: {
    booked: "Se acordó una reserva. Mira la confirmación antes de hacer otros planes.",
    cancelled: "Se canceló una reserva. Mira los detalles en la confirmación.",
    mayExist:
      "Puede que una reserva saliera adelante antes de que se borrara la conversación. Busca la confirmación antes de volver a intentarlo.",
  },
  payment: {
    bankPrompt: (amount) =>
      `Mira ahora si tu banco te pide confirmación. Aún no he podido comprobar el pago o la garantía de ${amount}.`,
    withBooking: (amount) => `Tu reserva y el pago de ${amount} están confirmados.`,
    bookedUncharged: (amount) =>
      `No se hizo ningún cargo de ${amount}. La reserva se confirmó, pero puede que dependa de la señal.`,
    checking: (amount, { isBooked, isAlerted }) =>
      `${isBooked ? "La reserva se confirmó. " : ""}Puede que el pago o la garantía de ${amount} saliera adelante. ${isAlerted ? "" : "Mira ahora si tu banco te pide confirmación. "}Sigo comprobando el pago.`,
    unverifiedBooking: "La reserva sigue sin comprobar.",
    confirmed: (amount) => `El pago de ${amount} está confirmado.`,
    uncharged: (amount) => `No se hizo ningún cargo de ${amount}.`,
  },
  order: {
    named: (title, quantity, amount) => `${title} (cantidad: ${quantity}, total: ${amount})`,
    unnamed: (amount, at) => `pago de ${amount} (${at})`,
    unchecked: (order) =>
      `Puede que esto saliera adelante: ${order}. He dejado de comprobarlo porque se borró la conversación original. Compruébalo con la tienda o el banco, o dime en el chat o en una llamada que siga comprobando este pedido.`,
    checking: (order) =>
      `Puede que esto saliera adelante: ${order}. Mira ahora si tu banco te pide confirmación. Sigo comprobando el pedido.`,
    confirmed: (order) => `Compra confirmada: ${order}.`,
    notMade: (order) => `No se hizo ningún pedido ni cargo: ${order}.`,
  },
};

const GOAL_TEXTS = defineLocaleCatalog<GoalTexts>({ en: EN, "es-ES": ES });

/** By the owner's language. Whatever a model reads of a goal stays in English. */
export const goalTexts = (locale?: VoiceLocale | null): GoalTexts => forLocale(GOAL_TEXTS, locale);
