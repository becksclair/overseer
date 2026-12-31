import {
  defineLocaleCatalog,
  type PhoneErrandMandate,
  type PhoneErrandPolicy,
  type VoiceLocale,
} from "@overseer/protocol";
import type { ActionDetail } from "./action-review.ts";
import type { OutboundCallBrief } from "./outbound-errand.ts";
import { hasPolicyLimits } from "./phone-errand-policy.ts";

type Asked = NonNullable<PhoneErrandMandate["requested"]>[number];
type Commitment = NonNullable<PhoneErrandPolicy["permittedActions"]>[number];

const EN = {
  calls: "Calls",
  goal: "Goal",
  agreesTo: "May agree to",
  onlyAsks: "Nothing. It only asks.",
  onlyAsksStatus: "Nothing. It only asks how something stands.",
  agreesWithin: (accepted: string) =>
    `What the goal says, and ${accepted} within the limits below, without asking you again. Anything else comes back to you first.`,
  agreesLimited: "What the goal says. Every price, fee and replacement comes back to you first.",
  agreesToGoal:
    "What the goal says. A deposit, a card guarantee, a cancellation charge, an unexpected fee or a replacement comes back to you first.",
  commitments: { purchase: "a purchase", booking: "a booking" } satisfies Record<
    Commitment,
    string
  >,
  or: " or ",
  spends: "Spend at most",
  spendsNothing: "Nothing. No amount was set, so whatever costs money comes back to you first.",
  spendsLimited: "No amount was set. Every price comes back to you first.",
  spendsForGoal:
    "No amount was set. The price of what the goal says is fine if it is paid there. Anything to pay in advance comes back to you first.",
  fees: "Of that in fees",
  replacements: "Replacements",
  replacesWith: (named: string) => `${named}\nAny other comes back to you first.`,
  asksToReplace: (named: string) =>
    `Each one comes back to you first${named ? `, also these:\n${named}` : "."}`,
  callsInstead: (ifUnanswered: boolean) =>
    `May call instead, if they decline${ifUnanswered ? " or nobody answers" : ""}`,
  notes: "Order and notes",
  preferredTime: "Preferred time",
  preferences: "Preferences",
  partySize: "Party size",
  asksFor: "Asks for",
  asked: {
    price: "the price",
    etaOrTime: "the time",
    date: "the date",
    confirmationReference: "a confirmation number",
    partNumber: "a part number",
    notice: "how much notice they need",
    minimum: "the minimum order",
  } satisfies Record<Asked, string>,
  name: "If they need your name",
  when: "When",
  onceApproved: "Once you approve.",
  onceApprovedWithin: (window: string) =>
    `Once you approve, but only from ${window}. Otherwise when those hours next begin.`,
  hours: (from: string, to: string) => `${from} to ${to}`,
  anyDay: "any day",
  unanswered: "If nobody answers",
  callsAgain: (most: number, minutes: number, ofSeveral: boolean) =>
    `Up to ${most} more calls to ${ofSeveral ? "each" : "that"} number, about ${minutes} minutes apart.`,
  noFurtherCall: "No further call to that number.",
  noCallBack: "If they promise to call back and do not",
  callsToAsk: (most: number) => `Up to ${most} calls to ask how it stands.`,
  latestCallBack: "Latest time for their call back",
  speaks: "Speaks",
  speaksAs: (language: string, name: string) => `${language}, as ${name}`,
};
type ErrandTexts = typeof EN;

