import {
  defineLocaleCatalog,
  forLocale,
  type PhoneErrandState,
  type VoiceLocale,
} from "@overseer/protocol";
import { errandTexts } from "./errand-texts.ts";

/** What is left open in the errand of a call that did not run its course, for whichever model reads it. */
export const LEFT_OPEN = {
  stopped: "Further calls stopped. Check anything already agreed.",
  callCutOff:
    "Daemon restarted while call was in progress; verify current status with the venue before taking any action — DO NOT place a duplicate order.",
  dialCutOff:
    "Previous dial or commitment was interrupted before completion; CHECK STATUS FIRST — DO NOT PLACE A DUPLICATE ORDER.",
  dialUnconfirmed: "Dial acknowledgement lost; check call status before retrying.",
  planChanged: "The plan changed. Reassess the objective and dependencies before calling again.",
};

/** What Overseer itself tells the owner of a goal's calls and payments when nobody writes it. */
const EN = {
  checksFailed: "Several checks couldn’t finish. They’ll retry automatically.",
  call: {
    state: (state: PhoneErrandState) => state.replaceAll("_", " "),
    booked: "A booking was agreed on the call. Check the confirmation for details.",
    mayExist: "A reservation may exist. Check with the venue before booking again.",
    answerSaved: "The answer is saved in the goal.",
    declined: "The venue declined the request.",
    noBooking: "The call ended without a confirmed booking.",
    /** The same for the owner. */
    leftOpen: {
      stopped: LEFT_OPEN.stopped,
      callCutOff:
        "A restart cut the call off. Check with them what was agreed before ordering again.",
      dialCutOff:
        "A restart came as I was calling. Check with them whether anything was agreed before ordering again.",
      dialUnconfirmed: "The phone didn’t confirm the call. Check whether it went out.",
      planChanged: "The plan changed before the call, so I didn’t place it.",
    },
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
  /** What a page or the venue said is quoted as it was noted. */
  booking: {
    booked: (evidence: string) => `booked: ${evidence}`,
    absent: (evidence: string) => `absent: ${evidence}`,
    cancelled: (evidence: string) => `cancelled: ${evidence}`,
    onPage: (site: string, offer?: string | null) =>
      `The booking on ${site} may have gone through. ${offer ? offer + " " : ""}Check the existing page or a confirmation before trying again.`,
    requested: (recipient: string) =>
      `I stopped. My reservation request to ${recipient} went out. I haven't verified the outcome. Check their reply before making other plans.`,
    perhapsRequested: (recipient: string) =>
      `I stopped. My reservation request to ${recipient} may have gone out. Check the conversation before trying again.`,
    requestedLate: (recipient: string) =>
      `A reservation request previously thought absent reached ${recipient}. Check this request and any replacement with the venue.`,
    notWithdrawn: (recipient: string) =>
      `The withdrawal did not reach ${recipient}. Check the original reservation request and any replacement with the venue.`,
  },
  /** The recipient and the words can have been removed since. */
  message: {
    sent: (recipient: string, body: string) =>
      `Message to ${recipient || "the contact"} (sent): ${body || "(removed)"}`,
    failed: (recipient: string, body: string) =>
      `Message to ${recipient || "the contact"} (failed): ${body || "(removed)"}`,
    checking: (recipient: string, body: string) =>
      `Message to ${recipient || "the contact"} (checking): ${body || "(removed)"}`,
    undelivered: (recipient: string) =>
      `WhatsApp could not deliver the message${recipient && ` to ${recipient}`}.`,
  },
  /** The same after the owner stopped the goal. */
  stoppedMessage: {
    sent: (recipient: string, body: string) =>
      `I stopped. This message to ${recipient || "the contact"} had already gone out: “${body || "(removed)"}” That alone confirms no booking. I won’t send anything else for this goal.`,
    failed: (recipient: string, _body: string) =>
      `I stopped before the message to ${recipient || "the contact"} went out. I won’t send it.`,
    checking: (recipient: string, body: string) =>
      `I stopped while sending this to ${recipient || "the contact"}: “${body || "(removed)"}” I couldn’t verify whether it went out. I won’t send it again.`,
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

const toContact = (recipient: string) => (recipient ? `a ${recipient}` : "al contacto");

const ES: GoalTexts = {
  checksFailed: "Varias comprobaciones no han podido terminar. Se repetirán solas.",
  call: {
    state: (state) => ES_STATES[state],
    booked: "En la llamada se acordó una reserva. Mira los detalles en la confirmación.",
    mayExist: "Puede que haya una reserva. Pregunta al local antes de volver a reservar.",
    answerSaved: "La respuesta está guardada en el objetivo.",
    declined: "El local dijo que no.",
    noBooking: "La llamada terminó sin una reserva confirmada.",
    leftOpen: {
      stopped: "No se harán más llamadas. Comprueba lo que ya estuviera acordado.",
      callCutOff:
        "Un reinicio cortó la llamada. Comprueba con ellos lo que se acordó antes de volver a pedir nada.",
      dialCutOff:
        "Hubo un reinicio justo al llamar. Comprueba con ellos si se acordó algo antes de volver a pedir nada.",
      dialUnconfirmed: "El teléfono no confirmó la llamada. Comprueba si llegó a salir.",
      planChanged: "El plan cambió antes de la llamada, así que no la hice.",
    },
    notHungUp: "No se pudo confirmar que el teléfono colgara. Comprueba qué se acordó.",
    retry: (at) => `Próximo intento: ${at}`,
    callback: (at) => `Si no llaman, lo compruebo el ${at}`,
    paymentAsked:
      "Pidieron un pago o una garantía. Solo por la llamada no se sabe si llegó a hacerse.",
    notPlaced: "La llamada pendiente no llegó a hacerse.",
    interrupted: "La llamada se interrumpió antes de que quedara guardado el resultado.",
  },
  deleted: {
    booked: "Se acordó una reserva. Mira la confirmación antes de hacer otros planes.",
    cancelled: "Se canceló una reserva. Mira los detalles en la confirmación.",
    mayExist:
      "Puede que una reserva saliera adelante antes de que se borrara la conversación. Busca la confirmación antes de volver a intentarlo.",
  },
  booking: {
    booked: (evidence) => `Reserva confirmada: ${evidence}`,
    absent: (evidence) => `Sin reserva: ${evidence}`,
    cancelled: (evidence) => `Reserva cancelada: ${evidence}`,
    onPage: (site, offer) =>
      `Puede que la reserva en ${site} saliera adelante. ${offer ? offer + " " : ""}Mira la página abierta o busca una confirmación antes de volver a intentarlo.`,
    requested: (recipient) =>
      `Lo he parado. La petición de reserva a ${recipient} ya salió. No he podido comprobar en qué quedó. Mira su respuesta antes de hacer otros planes.`,
    perhapsRequested: (recipient) =>
      `Lo he parado. Puede que la petición de reserva a ${recipient} se haya enviado. Mira la conversación antes de volver a intentarlo.`,
    requestedLate: (recipient) =>
      `Una petición de reserva que parecía no haber salido llegó a ${recipient}. Comprueba con el local esa petición y cualquier otra que la sustituyera.`,
    notWithdrawn: (recipient) =>
      `El mensaje para retirar la petición no llegó a ${recipient}. Comprueba con el local la petición original y cualquier otra que la sustituyera.`,
  },
  message: {
    sent: (recipient, body) =>
      `Mensaje ${toContact(recipient)} (enviado): ${body || "(eliminado)"}`,
    failed: (recipient, body) =>
      `Mensaje ${toContact(recipient)} (no enviado): ${body || "(eliminado)"}`,
    checking: (recipient, body) =>
      `Mensaje ${toContact(recipient)} (sin confirmar): ${body || "(eliminado)"}`,
    undelivered: (recipient) =>
      `WhatsApp no pudo entregar el mensaje${recipient && ` a ${recipient}`}.`,
  },
  stoppedMessage: {
    sent: (recipient, body) =>
      `Lo he parado. Este mensaje ${toContact(recipient)} ya había salido: «${body || "(eliminado)"}». Eso por sí solo no confirma ninguna reserva. No enviaré nada más para este objetivo.`,
    failed: (recipient) =>
      `Lo he parado antes de que saliera el mensaje ${toContact(recipient)}. No lo enviaré.`,
    checking: (recipient, body) =>
      `Lo he parado mientras enviaba este mensaje ${toContact(recipient)}: «${body || "(eliminado)"}». No he podido comprobar si salió. No lo volveré a enviar.`,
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
    unnamed: (amount, at) => `pago de ${amount} del ${at}`,
    unchecked: (order) =>
      `Puede que saliera adelante: ${order}. He dejado de comprobarlo porque se borró la conversación original. Compruébalo con la tienda o el banco, o dime en el chat o en una llamada que siga comprobando este pedido.`,
    checking: (order) =>
      `Puede que saliera adelante: ${order}. Mira ahora si tu banco te pide confirmación. Sigo comprobando el pedido.`,
    confirmed: (order) => `Compra confirmada: ${order}.`,
    notMade: (order) => `No se hizo ningún pedido ni cargo: ${order}.`,
  },
};

const IT_STATES: Record<PhoneErrandState, string> = {
  ...errandTexts("it-IT").title.outcome,
  pending_dial: "chiamata in attesa",
  dialing: "chiamata in uscita",
  active: "al telefono",
  awaiting_venue_callback: "in attesa che richiamino",
  awaiting_owner_input: "serve una tua decisione",
  scheduled_retry: "chiamata programmata",
  cancelled: "annullato",
};

const alContatto = (recipient: string) => (recipient ? `a ${recipient}` : "al contatto");

const IT: GoalTexts = {
  checksFailed: "Non sono riuscita a completare diversi controlli. Riproverò in automatico.",
  call: {
    state: (state) => IT_STATES[state],
    booked: "Al telefono è stata concordata una prenotazione. Trovi i dettagli nella conferma.",
    mayExist: "Potrebbe esserci una prenotazione. Chiedi al locale prima di prenotare di nuovo.",
    answerSaved: "La risposta è salvata nell’obiettivo.",
    declined: "Il locale ha detto di no.",
    noBooking: "La chiamata è finita senza una prenotazione confermata.",
    leftOpen: {
      stopped: "Non farò altre chiamate. Controlla gli accordi già presi.",
      callCutOff:
        "Un riavvio ha interrotto la telefonata. Prima di rifare l’ordine, verifica con loro cosa avete concordato.",
      dialCutOff:
        "C’è stato un riavvio proprio mentre chiamavo. Prima di rifare l’ordine, verifica con loro se avete preso accordi.",
      dialUnconfirmed: "Il telefono non ha confermato la chiamata. Controlla se è partita.",
      planChanged: "Il piano è cambiato prima della chiamata, quindi non ho più chiamato.",
    },
    notHungUp:
      "Non ho potuto verificare che il telefono abbia riagganciato. Controlla cosa è stato concordato.",
    retry: (at) => `Prossimo tentativo: ${at}`,
    callback: (at) => `Se non richiamano, controllo il ${at}`,
    paymentAsked:
      "Hanno chiesto un pagamento o una garanzia. Dalla sola telefonata non si capisce se sia andato a buon fine.",
    notPlaced: "La chiamata in attesa non è partita.",
    interrupted: "La chiamata si è interrotta prima che ne fosse registrato l’esito.",
  },
  deleted: {
    booked:
      "È stata concordata una prenotazione. Controlla la conferma prima di fare altri programmi.",
    cancelled: "Una prenotazione è stata annullata. Trovi i dettagli nella conferma.",
    mayExist:
      "Una prenotazione potrebbe essere andata a buon fine prima che la conversazione fosse eliminata. Cerca la conferma prima di riprovare.",
  },
  booking: {
    booked: (evidence) => `Prenotazione confermata: ${evidence}`,
    absent: (evidence) => `Nessuna prenotazione: ${evidence}`,
    cancelled: (evidence) => `Prenotazione annullata: ${evidence}`,
    onPage: (site, offer) =>
      `La prenotazione su ${site} potrebbe essere andata a buon fine. ${offer ? offer + " " : ""}Controlla la pagina aperta o cerca una conferma prima di riprovare.`,
    requested: (recipient) =>
      `Mi sono fermata. La richiesta di prenotazione a ${recipient} era già partita. Non ho potuto verificarne l’esito. Controlla la risposta prima di fare altri programmi.`,
    perhapsRequested: (recipient) =>
      `Mi sono fermata. La richiesta di prenotazione a ${recipient} potrebbe essere partita. Controlla la conversazione prima di riprovare.`,
    requestedLate: (recipient) =>
      `Una richiesta di prenotazione che sembrava non essere partita è arrivata a ${recipient}. Verifica con il locale sia quella richiesta sia eventuali sostituzioni.`,
    notWithdrawn: (recipient) =>
      `Il messaggio per ritirare la richiesta non è arrivato a ${recipient}. Verifica con il locale sia la richiesta originale sia eventuali sostituzioni.`,
  },
  message: {
    sent: (recipient, body) =>
      `Messaggio ${alContatto(recipient)} (inviato): ${body || "(eliminato)"}`,
    failed: (recipient, body) =>
      `Messaggio ${alContatto(recipient)} (non inviato): ${body || "(eliminato)"}`,
    checking: (recipient, body) =>
      `Messaggio ${alContatto(recipient)} (da verificare): ${body || "(eliminato)"}`,
    undelivered: (recipient) =>
      `WhatsApp non ha potuto consegnare il messaggio${recipient && ` a ${recipient}`}.`,
  },
  stoppedMessage: {
    sent: (recipient, body) =>
      `Mi sono fermata. Questo messaggio ${alContatto(recipient)} era già partito: «${body || "(eliminato)"}». Da solo non conferma alcuna prenotazione. Non invierò altro per questo obiettivo.`,
    failed: (recipient) =>
      `Mi sono fermata prima che partisse il messaggio ${alContatto(recipient)}. Non lo invierò.`,
    checking: (recipient, body) =>
      `Mi sono fermata mentre inviavo questo messaggio ${alContatto(recipient)}: «${body || "(eliminato)"}». Non ho potuto verificare se sia partito. Non lo invierò di nuovo.`,
  },
  payment: {
    bankPrompt: (amount) =>
      `Controlla subito se la banca ti chiede conferma. Non ho ancora potuto verificare il pagamento o la garanzia di ${amount}.`,
    withBooking: (amount) => `La prenotazione e il pagamento di ${amount} sono confermati.`,
    bookedUncharged: (amount) =>
      `Non c’è stato alcun addebito di ${amount}. La prenotazione è confermata, ma potrebbe dipendere dalla caparra.`,
    checking: (amount, { isBooked, isAlerted }) =>
      `${isBooked ? "La prenotazione è confermata. " : ""}Il pagamento o la garanzia di ${amount} potrebbero essere andati a buon fine. ${isAlerted ? "" : "Controlla subito se la banca ti chiede conferma. "}Continuo a verificare il pagamento.`,
    unverifiedBooking: "La prenotazione è ancora da verificare.",
    confirmed: (amount) => `Il pagamento di ${amount} è confermato.`,
    uncharged: (amount) => `Nessun addebito di ${amount}.`,
  },
  order: {
    named: (title, quantity, amount) => `${title} (quantità: ${quantity}, totale: ${amount})`,
    unnamed: (amount, at) => `pagamento di ${amount} del ${at}`,
    unchecked: (order) =>
      `L’ordine potrebbe essere andato a buon fine: ${order}. Ho smesso di controllare perché la conversazione originale è stata eliminata. Verifica con il negozio o la banca, oppure chiedimi in chat o al telefono di continuare a controllare questo ordine.`,
    checking: (order) =>
      `L’ordine potrebbe essere andato a buon fine: ${order}. Controlla subito se la banca ti chiede conferma. Continuo a verificare l’ordine.`,
    confirmed: (order) => `Acquisto confermato: ${order}.`,
    notMade: (order) => `Nessun ordine e nessun addebito: ${order}.`,
  },
};

const GOAL_TEXTS = defineLocaleCatalog<GoalTexts>({ en: EN, "es-ES": ES, "it-IT": IT });

/** By the owner's language. Whatever a model reads of a goal stays in English. */
export const goalTexts = (locale?: VoiceLocale | null): GoalTexts => forLocale(GOAL_TEXTS, locale);