const ES: ErrandTexts = {
  calls: "Llama a",
  goal: "Objetivo",
  agreesTo: "Puede aceptar",
  onlyAsks: "Nada. Solo pregunta.",
  onlyAsksStatus: "Nada. Solo pregunta cómo va algo.",
  agreesWithin: (accepted) =>
    `Lo que dice el objetivo, y ${accepted} dentro de los límites de abajo, sin volver a preguntarte. Todo lo demás te lo consulta antes.`,
  agreesLimited: "Lo que dice el objetivo. Cada precio, cargo y sustitución te lo consulta antes.",
  agreesToGoal:
    "Lo que dice el objetivo. Un depósito, una garantía con tarjeta, un cargo por cancelación, un cargo inesperado o una sustitución te lo consulta antes.",
  commitments: { purchase: "una compra", booking: "una reserva" },
  or: " o ",
  spends: "Gasto máximo",
  spendsNothing:
    "Nada. No se fijó ningún importe, así que todo lo que cueste dinero te lo consulta antes.",
  spendsLimited: "No se fijó ningún importe. Cada precio te lo consulta antes.",
  spendsForGoal:
    "No se fijó ningún importe. El precio de lo que dice el objetivo vale si se paga allí. Cualquier pago por adelantado te lo consulta antes.",
  fees: "De eso, en cargos",
  replacements: "Sustituciones",
  replacesWith: (named) => `${named}\nCualquier otra te la consulta antes.`,
  asksToReplace: (named) =>
    `Cada una te la consulta antes${named ? `, también estas:\n${named}` : "."}`,
  callsInstead: (ifUnanswered) =>
    `Puede llamar en su lugar, si dicen que no${ifUnanswered ? " o no contesta nadie" : ""}`,
  notes: "Pedido y notas",
  preferredTime: "Hora preferida",
  preferences: "Preferencias",
  partySize: "Número de personas",
  asksFor: "Pregunta por",
  asked: {
    price: "el precio",
    etaOrTime: "la hora",
    date: "la fecha",
    confirmationReference: "un número de confirmación",
    partNumber: "un número de pieza",
    notice: "con cuánta antelación hay que avisar",
    minimum: "el pedido mínimo",
  },
  name: "Si necesitan tu nombre",
  when: "Cuándo",
  onceApproved: "En cuanto lo apruebes.",
  onceApprovedWithin: (window) =>
    `En cuanto lo apruebes, pero solo de ${window}. Si no, cuando vuelva a empezar ese horario.`,
  hours: (from, to) => `${from} a ${to}`,
  anyDay: "cualquier día",
  unanswered: "Si no contesta nadie",
  callsAgain: (most, minutes, ofSeveral) =>
    `Hasta ${most} ${most === 1 ? "llamada" : "llamadas"} más a ${ofSeveral ? "cada" : "ese"} número, con unos ${minutes} minutos entre una y otra.`,
  noFurtherCall: "Ninguna llamada más a ese número.",
  noCallBack: "Si prometen devolver la llamada y no lo hacen",
  callsToAsk: (most) =>
    `Hasta ${most} ${most === 1 ? "llamada" : "llamadas"} para preguntar cómo va.`,
  latestCallBack: "Hora límite para que devuelvan la llamada",
  speaks: "Habla",
  speaksAs: (language, name) => `${language}, como ${name}`,
};

const IT: ErrandTexts = {
  calls: "Chiama",
  goal: "Obiettivo",
  agreesTo: "Può accettare",
  onlyAsks: "Niente. Chiede solo informazioni.",
  onlyAsksStatus: "Niente. Chiede solo a che punto è una cosa.",
  agreesWithin: (accepted) =>
    `Quello che dice l’obiettivo, e ${accepted} entro i limiti qui sotto, senza chiedertelo di nuovo. Per tutto il resto sente prima te.`,
  agreesLimited:
    "Quello che dice l’obiettivo. Per ogni prezzo, costo aggiuntivo e sostituzione sente prima te.",
  agreesToGoal:
    "Quello che dice l’obiettivo. Per una caparra, una garanzia con carta, una penale di cancellazione, un costo imprevisto o una sostituzione sente prima te.",
  commitments: { purchase: "un acquisto", booking: "una prenotazione" },
  or: " o ",
  spends: "Spesa massima",
  spendsNothing:
    "Niente. Non è stato fissato un importo, quindi per tutto quello che costa sente prima te.",
  spendsLimited: "Non è stato fissato un importo. Per ogni prezzo sente prima te.",
  spendsForGoal:
    "Non è stato fissato un importo. Il prezzo di quello che dice l’obiettivo va bene se si paga sul posto. Per qualsiasi anticipo sente prima te.",
  fees: "Di cui costi aggiuntivi",
  replacements: "Sostituzioni",
  replacesWith: (named) => `${named}\nPer qualsiasi altra sente prima te.`,
  asksToReplace: (named) =>
    `Per ognuna sente prima te${named ? `, anche per queste:\n${named}` : "."}`,
  callsInstead: (ifUnanswered) =>
    `Può chiamare invece, se dicono di no${ifUnanswered ? " o non risponde nessuno" : ""}`,
  notes: "Ordine e note",
  preferredTime: "Orario preferito",
  preferences: "Preferenze",
  partySize: "Numero di persone",
  asksFor: "Chiede",
  asked: {
    price: "il prezzo",
    etaOrTime: "l’orario",
    date: "la data",
    confirmationReference: "un numero di conferma",
    partNumber: "un codice del pezzo",
    notice: "con quanto anticipo bisogna avvisare",
    minimum: "l’ordine minimo",
  },
  name: "Se serve il tuo nome",
  when: "Quando",
  onceApproved: "Appena approvi.",
  onceApprovedWithin: (window) =>
    `Appena approvi, ma solo ${window}. Altrimenti quando ricomincia quella fascia oraria.`,
  hours: (from, to) => `dalle ${from} alle ${to}`,
  anyDay: "qualsiasi giorno",
  unanswered: "Se non risponde nessuno",
  callsAgain: (most, minutes, ofSeveral) =>
    `Al massimo ${most === 1 ? "un’altra chiamata" : `altre ${most} chiamate`} a ${ofSeveral ? "ogni" : "quel"} numero, a circa ${minutes} minuti l’una dall’altra.`,
  noFurtherCall: "Nessun’altra chiamata a quel numero.",
  noCallBack: "Se promettono di richiamare e non lo fanno",
  callsToAsk: (most) =>
    `Al massimo ${most === 1 ? "una chiamata" : `${most} chiamate`} per chiedere a che punto è.`,
  latestCallBack: "Termine per la loro richiamata",
  speaks: "Parla",
  speaksAs: (language, name) => `${language}, come ${name}`,
};

const ERRAND_TEXTS = defineLocaleCatalog<ErrandTexts>({ en: EN, "es-ES": ES, "it-IT": IT });
/** English is written as in Europe, where these calls go. */
const dateLocale = (language: VoiceLocale) => (language === "en" ? "en-GB" : language);

const languageName = (named: VoiceLocale, language: VoiceLocale) =>
  new Intl.DisplayNames(language, { type: "language" }).of(named.slice(0, 2))!;
/** Counted from Sunday, which the 4th of January 1970 was. */
const dayName = (day: number, language: VoiceLocale) =>
  new Date(Date.UTC(1970, 0, 4 + day)).toLocaleDateString(dateLocale(language), {
    weekday: "long",
    timeZone: "UTC",
  });

const euros = (amount: number, language: VoiceLocale) =>
  new Intl.NumberFormat(dateLocale(language), { style: "currency", currency: "EUR" }).format(
    amount,
  );
const clock = (minuteOfDay: number) =>
  [Math.floor(minuteOfDay / 60), minuteOfDay % 60]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");

/** The zone that the hours are read in. One that is not known counts as UTC there. */
function knownZone(timeZone = "UTC") {
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone }).resolvedOptions().timeZone;
  } catch {
    return "UTC";
  }
}

const moment = (iso: string, language: VoiceLocale, timeZone?: string) =>
  new Date(iso).toLocaleString(dateLocale(language), {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
    timeZone,
  });

/** The limits and the replacements of a purchase or booking, as the check of an offer reads them. */
function terms(
  policy: PhoneErrandPolicy,
  texts: ErrandTexts,
  language: VoiceLocale,
  action?: PhoneErrandMandate["action"],
) {
  const { permittedActions = [], approvedSubstitutions = [], standingPreferences } = policy;
  const limited = hasPolicyLimits(policy);
  const decides =
    limited &&
    action === "transaction" &&
    permittedActions.length > 0 &&
    !standingPreferences?.length;
  const limit = (amount: number | undefined, unset?: string) =>
    amount !== undefined ? euros(amount, language) : decides ? texts.spendsNothing : unset;

  const named = approvedSubstitutions.join("\n");
  const replaces = decides && named && policy.allowSubstitutions !== false;
  const accepted = permittedActions.map((permitted) => texts.commitments[permitted]);
  return {
    [texts.agreesTo]: decides
      ? texts.agreesWithin(accepted.join(texts.or))
      : limited
        ? texts.agreesLimited
        : texts.agreesToGoal,
    [texts.spends]: limit(policy.maxBudgetEur, limited ? texts.spendsLimited : texts.spendsForGoal),
    [texts.fees]: limit(policy.maxFeeEur),
    [texts.replacements]: replaces ? texts.replacesWith(named) : texts.asksToReplace(named),
  };
}

function hours(
  {
    openMinuteOfDay,
    closeMinuteOfDay,
    timezone,
    daysOfWeek,
  }: NonNullable<PhoneErrandPolicy["businessHoursWindow"]>,
  texts: ErrandTexts,
  language: VoiceLocale,
) {
  const days = daysOfWeek?.map((day) => dayName(day, language)).join(", ") ?? texts.anyDay;
  return `${texts.hours(clock(openMinuteOfDay), clock(closeMinuteOfDay))} (${knownZone(timezone)}), ${days}`;
}

/**
 * Everything that a phone errand may do, for the owner to approve in their language. What binds them
 * comes first.
 */
export function errandCard(
  brief: Omit<OutboundCallBrief, "renderedPrompt">,
  retries: { most: number; minutesApart: number },
  policy: PhoneErrandPolicy,
  language: VoiceLocale,
): ActionDetail[] {
  const texts = ERRAND_TEXTS[language];
  const { mandate, goal, orderOrDetails, theUsual } = brief;
  const { businessHoursWindow, callbackDeadlineAt } = policy;
  const others = (policy.allowAlternateVenues && !theUsual ? policy.alternateVenues : [])
    ?.filter(({ phoneNumber }) => phoneNumber)
    .toSorted((one, other) => (one.priority ?? 99) - (other.priority ?? 99))
    .map(({ venueName, phoneNumber }) => `${venueName}, ${phoneNumber}`);
  const callsAgain = policy.maxRetryAttempts !== undefined || businessHoursWindow !== undefined;

  const lines: Record<string, string | false | undefined> = {
    [texts.calls]: `${brief.venueName}, ${brief.phoneNumber}`,
    [texts.goal]: goal,
    ...(mandate?.action === "information"
      ? { [texts.agreesTo]: texts.onlyAsks }
      : mandate?.action === "status"
        ? { [texts.agreesTo]: texts.onlyAsksStatus }
        : terms(policy, texts, language, mandate?.action)),
    [texts.callsInstead(callsAgain)]: others?.join("\n"),
    [texts.notes]: orderOrDetails !== goal && orderOrDetails,
    [texts.preferredTime]: brief.preferredTime,
    [texts.preferences]: policy.standingPreferences?.join("\n"),
    [texts.partySize]: mandate?.partySize?.toString(),
    [texts.asksFor]: mandate?.requested?.map((fact) => texts.asked[fact]).join(", "),
    [texts.name]: mandate?.action !== "information" && brief.clientNameForExternalParty,
    [texts.when]: businessHoursWindow
      ? texts.onceApprovedWithin(hours(businessHoursWindow, texts, language))
      : texts.onceApproved,
    [texts.unanswered]:
      callsAgain && retries.most > 0
        ? texts.callsAgain(retries.most, retries.minutesApart, !!others?.length)
        : texts.noFurtherCall,
    [texts.noCallBack]: retries.most > 0 ? texts.callsToAsk(retries.most) : texts.noFurtherCall,
    [texts.latestCallBack]:
      callbackDeadlineAt &&
      moment(
        callbackDeadlineAt,
        language,
        businessHoursWindow && knownZone(businessHoursWindow.timezone),
      ),
    [texts.speaks]: texts.speaksAs(
      languageName(brief.targetLanguage, language),
      brief.personaDisplayName,
    ),
  };
  return Object.entries(lines).flatMap(([label, value]) => (value ? { label, value } : []));
}
