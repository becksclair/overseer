import type {
  EventEnvelope,
  PhoneErrandAcceptedTerms,
  PhoneErrandOutcomeClassification,
  PhoneErrandState,
  ProvenanceRecord,
  SpeakerAttributedFact,
  SpeakerAttributedFactField,
} from "@overseer/protocol";
import { parseLocalizedEurAmount } from "./phone-errand-policy.ts";
import type { NowFollowupSection } from "./now-followup-tool.ts";

export type TranscriptTurn = Readonly<{
  speaker: "venue" | "assistant";
  text: string;
  turnIndex: number;
  observedAt: string;
}>;

export type PhoneOutcomeExtractionContext = Readonly<{
  errandId: string;
  venueName: string;
  phoneNumber: string;
  goal: string;
  /** null means the post-call review failed. Never infer success in that case. */
  review?: import("@overseer/provider-openai").ErrandReview | null;
  /** Previously accepted answers from this same errand, never from model tool arguments. */
  previousTerms?: PhoneErrandAcceptedTerms | null;
  isCallback?: boolean;
  orderOrDetails?: string;
  theUsual?: string;
  preferredTime?: string;
  openingHours?: string;
  escalated?: boolean;
  lastEscalationQuestion?: string;
  callbackDeadlineAt?: string;
  phoneSessionId?: string;
  observedAt?: string;
}>;

export type PhoneOutcomeExtraction = Readonly<{
  classification: PhoneErrandOutcomeClassification;
  commitmentEvidence: boolean;
  errandState: PhoneErrandState;
  facts: readonly SpeakerAttributedFact[];
  missingAnswers: readonly string[];
  acceptedTerms: PhoneErrandAcceptedTerms;
  confirmationReference?: string;
  etaOrTime?: string;
  date?: string;
  price?: string;
  terms?: string;
  address?: string;
  partNumber?: string;
  substitution?: string;
  declineReason?: string;
  callbackWindowText?: string;
  callbackExpectedUntil?: string;
  acceptedTermsSummary?: string;
  openQuestion?: string;
  notes: string;
  followupNeeded: boolean;
  followupSection?: NowFollowupSection;
  followupEntry?: string;
  learnedMemory?: string;
  learnedMemoryProvenance?: ProvenanceRecord;
  isVoicemail: boolean;
  hasVenueEvidence: boolean;
}>;

// Derive the checklist from the durable owner goal, not the latest caller's
// description. Only these fixed labels may cross the public callback boundary.
const answerLabels = {
  price: "price",
  etaOrTime: "pickup time",
  date: "appointment date",
  confirmationReference: "reference number",
  partNumber: "part number",
} as const;
type AnswerKey = keyof typeof answerLabels;

function requestedAnswers(goal: string): AnswerKey[] {
  const fields: AnswerKey[] = [];
  if (
    /\b(?:appointment date|date (?:and time )?of (?:the )?(?:appointment|visit)|fecha (?:y hora )?de (?:la )?(?:cita|visita))\b/iu.test(
      goal,
    )
  )
    fields.push("date");
  if (
    /\b(?:price|cost|quote|how much|precio|presupuesto|cu[aá]nto (?:nos )?(?:cuesta|costar[ií]a|sale|saldr[ií]a))\b/iu.test(
      goal,
    )
  )
    fields.push("price");
  if (
    /\b(?:(?:pick[ -]?up|ready|collection)\s+time|when [^?!;.]*(?:ready|pick [^?!;.]*up|collect)|hora de (?:recogida|retiro)|cu[aá]ndo [^?!;.]*(?:list[ao]|recoger))\b/iu.test(
      goal,
    )
  )
    fields.push("etaOrTime");
  else if (fields.includes("date") && /\b(?:time|hora)\b/iu.test(goal)) fields.push("etaOrTime");
  if (
    /\b(?:reference(?: number)?|ticket number|confirmation (?:code|number)|(?:n[uú]mero de )?referencia|c[oó]digo de confirmaci[oó]n)\b(?!\s*[:#]?\s*[a-z-]*\d)/iu.test(
      goal,
    )
  )
    fields.push("confirmationReference");
  if (/\b(?:part number|n[uú]mero de pieza)\b(?!\s*[:#]?\s*[a-z-]*\d)/iu.test(goal))
    fields.push("partNumber");
  return fields;
}

const DEFAULT_CALLBACK_WINDOW_MS = 4 * 60 * 60 * 1000;

function collapseWhitespace(value: string): string {
  return value
    .replace(/[\r\n\t\p{Cc}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateChars(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return [...value].slice(0, maxChars).join("");
}

function normalizeFactValue(value: string): string {
  return collapseWhitespace(value)
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
}

const spanishNumbers =
  "cero uno dos tres cuatro cinco seis siete ocho nueve diez once doce trece catorce quince dieciseis diecisiete dieciocho diecinueve veinte veintiuno veintidos veintitres veinticuatro veinticinco veintiseis veintisiete veintiocho veintinueve treinta".split(
    " ",
  );

const spokenLetters: Record<string, string> = {
  erre: "r",
  eme: "m",
  ele: "l",
  efe: "f",
  ese: "s",
  ene: "n",
  te: "t",
  be: "b",
  pe: "p",
  equis: "x",
};

const tens = ["treinta", "cuarenta", "cincuenta", "sesenta", "setenta", "ochenta", "noventa"];
function normalizeSpokenNumbers(text: string) {
  return normalizeFactValue(text)
    .replace(
      /\b(treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa)(?: y (uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve))?\b/g,
      (_, ten: string, unit?: string) =>
        String((tens.indexOf(ten) + 3) * 10 + (unit ? spanishNumbers.indexOf(unit) : 0)),
    )
    .replace(/\bdos mil (\w+)\b/g, (all, year: string) =>
      spanishNumbers.includes(year) ? String(2000 + spanishNumbers.indexOf(year)) : all,
    )
    .replace(/\b[a-z]+\b/g, (word) => {
      const index = spanishNumbers.indexOf(word);
      return index < 0 ? word : String(index);
    });
}

function normalizeSpelledCode(text: string) {
  return normalizeSpokenNumbers(text)
    .replace(/\bguion\b/g, "-")
    .replace(/\b[a-z]+\b/g, (word) =>
      Object.hasOwn(spokenLetters, word) ? spokenLetters[word]! : word,
    )
    .replace(/\b([a-z]) de \1[a-z]+\b/g, "$1")
    .replace(/\b([a-z])[, .-]+([a-z])\b(?=[, -]+\d)/g, "$1$2");
}

function spokenSerial(text: string) {
  const match =
    /^([a-z]{1,5})?[, -]*(\d(?:[, -]*\d)*)(?:[, -]*((?![ay] )[a-z])\b)?(?![a-z0-9-]|[, -]*\d)/.exec(
      normalizeSpelledCode(text),
    );
  if (!match) return;
  return [match[1], match[2]!.replace(/\D/g, ""), match[3]].filter(Boolean).join("-");
}

export function jobTickets(text: string) {
  const tickets: string[] = [];
  const normalized = normalizeFactValue(text);
  for (const label of normalized.matchAll(
    /\b(?:ticket|expediente|job|parte|orden de reparacion)\b\s*(?:number|no\.?|numero|id|ref(?:erence)?)?\s*(?:is|es)?\s*[:#-]?\s*(?:el\s+)?/g,
  )) {
    const tail = normalized.slice(label.index + label[0].length).split(/[!?;]/, 1)[0]!;
    const literal = /^(?=[a-z0-9-]*\d)[a-z0-9-]+\b/.exec(tail);
    if (literal) {
      tickets.push(literal[0]);
      continue;
    }
    const spoken = spokenSerial(tail);
    if (spoken) tickets.push(spoken);
  }
  return tickets;
}

const months =
  "enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre".split(
    " ",
  );
const weekdays = "domingo lunes martes miercoles jueves viernes sabado".split(" ");

function appointmentDate(clause: string) {
  const match =
    /\b(?:(?:el )?(lunes|martes|miercoles|jueves|viernes|sabado|domingo),? )?(\d{1,2}) de ([a-z]+)(?: (?:de |del )?(20\d\d))?\b/.exec(
      clause,
    );
  if (!match)
    return /\b(?:\d{4}-\d\d-\d\d|(?:january|february|march|april|may|june|july|august|september|october|november|december) \d{1,2}(?:st|nd|rd|th)?(?:,? 20\d\d)?)\b/.exec(
      clause,
    )?.[0];
  const [, weekday, day, month, year] = match;
  const index = months.indexOf(month!);
  if (index < 0) return;
  const date = new Date(Date.UTC(Number(year ?? 2000), index, Number(day)));
  if (date.getUTCMonth() !== index || (weekday && year && weekday !== weekdays[date.getUTCDay()]))
    return;
  return match[0].replace(",", "");
}

const codeLabel =
  /\b(?:codigo(?: de confirmacion)?|confirmation code)\b\s*(?:correcto\s+)?(?:es\b|is\b|:)?\s*/u;

function appointmentFragment(turns: readonly TranscriptTurn[], turn: TranscriptTurn) {
  const label = codeLabel.exec(normalizeFactValue(turn.text));
  if (!label) return turn.text;
  let text = turn.text;
  // ASR may finalize the label, copula and digits separately.
  for (let i = turn.turnIndex + 1; i < turns.length; i++) {
    const next = turns[i]!;
    if (next.speaker !== turn.speaker) break;
    const fragment = normalizeSpelledCode(next.text);
    if (!/^(?:es|is|(?:es |is )?(?:[a-z]{1,4}[, -]*)?\d[\d ,.-]*(?:[a-z])?[.!]?)$/u.test(fragment))
      break;
    text += " " + next.text;
  }
  return text;
}

function appointmentUpdate(text: string) {
  const facts: Array<{ field: SpeakerAttributedFactField; value: string }> = [];
  const normalized = normalizeSpokenNumbers(text);
  for (const clause of normalized.split(
    /(?<=[.!?;])\s*|\bpero\s+|,\s+(?:y\s+)?(?=(?:antes|ahora|no|la cita|anteriormente|el codigo|es a las|es el)\b)/u,
  )) {
    if (
      /\b(?:antes|anterior|anteriormente|horario|cerrado|previously|originally|old|was|not|no|quizas?|puede|sin confirmar|pendiente)\b|[?¿]/u.test(
        clause,
      )
    )
      continue;
    const label = codeLabel.exec(clause);
    if (label) {
      const serial = spokenSerial(clause.slice(label.index + label[0].length));
      if (serial && serial.replace(/\D/g, "").length >= 2)
        facts.push({ field: "confirmation_ref", value: serial.toUpperCase() });
    }
    const date = appointmentDate(clause);
    if (date) facts.push({ field: "date", value: date });
    const time =
      /\b(?:a las|at)\s+([01]?\d|2[0-3])(?::([0-5]\d))?(?:\s+(de la (?:manana|tarde|noche)|am|pm))?(?:\s+en punto)?(?=\s*(?:$|[,.!;])|\s+(?:y el|del|el |con |hora))/u.exec(
        clause,
      );
    if (time) {
      const hour = Number(time[1]);
      const pm = /tarde|noche|pm/.test(time[3] ?? "");
      facts.push({
        field: "eta_or_time",
        value:
          "a las " +
          String(hour + (pm && hour < 12 ? 12 : 0)).padStart(2, "0") +
          ":" +
          (time[2] ?? "00"),
      });
    }
  }
  return facts;
}

const GENERAL_CLOSURE = /\b(?:closed|cerrad[oa]s?)\s+(?:on|los|el)\s+\p{L}+/giu;
const TRANSACTION_GOAL =
  /\b(?:order|book|reserve|purchase|buy|place|encarga[r]?|reserva[r]?|compra[r]?|pide|pedir)\b/iu;

function normalizeQuoteNumbers(text: string) {
  return normalizeSpokenNumbers(text)
    .replace(/(?<!\d)([,.])(?=\d)/gu, "$1 ")
    .replace(
      /\b(\d+) (?:euros? )?con (\d{1,2})(?: centimos?| euros?)?(?= por (?:persona|cabeza|comensal)| para (?:los )?\d+| en total|[.,?!]|$)/g,
      (_, euros: string, cents: string) => euros + "," + cents.padStart(2, "0") + " euros",
    );
}

function partySize(goal: string) {
  const match =
    /\b(?:para|for) (\d+|two|three|four)\b(?![:/.,-]\d| (?:de|a\.?m\.?|p\.?m\.?|horas?|dias?|minutos?|hours?|days?|minutes?|euros?|dollars?)\b)/u.exec(
      normalizeQuoteNumbers(goal),
    );
  if (!match) return;
  const count = Number(match[1]) || ["", "", "two", "three", "four"].indexOf(match[1]!);
  return Number.isSafeInteger(count) && count > 0 ? count : undefined;
}

export function isPriceEnquiry(goal: string) {
  return (
    requestedAnswers(goal).includes("price") &&
    !!partySize(goal) &&
    !TRANSACTION_GOAL.test(
      goal.replace(
        /\b(?:si hay que|si hace falta|si es necesario) (?:encargar|reservar|pedir)\b/giu,
        "",
      ),
    ) &&
    !/\b(?:enc[aá]rgala|res[eé]rvame|p[ií]dela|c[oó]mprala)\b/iu.test(goal)
  );
}

function acceptedTransaction(text: string) {
  return text
    .split(/(?<=[.!?;])\s+/u)
    .some(
      (clause) =>
        !/[?¿]|\b(?:could|might|would|can|if|not|no|maybe|quizás|podríamos|si|sin confirmar)\b/iu.test(
          clause,
        ) &&
        /^(?:(?:yes|sí|perfecto|okay|ok)[,!.]?\s*)?(?:(?:(?:your|the|la|el|su|tu)\s+)?(?:order|table|reservation|booking|appointment|pedido|mesa|reserva|cita)\s+(?:is\s+|está\s+|queda\s+)?(?:confirmed|booked|placed|reserved|confirmad[oa]|reservad[oa]|anotad[oa]|marchando)|we(?:'ve| have) (?:booked|confirmed|reserved|placed)|(?:confirmed|confirmad[oa]|reservad[oa]|todo listo|all set)(?=[.,!]|$))/iu.test(
          clause.trim(),
        ),
    );
}
const CONFIRMATION_REF_RE =
  /\b(?:confirmation\s+(?:code|number|ref(?:erence)?|#)|booking\s+(?:ref(?:erence)?|code|number|#)|order\s+(?:number|ref(?:erence)?|#)|reference\s*(?:number|code|#|:)?|confirmaci[oó]n\s*(?:#|:|n[uú]mero|c[oó]digo)|referencia\s*(?:#|:|n[uú]mero|c[oó]digo)?|c[oó]digo\s*(?:de\s+(?:confirmaci[oó]n|reserva|pedido)\s*)?(?:#|:)?|n[uú]mero\s+de\s+(?:pedido|reserva|orden|parte)|pedido\s*(?:#|:|n[uú]mero)|reserva\s*(?:#|:|n[uú]mero))\s*(?:is|es|:|#)?\s*((?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{1,20})\b/giu;

const PART_NUMBER_RE =
  /\b(?:part\s*(?:number|no\.?|#|code)|referencia\s+de\s+pieza|pieza\s*(?:ref(?:erencia)?|n[uú]mero|#|:)|sku)\s*(?:is|es|:|#)?\s*((?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{1,24})\b/giu;

const PRICE_NUM_SRC =
  "(?:\\d{1,3}(?:\\.\\d{3})+(?:,\\d{1,2})?|\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d{1,7}(?:[.,]\\d{1,2})?)";

const PRICE_RE = new RegExp(
  `(?:[€£$]\\s*${PRICE_NUM_SRC}(?![.,]?\\d)|(?<![\\d.,])${PRICE_NUM_SRC}(?![.,]?\\d)\\s*(?:€|£|\\$|euros?|eur\\b|pounds?|gbp\\b|dollars?|usd\\b))(?:\\s+(?:por (?:persona|comensal|cabeza)|per person))?`,
  "giu",
);

const unitPrice = / (?:por (?:persona|comensal|cabeza)|per person)$/iu;
const minimumDiners =
  /\bm[ií]nimo(?: de| son| es de| para)? (\d+|dos|tres|cuatro|cinco|seis)(?: (?:personas?|comensales|raciones)\b|(?=$|[,.:;?!]| (?:y|para|en|de marisco)\b))/iu;
const advanceNotice =
  /\b(?:con )?(?:una?|dos|tres|cuatro|media|\d+) (?:horitas?|horas?|minutos?|d[ií]as?)(?: y media)? (?:de (?:antelaci[oó]n|aviso)|antes)\b|\b(?:an?|one|two|three|four|half an|\d+) (?:hours?|minutes?|days?)(?:['’]? (?:of )?(?:advance )?notice| in advance| ahead)\b/iu;
const noNotice =
  /\bno (?:hace falta|es necesario|hay que) (?:encargar(?:la|lo)?|avisar|reservar)(?: con antelaci[oó]n)?\b|\bno (?:advance )?notice(?: (?:is )?(?:needed|required))?\b/iu;

function euroCents(price: string) {
  const match = /^(?:€\s*([0-9.,]+)|([0-9.,]+)\s*(?:€|euros?|eur))(?= |$)/iu.exec(price);
  if (!match) return;
  const cents = Math.round(parseLocalizedEurAmount(match[1] ?? match[2]!) * 100);
  return Number.isSafeInteger(cents) ? cents : undefined;
}

const minimumRequested = /\b(?:m[ií]nimo|minimum)\b/iu;
const noticeRequested = /antelaci[oó]n|avisar|encargarl[ao]|advance|notice/iu;

function groupPriceNotes(
  goal: string,
  price: string,
  perPerson?: string,
  minimum?: string,
  notice?: string,
) {
  const people = partySize(goal)!;
  const min = minimum ? Number(minimumDiners.exec(normalizeQuoteNumbers(minimum))?.[1]) : undefined;
  const spanish = /\bpara\b/iu.test(goal);
  const clauses = [price];
  if (perPerson && ((!minimum && !minimumRequested.test(goal)) || (min && min <= people))) {
    const unit = euroCents(perPerson);
    if (unit !== undefined && Number.isSafeInteger(unit * people)) {
      const cents = unit * people;
      const total = (cents / 100).toLocaleString(spanish ? "es-ES" : "en", {
        minimumFractionDigits: cents % 100 ? 2 : 0,
      });
      if (price === perPerson || (!unitPrice.test(price) && cents === euroCents(price))) {
        clauses[0] = perPerson;
        clauses.push(spanish ? total + " € para " + people : "€" + total + " for " + people);
      }
    }
  }
  if (minimum) clauses.push(minimum.replace(/^mínimo (?:son|de|es de|para) /iu, "mínimo "));
  else if (minimumRequested.test(goal))
    clauses.push(spanish ? "no pude confirmar el mínimo" : "minimum unconfirmed");
  if (notice) {
    const lead = notice.toLowerCase();
    clauses.push(
      noNotice.test(notice) || !spanish
        ? notice
        : lead.endsWith(" de aviso")
          ? lead.replace(/^con /u, "")
          : "hay que avisar " +
            (lead.endsWith(" de antelación") && !lead.startsWith("con ") ? "con " : "") +
            lead,
    );
  } else if (noticeRequested.test(goal))
    clauses.push(spanish ? "no pude confirmar la antelación" : "advance notice unconfirmed");
  return clauses.join(", ") + ".";
}

export function confirmedInterval(lastTurn: string) {
  const sentence = lastTurn.replace(/^(?:sí|yes)(?:,\s*(?:exacto|correct))?[.!,]\s+/iu, "");
  return /^(?:(?:cita|reserva|recogida)\s+confirmada|(?:appointment|booking|pickup)\s+(?:is\s+)?confirmed)\s+(?:el\s+|on\s+)?(hoy|today|mañana|tomorrow|\d{4}-\d{2}-\d{2})\s+(?:de|from)\s+(\d{1,2}:\d{2})\s+(?:a|to)\s+(\d{1,2}:\d{2})[.!]?$/iu.exec(
    sentence,
  );
}

const ETA_TIME_RE =
  /\b(?:(?:in|en)\s+(?:\d{1,3}|un\s+par\s+de|una|dos|tres|a\s+couple\s+of|an?)\s*(?:min(?:utes?|utos?)?|hours?|horas?)|(?:ready|listo|lista|llega|delivery|entrega|pickup|recogida|table|mesa|appointment|cita|check-?in|recogerlo|recogerla)\s+(?:by|at|a\s+las|around|sobre|para\s+las|before|antes\s+de\s+las|in|en)\s+(?:\d{1,2}[:.]\d{2}(?:\s*(?:am|pm))?|\d{1,2}\s*(?:am|pm|de\s+la\s+(?:ma[nñ]ana|tarde|noche))|\d{1,3}\s*(?:min(?:utes?|utos?)?|hours?|horas?))|(?:between|entre\s+las)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?\s*(?:and|y\s+las)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?|(?:at|by|a\s+las|para\s+las|sobre\s+las)\s+(?:\d{1,2}:\d{2}(?:\s*(?:am|pm))?|\d{1,2}\s*(?:am|pm|de\s+la\s+(?:ma[nñ]ana|tarde|noche))))\b/giu;

const DATE_RE =
  /\b(?:\d{4}-\d{2}-\d{2}|(?:el\s+)?(?:lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)(?:\s+\d{1,2}(?:\s+de\s+[a-záéíóúñ]+)?)?|(?:next\s+|this\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+\d{1,2}(?:st|nd|rd|th)?)?|\d{1,2}\s+de\s+(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)|(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2}(?:st|nd|rd|th)?|pasado\s+ma[nñ]ana|ma[nñ]ana(?:\s+por\s+la\s+(?:ma[nñ]ana|tarde))?|hoy(?:\s+por\s+la\s+(?:tarde|noche))?|tomorrow(?:\s+(?:morning|afternoon|evening))?|today(?:\s+(?:afternoon|evening))?)\b/giu;

const TERMS_RE =
  /\b(?:(?:con\s+)?iva\s+incluido|vat\s+included|tax\s+included|includes?\s+(?:labor|labour|parts|vat|tax)|incluye\s+(?:mano\s+de\s+obra|iva|piezas)|sin\s+fianza|no\s+deposit|deposit\s+of\s+[^.,;]{2,40}|fianza\s+de\s+[^.,;]{2,40}|cash\s+only|solo\s+efectivo|pago\s+en\s+(?:tienda|local)|pay\s+(?:on\s+pickup|in\s+store)|free\s+cancellation|cancelaci[oó]n\s+gratuita|garant[ií]a\s+de\s+[^.,;]{2,40}|warranty\s+(?:of|for)\s+[^.,;]{2,40})\b/giu;

const ADDRESS_RE =
  /\b(?:(?:calle|c\/|avenida|avda\.?|plaza|paseo)\s+[A-ZÁÉÍÓÚÑ0-9][^.,;?!]{3,80}|\d{1,5}\s+[A-Z][a-zA-Z0-9\s]{2,40}\s+(?:Street|St\.?|Road|Rd\.?|Avenue|Ave\.?|Lane|Ln\.?))\b/gu;

const SUBSTITUTION_RE =
  /\b(?:(?:en\s+vez\s+de|en\s+lugar\s+de|cambio\s+por|sustituir\s+por|alternativa\s+(?:de\s+)?|instead\s+of|substitute\s+(?:with|for)?|swap(?:ping)?\s+for)\s+[^.,;?!]{3,90})\b/giu;

const VOICEMAIL_RE =
  /\b(?:voicemail|leave\s+(?:a\s+)?(?:your\s+)?message|after\s+the\s+(?:tone|beep)|at\s+the\s+(?:tone|beep)|mailbox\s+is\s+full|automated\s+voice\s+message|unable\s+to\s+take\s+your\s+call|not\s+available\s+right\s+now|buz[oó]n\s+de\s+voz|contestador|deje\s+su\s+mensaje|despu[eé]s\s+de\s+la\s+se[nñ]al|tras\s+la\s+se[nñ]al|no\s+podemos\s+atenderle|no\s+puede\s+atender\s+su\s+llamada|el\s+tel[eé]fono\s+m[oó]vil\s+al\s+que\s+llama|el\s+n[uú]mero\s+marcado\s+no\s+responde)\b/iu;

/** Returns true when a transcript contains carrier or handset voicemail greeting phrases. */
export function isVoicemailTranscript(text: string): boolean {
  return VOICEMAIL_RE.test(text);
}

const HOLD_OR_CHECK_RE =
  /\b(?:d[eé]jame\s+(?:comprobar|ver|mirar|revisar|consultar|preguntar)|un\s+(?:momento|momentito|segundo|segundito)|espera(?:me)?\s+(?:un|que)|voy\s+a\s+(?:comprobar|mirar|ver|revisar|consultar|preguntar)|lo\s+(?:compruebo|miro|consulto|reviso)|que\s+(?:lo\s+)?(?:miro|compruebo|apunto|consulto)|let\s+me\s+(?:check|see|look|ask|verify)|one\s+(?:moment|second|sec)|just\s+a\s+(?:moment|second|sec)|hold\s+on|hang\s+on|bear\s+with\s+me|checking\s+(?:now|availability|that)|i(?:'ll|\s+will)\s+(?:check|look|see|ask))\b/iu;

const TRAILING_CLOSING_COURTESY_QUESTION_RE =
  /^[¿?]?\s*(?:algo\s+m[aá]s|necesita[ns]?\s+algo\s+m[aá]s|te\s+ayudo\s+con\s+algo\s+m[aá]s|anything\s+else|can\s+i\s+help\s+(?:you\s+)?with\s+anything\s+else)\s*\??$/iu;

const CALLBACK_PROMISE_RE =
  /\b(?:(?:we(?:'ll|\s+will)|i(?:'ll|\s+will)|let\s+me|let\s+us)\s+(?:[^.?!]{0,60}\s+)?(?:call\s+(?:you\s+)?back|ring\s+(?:you\s+)?back|get\s+back\s+to\s+you|let\s+you\s+know)|call\s+(?:you\s+)?back\s+(?:in|once|when|later|shortly|as\s+soon|this|tomorrow)|ring\s+(?:you\s+)?back|(?:te|le|os)\s+(?:llamamos|llamo|devolvemos\s+la\s+llamada|avisamos|aviso)\b|devolver(?:emos|te|le)?\s+la\s+llamada|cuando\s+lo\s+(?:revisemos|mire|comprobemos)|en\s+cuanto\s+lo\s+(?:revisemos|mire|comprobemos)|pendiente\s+de\s+(?:revisar|confirmar|comprobar)|pending\s+(?:confirmation|check)|once\s+the\s+\w+\s+checks)\b/iu;

const DECLINE_RE =
  /\b(?:closed|cerrad[oa]s?|sold\s+out|agotad[oa]s?|out\s+of\s+stock|sin\s+stock|no\s+availability|sin\s+disponibilidad|complet[oa]s?|fully\s+booked|cannot\s+(?:complete|place|confirm|book|do|take|accept)|can't\s+(?:complete|place|confirm|book|do|take|accept)|unable\s+to\s+(?:complete|confirm|book|do)|not\s+confirmed|no\s+(?:confirmad[oa]s?|podemos|se\s+pudo\s+confirmar|tenemos\s+(?:disponibilidad|mesas?|hueco|stock|esa\s+pieza)|hacemos|aceptamos)|imposible|declined|refused|cancelled|cancelad[oa]s?|wrong\s+number|n[uú]mero\s+equivocado)\b/iu;

const PARTIAL_CAVEAT_RE =
  /\b(?:(?:pero|sin\s+embargo|aunque|salvo|excepto)\s+[^.?!]{0,80}\b(?:no\s+(?:tenemos|llega|podemos|garantizamos|est[aá]n?|hay)|agotad[oa]s?|pendiente|falta|tarda|hasta\s+la\s+semana|sin\s+stock)|(?:but|however|though|except)\s+[^.?!]{0,80}\b(?:not\s+(?:available|guaranteed|in\s+stock|confirmed)|can't\s+guarantee|cannot\s+guarantee|out\s+of\s+stock|sold\s+out|missing|pending|delayed|next\s+week|unavailable)|(?:solo\s+tenemos|only\s+have|falta\s+confirmar|still\s+waiting\s+on|parcialmente|partially))\b/iu;

const VENUE_CONFIRMATION_RE =
  /\b(?:confirmed|confirmado|confirmada|reservation\s+(?:is\s+)?booked|table\s+(?:is\s+)?booked|we(?:'ve|\s+have)\s+(?:booked|confirmed|reserved|got\s+you\s+down|placed)|we\s+have\s+you\s+(?:down|booked)|reservado|reservada|te\s+lo\s+dejo\s+(?:reservado|anotado|preparado)|apuntado|apuntada|anotado|anotada|order\s+(?:is\s+)?(?:placed|confirmed|in)|pedido\s+(?:confirmado|anotado|marchando|listo)|all\s+set|todo\s+listo|on\s+its\s+way|en\s+camino|appointment\s+is\s+(?:set|confirmed|booked)|cita\s+(?:confirmada|reservada|anotada)|ya\s+(?:est[aá]|queda|lo\s+tenemos)\s+(?:listo|lista|confirmado|confirmada|preparado|preparada|revisado|hecho)|est[aá]\s+(?:listo|lista)\s+(?:a\s+las|en|para)|estar[aá]\s+(?:listo|lista)\s+(?:a\s+las|en|para)|ready\s+(?:at|by|in)\s+|it(?:'s|\s+is)\s+ready|booked\s+for)\b/iu;

// Explicit affirmative acknowledgement of an assistant readback (NOT negated).
// Use Unicode-safe lookahead `(?![\p{L}\p{N}])` instead of `\b` so accented words like `Sí,` match.
const AFFIRMATIVE_ACK_RE =
  /^\s*(?:s[ií]|yes|yeah|yep|exacto|correcto|as[ií]\s+es|perfecto|de\s+acuerdo|vale|claro|eso\s+es|todo\s+correcto|confirmado|confirmada|hecho|that(?:'s|\s+is)\s+right|correct|exactly|confirmed|all\s+set|sounds\s+good|agreed|right|you\s+got\s+it|booked)(?![\p{L}\p{N}])/iu;

const NEGATED_ACK_RE =
  /^\s*(?:no|nope|not|perd[oó]n,?\s+no|perdona,?\s+no|espera,?\s+no|actually\s+no|sorry,?\s+no|lo\s+siento,?\s+no)(?![\p{L}\p{N}])/iu;

const NEGATIVE_REFUSAL_IN_TURN_RE =
  /\b(?:no\s+(?:es\s+correcto|podemos|est[aá]\s+confirmado|disponemos)|that(?:'s|\s+is)\s+not\s+right|cannot\s+confirm|can't\s+confirm|not\s+available|no\s+disponible)\b/iu;

const CALLBACK_DURATION_RE =
  /\b(?:in|en)\s+(?:(\d{1,2})\s*(min(?:utes?|utos?)?|hours?|horas?)|(a\s+couple\s+of|un\s+par\s+de)\s*(hours?|horas?)|(an?|una)\s*(hour|hora))\b/iu;

const CALLBACK_TOMORROW_RE = /\b(?:tomorrow|ma[nñ]ana)\b/iu;

function isBareQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.endsWith("?")) return false;
  // A turn with a declarative sentence BEFORE a trailing question (e.g. "Confirmado, son 52,50 €. ¿Algo más?")
  // is NOT a bare question.
  const withoutTrailingQ = trimmed.replace(/[¿?][^?]*\?$/u, "").trim();
  if (withoutTrailingQ.length >= 8 && /[.!;]\s*$/u.test(withoutTrailingQ)) {
    return false;
  }
  if (VENUE_CONFIRMATION_RE.test(withoutTrailingQ)) {
    return false;
  }
  return true;
}

function normalizeUtcIso(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function parseCallbackDeadline(
  text: string,
  observedAtIso: string,
  explicitDeadline?: string,
): { windowText?: string; expectedUntil?: string } {
  const baseMs = Date.parse(observedAtIso);
  const nowMs = Number.isFinite(baseMs) ? baseMs : Date.now();
  const normalizedExplicit = normalizeUtcIso(explicitDeadline);

  const dur = CALLBACK_DURATION_RE.exec(text);
  if (dur) {
    const rawWindow = collapseWhitespace(dur[0]);
    let deltaMs = DEFAULT_CALLBACK_WINDOW_MS;
    if (dur[1] && dur[2]) {
      const n = Number(dur[1]);
      const unit = dur[2].toLowerCase();
      deltaMs = unit.startsWith("min") ? n * 60_000 : n * 60 * 60_000;
    } else if (dur[3]) {
      deltaMs = 2 * 60 * 60_000;
    } else if (dur[5]) {
      deltaMs = 60 * 60_000;
    }
    return {
      windowText: rawWindow,
      expectedUntil: normalizedExplicit ?? new Date(nowMs + deltaMs).toISOString(),
    };
  }
  if (CALLBACK_TOMORROW_RE.test(text)) {
    const tomorrow = new Date(nowMs + 24 * 60 * 60_000);
    return {
      windowText: CALLBACK_TOMORROW_RE.exec(text)?.[0] ?? "tomorrow",
      expectedUntil: normalizedExplicit ?? tomorrow.toISOString(),
    };
  }
  return {
    expectedUntil: normalizedExplicit ?? new Date(nowMs + DEFAULT_CALLBACK_WINDOW_MS).toISOString(),
  };
}

function extractMatches(regex: RegExp, text: string, captureGroup = 0): string[] {
  regex.lastIndex = 0;
  const results: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const raw = (captureGroup > 0 ? match[captureGroup] : match[0]) ?? "";
    const cleaned = collapseWhitespace(raw);
    if (cleaned) results.push(cleaned);
  }
  return results;
}

function extractFactsFromTurn(
  turn: TranscriptTurn,
  sourceSessionId: string,
  pickupRequired: boolean,
  pickupContext: boolean,
  groupEnquiry: boolean,
  previousPrice: string | undefined,
  goal: string,
): Array<{ field: SpeakerAttributedFactField; value: string }> {
  const found: Array<{ field: SpeakerAttributedFactField; value: string }> = [];
  const pushAll = (field: SpeakerAttributedFactField, values: string[]) => {
    for (const value of values) {
      found.push({ field, value: truncateChars(value, 360) });
    }
  };

  pushAll("confirmation_ref", jobTickets(turn.text));
  pushAll("confirmation_ref", extractMatches(CONFIRMATION_REF_RE, turn.text, 1));
  pushAll("part_number", extractMatches(PART_NUMBER_RE, turn.text, 1));
  const statement = groupEnquiry
    ? turn.text.replace(
        /,\s+(?=(?:son|ser[ií]an|cuesta|sino|en realidad|no|m[ií]nimo)\b)|\s+(?:y|and) (?=no\b)/giu,
        ". ",
      )
    : turn.text;
  const affirmativeClauses = statement
    .split(/(?<=[.!?;])\s+|,\s+(?=(?:we|te|le|pero|but)\b)/iu)
    .filter(
      (text) =>
        !/\b(?:not|never|isn['’]t|won['’]t|unknown|maybe|might|could|sin confirmar|no (?![,.])|quizás|pendiente)\b/iu.test(
          text,
        ),
    );
  const prices = affirmativeClauses.filter(
    (text) =>
      !/\b(?:deposit|depósito|anticipo|señal|fee|recargo|tip|propina|discount|descuento|paid|pagado|tax alone)\b/iu.test(
        text,
      ),
  );
  for (const clause of prices) {
    const text = groupEnquiry ? normalizeQuoteNumbers(clause) : clause;
    if (groupEnquiry && /\b(?:cien(?:to)?|mil|\w+cient[ao]s)\b/u.test(normalizeFactValue(clause)))
      continue;
    let quoted = text;
    if (
      groupEnquiry &&
      turn.speaker === "venue" &&
      previousPrice &&
      euroCents(previousPrice) !== undefined &&
      !/[€£$]|\b(?:eur|euros?|dollars?|pounds?|gbp|usd)\b/iu.test(text)
    ) {
      // Speech recognition can render "veinticuatro con cincuenta" as 24,50.
      const amount = /\b(\d+[,.]\d{2}) por (?:persona|comensal|cabeza)(?=\s*[,.;!]|$)/u.exec(text);
      if (amount) {
        const subject = text
          .slice(0, amount.index)
          .trim()
          .replace(/^(?:perdona|perdon|disculpa|en realidad|no),?\s+/u, "")
          .replace(/(?:^| )(?:son|serian|cuesta|sale a)$/u, "")
          .replace(/^(?:la|el|las|los) /u, "");
        const requested = " " + normalizeFactValue(goal).replace(/[^\p{L}]+/gu, " ") + " ";
        if (
          !subject ||
          requested.includes(" " + subject + " ") ||
          (/^de \p{L}+$/u.test(subject) &&
            /estaba mirando/iu.test(turn.text) &&
            !requested.includes(" de "))
        ) {
          quoted =
            text.slice(0, amount.index) +
            amount[0].replace(" por ", " euros por ") +
            text.slice(amount.index + amount[0].length);
        }
      }
    }
    pushAll("price", extractMatches(PRICE_RE, quoted, 0));
  }
  if (groupEnquiry && turn.speaker === "venue") {
    for (const sentence of statement.split(/(?<=[.!?;])\s+|¿|,\s+|\s+(?:pero|but)\s+/iu)) {
      if (/\?|quiz[aá]s|puede que|no s[eé]|sin confirmar/iu.test(sentence)) continue;
      const negative = noNotice.exec(sentence);
      if (negative) pushAll("terms", [negative[0]]);
      else if (!/\bno\b/iu.test(sentence)) {
        for (const pattern of [minimumDiners, advanceNotice]) {
          const term = pattern.exec(sentence.trim());
          if (term) pushAll("terms", [term[0]]);
        }
      }
    }
  }
  // Keep the venue's words, including minutes. A change of shop hours alone
  // is not a pickup window, even if it follows a question about collection.
  if (pickupRequired && turn.speaker === "venue") {
    const hours =
      "(?:una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|(?:[01]?[0-9]|2[0-3])(?::[0-5][0-9])?)";
    const clock = hours + "(?: y (?:cuarto|media)| menos cuarto)?";
    const interval = new RegExp(
      "\\bentre las " + clock + " y las " + clock + "\\b(?!:| (?:y|menos)\\b)",
      "iu",
    );
    let pickupOffered = false;
    for (const clause of affirmativeClauses) {
      const offer = /\b(?:puedes? pasar|pod[eé]is pasar|recogida|recoger\w*|retirar\w*)\b/iu.exec(
        clause,
      );
      const window = interval.exec(clause);
      const continuation = pickupOffered && /\b(?:así que|entonces|o sea)\b/iu.test(clause);
      pickupOffered = !!offer && /\ba partir de las\b/iu.test(clause);
      if (
        !window ||
        /[¿?]|\b(?:mecánico|pago|factura|reparto|quizá|puede que)\b/iu.test(clause) ||
        CALLBACK_PROMISE_RE.test(clause)
      )
        continue;
      const before = clause.slice(0, window.index).trim();
      if (
        (!before && /^[.! ]*$/u.test(clause.slice(window.index + window[0].length))) ||
        /\b(?:puedes? pasar|pod[eé]is pasar|recogida(?: es| sería)?|recoger\w*|retirar\w*)$/iu.test(
          before,
        ) ||
        ((continuation || pickupOffered) &&
          /(?:así que|entonces|o sea),?\s*(?:(?:tendría que )?ser|sería|mejor)?$/iu.test(before))
      ) {
        pushAll("eta_or_time", [window[0]]);
      }
    }
  }
  // "We'll call you back in two hours" is a watchdog deadline, not pickup.
  const schedule = affirmativeClauses.filter(
    (sentence) =>
      !CALLBACK_PROMISE_RE.test(sentence) &&
      !/\b(?:open|opens|close|closed|closes|cerrad[oa]s?|abrimos|cerramos|horario|opening hours|closing time)\b/iu.test(
        sentence,
      ),
  );
  for (const sentence of schedule) {
    const interval = confirmedInterval(sentence);
    if (pickupRequired) {
      const pickup =
        /\b(?:ready|pickup|pick up|collect|recogida|recoger\w*|list[oa]s?|estar[ií]a|mejor el)\b/iu.test(
          sentence,
        );
      const correction =
        pickupContext &&
        /^(?:correction[,:]? |perdón[,:]? |actually[,:]? )?(?:at|a las|by) \d{1,2}:\d{2}[.!]?$/iu.test(
          sentence,
        );
      const readback =
        turn.speaker === "assistant" && /\b(?:reservado|confirmado)\b/iu.test(sentence);
      if (
        (!pickup && !correction && !readback) ||
        /\b(?:payment|pago|mechanic|mecánico|doctor|transfer|invoice|factura)\b/iu.test(sentence)
      )
        continue;
    }
    pushAll(
      "eta_or_time",
      interval ? [interval[2] + " – " + interval[3]] : extractMatches(ETA_TIME_RE, sentence, 0),
    );
    pushAll("date", extractMatches(DATE_RE, sentence, 0));
  }
  pushAll("terms", extractMatches(TERMS_RE, turn.text, 0));
  pushAll("address", extractMatches(ADDRESS_RE, turn.text, 0));
  pushAll("substitution", extractMatches(SUBSTITUTION_RE, turn.text, 0));

  if (turn.speaker === "venue") {
    const cbMatch = CALLBACK_PROMISE_RE.exec(turn.text);
    if (cbMatch) {
      found.push({
        field: "callback_promise",
        value: truncateChars(collapseWhitespace(turn.text), 360),
      });
    }
    const decMatch = DECLINE_RE.exec(turn.text.replace(GENERAL_CLOSURE, ""));
    if (decMatch && !PARTIAL_CAVEAT_RE.test(turn.text)) {
      found.push({
        field: "decline_reason",
        value: truncateChars(collapseWhitespace(turn.text), 360),
      });
    }
  }

  void sourceSessionId;
  return found;
}

function isVenueAffirmingPreviousReadback(turn: TranscriptTurn): boolean {
  if (turn.speaker !== "venue") return false;
  if (NEGATED_ACK_RE.test(turn.text)) return false;
  if (NEGATIVE_REFUSAL_IN_TURN_RE.test(turn.text)) return false;
  if (DECLINE_RE.test(turn.text) && !PARTIAL_CAVEAT_RE.test(turn.text)) return false;
  if (CALLBACK_PROMISE_RE.test(turn.text)) return false;
  // Never treat hold/check replies ("Vale, déjame comprobar", "Sí, un momento", "Yes, let me check")
  // as confirmation of an assistant readback or proposal.
  if (HOLD_OR_CHECK_RE.test(turn.text)) return false;
  // Reject bare or substantive questions ("Sí, ¿a nombre de quién?", "Yes, what name?").
  // Allow only a confirmed declarative statement followed by a pure closing courtesy question ("¿Algo más?").
  if (/[¿?]/u.test(turn.text)) {
    if (isBareQuestion(turn.text)) return false;
    const firstQIdx = turn.text.search(/[¿?]/u);
    const beforeQ = firstQIdx >= 0 ? turn.text.slice(0, firstQIdx).trim() : "";
    const questionPart = firstQIdx >= 0 ? turn.text.slice(firstQIdx).trim() : turn.text;
    if (!TRAILING_CLOSING_COURTESY_QUESTION_RE.test(questionPart)) return false;
    return AFFIRMATIVE_ACK_RE.test(beforeQ) || VENUE_CONFIRMATION_RE.test(beforeQ);
  }
  return AFFIRMATIVE_ACK_RE.test(turn.text) || VENUE_CONFIRMATION_RE.test(turn.text);
}

/** Converts `EventEnvelope[]` to chronological speaker-attributed turns. */
export function extractTranscriptTurns(
  events: readonly EventEnvelope[],
  fallbackObservedAt: string,
): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  for (const event of events) {
    if (event.type !== "UserTurnFinal" && event.type !== "AssistantTurnFinal") continue;
    const text = collapseWhitespace(event.payload.text);
    if (!text) continue;
    turns.push({
      speaker: event.type === "UserTurnFinal" ? "venue" : "assistant",
      text,
      turnIndex: turns.length,
      observedAt: event.createdAt || fallbackObservedAt,
    });
  }
  return turns;
}

/**
 * Rigorous speaker-attributed phone outcome extractor:
 * 1. Venue evidence required: accepted terms & `confirmed` require venue turns (or assistant
 *    readback explicitly affirmed in a subsequent venue turn). Assistant-only turns NEVER confirm.
 * 2. Corrections win: chronologically last venue-confirmed value supersedes earlier quotes.
 * 3. Rich classification: `confirmed | partial | pending_callback | uncertain | declined |
 *    unanswered | escalated | failed`.
 * 4. Natural readback summary & safe memory gate with provenance.
 */
export function extractSpeakerAttributedOutcome(
  events: readonly EventEnvelope[],
  connected: boolean,
  context: PhoneOutcomeExtractionContext,
): PhoneOutcomeExtraction {
  const observedAt = context.observedAt ?? new Date().toISOString();
  const sessionTag = context.phoneSessionId ?? context.errandId;
  const turns = extractTranscriptTurns(events, observedAt);

  const requested = requestedAnswers(context.goal);
  const appointment = requested.includes("date");
  const groupEnquiry = isPriceEnquiry(context.goal);
  const transactional = !groupEnquiry && TRANSACTION_GOAL.test(context.goal);
  const knownCodes = new Set([
    ...context.goal.toLowerCase().split(/[^a-z0-9-]+/u),
    ...jobTickets(context.goal),
  ]);
  const facts: SpeakerAttributedFact[] = [];
  const lastAcceptedValueByField = new Map<SpeakerAttributedFactField, string>();
  let pendingAssistantReadbackIndices: number[] = [];

  let isVoicemail = false;
  let mentionedTicket = false;
  let lastVenueConfirmationTurn = -1;
  let lastVenueDeclineTurn = -1;
  let lastVenueCallbackTurn = -1;
  let lastVenuePartialTurn = -1;
  let venueAffirmedReadbackTurn = -1;
  let latestCallbackText: string | undefined;
  let latestDeclineText: string | undefined;
  let latestPartialText: string | undefined;

  for (const turn of turns) {
    const prior = turns[turn.turnIndex - 1];
    const rawFacts = extractFactsFromTurn(
      turn,
      sessionTag,
      !appointment && requested.includes("etaOrTime"),
      lastAcceptedValueByField.has("eta_or_time") ||
        Boolean(context.previousTerms?.etaOrTime) ||
        Boolean(
          prior?.speaker === "assistant" && requestedAnswers(prior.text).includes("etaOrTime"),
        ),
      groupEnquiry,
      lastAcceptedValueByField.get("price"),
      context.goal,
    );

    if (appointment) {
      for (let i = rawFacts.length - 1; i >= 0; i--) {
        if (["date", "eta_or_time", "confirmation_ref"].includes(rawFacts[i]!.field))
          rawFacts.splice(i, 1);
      }
      rawFacts.push(...appointmentUpdate(appointmentFragment(turns, turn)));
    }

    if (turn.speaker === "assistant") {
      // Assistant proposals start unconfirmed (`acceptedByVenue: false`); only a subsequent
      // affirmative venue turn can promote them.
      pendingAssistantReadbackIndices = [];
      for (const item of rawFacts) {
        const factIndex = facts.length;
        facts.push({
          field: item.field,
          value: item.value,
          speaker: "assistant",
          turnIndex: turn.turnIndex,
          acceptedByVenue: false,
          acceptedByAssistant: true,
          provenance: {
            sourceKind: "inference",
            sourceId: `${sessionTag}:turn:${turn.turnIndex}`,
            sourceLabel: "assistant_turn",
            observedAt: turn.observedAt,
            confidence: 0.4,
          },
        });
        pendingAssistantReadbackIndices.push(factIndex);
      }
      continue;
    }

    // Venue turn (`UserTurnFinal`).
    if (VOICEMAIL_RE.test(turn.text)) {
      isVoicemail = true;
    }

    if (
      groupEnquiry &&
      /\bno (?:son|eran|cuesta|serian) (?:€\s*\d+|\d+(?:[.,]\d+)?\s*(?:€|euros?\b|eur\b|por persona\b))/u.test(
        normalizeQuoteNumbers(turn.text),
      )
    ) {
      for (const [idx, fact] of facts.entries()) {
        if (fact.field === "price" && fact.acceptedByVenue)
          facts[idx] = { ...fact, acceptedByVenue: false };
      }
      lastAcceptedValueByField.delete("price");
    }
    const turnAffirmsReadback =
      pendingAssistantReadbackIndices.length > 0 && isVenueAffirmingPreviousReadback(turn);

    // Promote pending assistant readback facts ONLY when this venue turn explicitly affirms them
    // AND does not immediately override the same field with a corrected value in the same turn.
    const venueFieldsInThisTurn = new Set(rawFacts.map((item) => item.field));
    if (turnAffirmsReadback) {
      if (!transactional) venueAffirmedReadbackTurn = turn.turnIndex;
      for (const idx of pendingAssistantReadbackIndices) {
        const existing = facts[idx]!;
        if (
          groupEnquiry &&
          existing.field === "price" &&
          (lastAcceptedValueByField.has("price") ||
            !/^(?:s[ií]|eso es|correcto|exact[oa]|as[ií] es|efectivamente|yes|correct|exactly)(?:[.! ,]|$)/iu.test(
              turn.text,
            ))
        )
          continue;
        if (venueFieldsInThisTurn.has(existing.field)) {
          // Venue is supplying a corrected value for this field in the same turn.
          continue;
        }
        const prevNorm = lastAcceptedValueByField.get(existing.field);
        const nextNorm = normalizeFactValue(existing.value);
        const supersedes = prevNorm !== undefined && prevNorm !== nextNorm;
        facts[idx] = {
          ...existing,
          acceptedByVenue: true,
          ...(supersedes ? { supersedesPrevious: true } : {}),
          provenance: {
            sourceKind: "external_claim",
            sourceId: `${sessionTag}:turn:${turn.turnIndex}`,
            sourceLabel: "venue_confirmed_assistant_readback",
            observedAt: turn.observedAt,
            verifiedBy: [`assistant_turn:${existing.turnIndex}`, `venue_turn:${turn.turnIndex}`],
            confidence: 0.9,
          },
        };
        lastAcceptedValueByField.set(existing.field, nextNorm);
      }
    }
    pendingAssistantReadbackIndices = [];

    if (rawFacts.some((f) => f.field === "confirmation_ref")) mentionedTicket = true;
    const bareQuestion = isBareQuestion(turn.text);
    const hasCallbackPromise = CALLBACK_PROMISE_RE.test(turn.text);
    const hasPartialCaveat = PARTIAL_CAVEAT_RE.test(turn.text);
    const hasDecline = DECLINE_RE.test(turn.text.replace(GENERAL_CLOSURE, "")) && !hasPartialCaveat;
    const hasHoldOrCheck = HOLD_OR_CHECK_RE.test(turn.text);
    const hasExplicitConfirmation =
      !bareQuestion &&
      !hasDecline &&
      !hasHoldOrCheck &&
      !/\b(?:not|never|isn['’]t|won['’]t|no está|no estará|sin confirmar)\b/iu.test(turn.text) &&
      (transactional ? acceptedTransaction(turn.text) : VENUE_CONFIRMATION_RE.test(turn.text));

    // Record venue-spoken facts. Even if the venue ends with "¿le parece bien?", a venue-stated
    // price/ETA/date/partNumber/ref is still a venue claim (not assistant-invented).
    const allowVenueFacts =
      !bareQuestion ||
      rawFacts.some(
        (f) =>
          f.field === "price" ||
          f.field === "eta_or_time" ||
          f.field === "confirmation_ref" ||
          f.field === "part_number",
      );
    if (allowVenueFacts) {
      for (const item of rawFacts) {
        // A caller repeating the owner's ticket identifies the job; it is not
        // a new confirmation code and must not replace one given earlier.
        if (item.field === "confirmation_ref" && knownCodes.has(item.value.toLowerCase())) continue;
        if (
          requested.length &&
          (bareQuestion || hasHoldOrCheck) &&
          ["price", "eta_or_time", "date", "confirmation_ref", "part_number"].includes(item.field)
        )
          continue;
        const prevNorm = lastAcceptedValueByField.get(item.field);
        const nextNorm = normalizeFactValue(item.value);
        const supersedes = prevNorm !== undefined && prevNorm !== nextNorm;
        facts.push({
          field: item.field,
          value: item.value,
          speaker: "venue",
          turnIndex: turn.turnIndex,
          ...(supersedes ? { supersedesPrevious: true } : {}),
          acceptedByVenue: true,
          provenance: {
            sourceKind: "external_claim",
            sourceId: `${sessionTag}:turn:${turn.turnIndex}`,
            sourceLabel: "venue_turn",
            observedAt: turn.observedAt,
            verifiedBy: [`venue_turn:${turn.turnIndex}`],
            confidence: 0.95,
          },
        });
        lastAcceptedValueByField.set(item.field, nextNorm);
      }
    }

    if (hasCallbackPromise) {
      lastVenueCallbackTurn = turn.turnIndex;
      latestCallbackText = turn.text;
    }
    if (hasDecline) {
      lastVenueDeclineTurn = turn.turnIndex;
      latestDeclineText = turn.text;
    }
    if (hasPartialCaveat) {
      lastVenuePartialTurn = turn.turnIndex;
      latestPartialText = turn.text;
    }
    if (hasExplicitConfirmation) {
      lastVenueConfirmationTurn = turn.turnIndex;
    }
  }

  // Resolve latest venue-accepted value for every field (Rule 2: corrections win!).
  const latestAccepted = (field: SpeakerAttributedFactField): SpeakerAttributedFact | undefined => {
    for (let i = facts.length - 1; i >= 0; i -= 1) {
      const fact = facts[i]!;
      if (fact.field === field && fact.acceptedByVenue) {
        return fact;
      }
    }
    return undefined;
  };

  const confirmationRefFact = latestAccepted("confirmation_ref");
  const etaFact = latestAccepted("eta_or_time");
  const dateFact = latestAccepted("date");
  const priceFact = latestAccepted("price");
  const perPerson = groupEnquiry
    ? facts.findLast((f) => f.field === "price" && f.acceptedByVenue && unitPrice.test(f.value))
        ?.value
    : undefined;
  const termsFact = latestAccepted("terms");
  const lastCondition = (pattern: RegExp) =>
    groupEnquiry
      ? facts.findLast(
          (f) =>
            f.field === "terms" &&
            f.acceptedByVenue &&
            f.speaker === "venue" &&
            pattern.test(f.value),
        )?.value
      : undefined;
  const minimum = lastCondition(minimumDiners);
  const notice = lastCondition(new RegExp(advanceNotice.source + "|" + noNotice.source, "iu"));
  const terms = [...new Set([minimum, notice, termsFact?.value].filter(Boolean))].join(" · ");
  const addressFact = latestAccepted("address");
  const partNumberFact = latestAccepted("part_number");
  const substitutionFact = latestAccepted("substitution");
  const declineFact = latestAccepted("decline_reason");

  const venueAcceptedFacts = facts.filter((f) => f.acceptedByVenue);
  const venueConcreteTermsCount = venueAcceptedFacts.filter(
    (f) => f.field !== "callback_promise" && f.field !== "decline_reason",
  ).length;

  const answers = {
    date: dateFact?.value,
    price: priceFact?.value,
    etaOrTime: etaFact?.value,
    confirmationReference: confirmationRefFact?.value,
    partNumber: partNumberFact?.value,
  };
  const missing = requested
    .filter((key) => !answers[key] && !context.previousTerms?.[key])
    .map((key) =>
      appointment && key === "etaOrTime"
        ? "appointment time"
        : appointment && key === "confirmationReference"
          ? "confirmation code"
          : answerLabels[key],
    );
  const suppliedAnswer = requested.some((key) => answers[key]);
  const lastPositiveVenueTurn = Math.max(lastVenueConfirmationTurn, venueAffirmedReadbackTurn);
  const hasVenueConfirmation =
    lastPositiveVenueTurn >= 0 ||
    (confirmationRefFact !== undefined &&
      requested.includes("confirmationReference") &&
      lastVenueDeclineTurn < confirmationRefFact.turnIndex &&
      lastVenueCallbackTurn < confirmationRefFact.turnIndex) ||
    // A venue callback / update turn delivering concrete price + time/ready details without
    // declining or promising yet another callback counts as confirmed terms.
    (requested.length > 0 &&
      priceFact !== undefined &&
      (etaFact !== undefined || dateFact !== undefined) &&
      lastVenueDeclineTurn < Math.max(priceFact.turnIndex, etaFact?.turnIndex ?? -1) &&
      lastVenueCallbackTurn < Math.max(priceFact.turnIndex, etaFact?.turnIndex ?? -1));

  const review = context.review;
  const evidence = review && turns[review.evidence];
  const verdict =
    review === undefined
      ? undefined
      : !review || !evidence || (evidence.speaker !== "venue" && review.verdict !== "possible")
        ? "unverified"
        : review.verdict;
  const commitmentRisk = verdict === "outside" || verdict === "possible";
  // Rule 3: Rich classification.
  const classification: PhoneErrandOutcomeClassification =
    ((): PhoneErrandOutcomeClassification => {
      if (turns.length === 0) return connected ? "failed" : "unanswered";
      if (isVoicemail) {
        return "unanswered";
      }
      if (commitmentRisk) return "uncertain";
      if (verdict === "agreed") return missing.length ? "partial" : "confirmed";
      if (verdict === "changed") return "escalated";
      if (
        context.escalated &&
        !hasVenueConfirmation &&
        lastVenueDeclineTurn === -1 &&
        lastVenueCallbackTurn === -1
      ) {
        return "escalated";
      }
      if (
        lastVenueCallbackTurn >= 0 &&
        lastVenueCallbackTurn >= lastPositiveVenueTurn &&
        lastVenueCallbackTurn >= lastVenueDeclineTurn
      ) {
        return "pending_callback";
      }
      if (
        lastVenueDeclineTurn >= 0 &&
        lastVenueDeclineTurn > lastPositiveVenueTurn &&
        lastVenuePartialTurn < lastVenueDeclineTurn
      ) {
        return "declined";
      }
      if (
        missing.length &&
        (context.isCallback || suppliedAnswer || hasVenueConfirmation || mentionedTicket)
      ) {
        return "pending_callback";
      }
      if (
        lastVenuePartialTurn >= 0 &&
        (hasVenueConfirmation || venueConcreteTermsCount > 0) &&
        lastPositiveVenueTurn <= lastVenuePartialTurn
      ) {
        return "partial";
      }
      if (
        groupEnquiry &&
        priceFact &&
        ((!notice && noticeRequested.test(context.goal)) ||
          (!minimum && minimumRequested.test(context.goal)))
      )
        return "partial";
      if (
        verdict === "open" ||
        verdict === "unverified" ||
        (verdict === "answered" && transactional)
      )
        return "uncertain";
      if (verdict === "answered" && !missing.length) return "confirmed";
      // Answering an information request is not authority to infer an order.
      const informationOnly = !transactional;
      if (
        lastPositiveVenueTurn >= 0 ||
        (informationOnly && (hasVenueConfirmation || (suppliedAnswer && !missing.length)))
      ) {
        return "confirmed";
      }
      if (context.isCallback) return "pending_callback";
      return "uncertain";
    })();

  const risk = classification === "uncertain" && (commitmentRisk || verdict === "unverified");
  const errandState: PhoneErrandState = (() => {
    switch (classification) {
      case "confirmed":
        return "confirmed";
      case "partial":
        return "partial";
      case "pending_callback":
        return "awaiting_venue_callback";
      case "declined":
        return "declined";
      case "unanswered":
        return "unanswered";
      case "escalated":
        return "awaiting_owner_input";
      case "uncertain":
        return "uncertain";
      case "failed":
        return "failed";
    }
  })();

  const callbackTiming =
    classification === "pending_callback"
      ? parseCallbackDeadline(latestCallbackText ?? "", observedAt, context.callbackDeadlineAt)
      : {};

  // Rule 4: Concise natural readback summary built strictly from venue-accepted facts.
  const summaryParts: string[] = [];
  if (confirmationRefFact) summaryParts.push(`ref ${confirmationRefFact.value}`);
  if (dateFact) summaryParts.push(dateFact.value);
  if (etaFact) summaryParts.push(etaFact.value);
  if (priceFact)
    summaryParts.push(
      groupEnquiry || unitPrice.test(priceFact.value)
        ? priceFact.value
        : "total " + priceFact.value,
    );
  if (partNumberFact) summaryParts.push(`part ${partNumberFact.value}`);
  if (substitutionFact) summaryParts.push(substitutionFact.value);
  if (terms) summaryParts.push(terms);
  const acceptedTermsSummary =
    summaryParts.length > 0 ? truncateChars(summaryParts.join(" · "), 560) : undefined;

  let openQuestion: string | undefined;
  if (classification === "pending_callback") {
    openQuestion = missing.length
      ? `Awaiting ${missing.join(" and ")} from ${context.venueName}`
      : callbackTiming.windowText
        ? `Awaiting callback from ${context.venueName} (${callbackTiming.windowText})`
        : `Awaiting callback from ${context.venueName} regarding: ${context.goal}`;
  } else if (classification === "escalated") {
    openQuestion = context.lastEscalationQuestion ?? "Owner decision needed to complete errand";
  } else if (classification === "partial") {
    openQuestion = latestPartialText
      ? truncateChars(`Partial confirmation — still open: ${latestPartialText}`, 560)
      : `Partial confirmation from ${context.venueName}; review remaining details`;
  } else if (classification === "uncertain") {
    openQuestion = `Call with ${context.venueName} ended without clear venue confirmation — verify status before retrying or repeating any order`;
  }

  if (verdict === "agreed" && missing.length)
    openQuestion = "Action agreed, still missing " + missing.join(" and ");
  if (risk || verdict === "changed")
    openQuestion =
      verdict === "outside"
        ? "The venue believes a commitment was made outside your instructions. Check before taking further action."
        : verdict === "changed"
          ? (context.lastEscalationQuestion ??
            "New terms require your decision. No agreement confirmed.")
          : "A commitment cannot be ruled out. Verify with the venue before repeating the errand.";

  // Follow-up routing for `00 System/Now.md`.
  let followupNeeded = false;
  let followupSection: NowFollowupSection | undefined;
  let followupEntry: string | undefined;

  if (classification === "pending_callback") {
    followupNeeded = true;
    followupSection = "Waiting";
    followupEntry = [
      context.venueName,
      context.goal,
      callbackTiming.windowText
        ? `awaiting venue callback (${callbackTiming.windowText})`
        : "awaiting venue callback",
      missing.length ? `still needed: ${missing.join(" and ")}` : undefined,
      acceptedTermsSummary,
    ]
      .filter(Boolean)
      .join(" · ");
  } else if (
    classification === "unanswered" ||
    classification === "escalated" ||
    classification === "declined" ||
    classification === "uncertain" ||
    classification === "failed" ||
    classification === "partial"
  ) {
    followupNeeded = true;
    followupSection = "Needs review";
    const reasonLabel =
      classification === "unanswered"
        ? isVoicemail
          ? "Reached voicemail"
          : "Call went unanswered"
        : classification === "escalated"
          ? `Escalated mid-call (${context.lastEscalationQuestion ?? "owner input needed"})`
          : classification === "partial"
            ? `Partially confirmed (${acceptedTermsSummary ?? "review pending details"})`
            : "Call could not be confirmed";
    followupEntry = `${context.venueName}: ${reasonLabel} — goal: ${context.goal}`;
  } else if (
    classification === "confirmed" &&
    Boolean(etaFact || dateFact || context.preferredTime)
  ) {
    followupNeeded = true;
    followupSection = "Waiting";
    followupEntry = [
      context.venueName,
      context.goal,
      confirmationRefFact ? `ref ${confirmationRefFact.value}` : undefined,
      dateFact ? `date: ${dateFact.value}` : undefined,
      etaFact ? `ETA/time: ${etaFact.value}` : undefined,
      priceFact ? `price: ${priceFact.value}` : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
  }

  const notesParts: string[] = [];
  if (
    risk ||
    verdict === "changed" ||
    verdict === "agreed" ||
    (verdict === "answered" && !groupEnquiry)
  ) {
    if (risk || verdict === "changed") notesParts.push(openQuestion!);
    if (verdict === "agreed") notesParts.push("The venue confirmed the requested action.");
    if (verdict === "answered" && !groupEnquiry) {
      for (const turn of turns)
        if (turn.speaker === "venue" && turn !== evidence) notesParts.push("Venue: " + turn.text);
    }
    if (verdict === "answered") notesParts.push("Information only. No new commitment.");
    if (verdict === "unverified") {
      const lastVenue = turns.findLast((t) => t.speaker === "venue");
      if (lastVenue) notesParts.push("Last venue statement: " + lastVenue.text);
    }
    if (evidence && verdict !== "unverified") {
      const prior = turns[evidence.turnIndex - 1];
      if (prior?.speaker === "assistant" && verdict !== "answered" && verdict !== "changed")
        notesParts.push("Assistant: " + prior.text);
      notesParts.push((evidence.speaker === "venue" ? "Venue: " : "Assistant: ") + evidence.text);
    }
    if (groupEnquiry && priceFact)
      notesParts.push(groupPriceNotes(context.goal, priceFact.value, perPerson, minimum, notice));
  } else if (
    groupEnquiry &&
    (classification === "confirmed" || classification === "partial") &&
    priceFact
  ) {
    notesParts.push(groupPriceNotes(context.goal, priceFact.value, perPerson, minimum, notice));
  } else if (classification === "failed") {
    notesParts.push(
      "The call connected, but there was no usable transcript to confirm the result.",
    );
  } else if (classification === "unanswered") {
    notesParts.push(
      isVoicemail
        ? "Reached voicemail; no live confirmation."
        : "The call did not connect or went unanswered.",
    );
  } else if (classification === "escalated" && context.lastEscalationQuestion) {
    notesParts.push(`Pending owner decision: ${context.lastEscalationQuestion}`);
  } else if (classification === "pending_callback" && latestCallbackText) {
    notesParts.push(truncateChars(`Venue promised callback: ${latestCallbackText}`, 320));
  } else if (classification === "declined" && latestDeclineText) {
    notesParts.push(truncateChars(`Venue declined: ${latestDeclineText}`, 320));
  } else if (turns.length > 0) {
    const tail = turns
      .slice(-3)
      .map((t) => `${t.speaker === "venue" ? "Venue" : "Assistant"}: ${t.text}`)
      .join(" | ");
    notesParts.push(truncateChars(tail, 320));
  } else {
    notesParts.push("Call finished.");
  }

  // Rule 5: Safe memory gate — ONLY when confirmed with genuine venue evidence!
  let learnedMemory: string | undefined;
  let learnedMemoryProvenance: ProvenanceRecord | undefined;
  if (
    classification === "confirmed" &&
    (lastPositiveVenueTurn >= 0 || venueAcceptedFacts.length > 0)
  ) {
    const factParts = [`Venue "${context.venueName}" phone number is ${context.phoneNumber}.`];
    if (context.theUsual) {
      factParts.push(`Usual order at ${context.venueName}: ${context.theUsual}.`);
    } else if (context.orderOrDetails && context.orderOrDetails !== context.goal) {
      factParts.push(`Details for ${context.venueName}: ${context.orderOrDetails}.`);
    }
    if (context.openingHours) {
      factParts.push(`Opening hours: ${context.openingHours}.`);
    }
    learnedMemory = factParts.join(" ");
    learnedMemoryProvenance = {
      sourceKind: "external_claim",
      sourceId: `${sessionTag}:confirmed`,
      sourceLabel: "venue_confirmed_errand",
      observedAt,
      verifiedBy: [
        ...new Set(
          venueAcceptedFacts
            .map((f) => `venue_turn:${f.turnIndex}`)
            .concat(lastPositiveVenueTurn >= 0 ? [`venue_turn:${lastPositiveVenueTurn}`] : []),
        ),
      ].slice(0, 8),
      confidence: 0.9,
    };
  }

  const acceptedTerms: PhoneErrandAcceptedTerms = {
    ...(confirmationRefFact ? { confirmationReference: confirmationRefFact.value } : {}),
    ...(etaFact ? { etaOrTime: etaFact.value } : {}),
    ...(dateFact ? { date: dateFact.value } : {}),
    ...(priceFact ? { price: priceFact.value } : {}),
    ...(terms ? { terms } : {}),
    ...(addressFact ? { address: addressFact.value } : {}),
    ...(partNumberFact ? { partNumber: partNumberFact.value } : {}),
    ...(substitutionFact ? { substitution: substitutionFact.value } : {}),
    ...(acceptedTermsSummary ? { summary: acceptedTermsSummary } : {}),
    ...(venueAcceptedFacts.length > 0 ? { facts: venueAcceptedFacts.slice(-64) } : {}),
  };

  return {
    classification,
    commitmentEvidence:
      classification !== "unanswered" &&
      verdict !== "changed" &&
      (risk || verdict === "agreed" || lastPositiveVenueTurn >= 0),
    errandState,
    missingAnswers: missing,
    facts,
    acceptedTerms,
    ...(confirmationRefFact ? { confirmationReference: confirmationRefFact.value } : {}),
    ...(etaFact ? { etaOrTime: etaFact.value } : {}),
    ...(dateFact ? { date: dateFact.value } : {}),
    ...(priceFact ? { price: priceFact.value } : {}),
    ...(terms ? { terms } : {}),
    ...(addressFact ? { address: addressFact.value } : {}),
    ...(partNumberFact ? { partNumber: partNumberFact.value } : {}),
    ...(substitutionFact ? { substitution: substitutionFact.value } : {}),
    ...(declineFact ? { declineReason: declineFact.value } : {}),
    ...(callbackTiming.windowText ? { callbackWindowText: callbackTiming.windowText } : {}),
    ...(callbackTiming.expectedUntil
      ? { callbackExpectedUntil: callbackTiming.expectedUntil }
      : {}),
    ...(acceptedTermsSummary ? { acceptedTermsSummary } : {}),
    ...(openQuestion ? { openQuestion } : {}),
    notes: notesParts.join(" "),
    followupNeeded,
    ...(followupSection ? { followupSection } : {}),
    ...(followupEntry ? { followupEntry } : {}),
    ...(learnedMemory ? { learnedMemory } : {}),
    ...(learnedMemoryProvenance ? { learnedMemoryProvenance } : {}),
    isVoicemail,
    hasVenueEvidence: lastPositiveVenueTurn >= 0 || venueAcceptedFacts.length > 0,
  };
}

/**
 * Merges newly extracted venue-confirmed facts from a callback or follow-up call into an
 * errand's existing accepted terms (newer venue-confirmed values supersede earlier ones).
 */
export function mergeAcceptedTerms(
  existing: PhoneErrandAcceptedTerms | null | undefined,
  incoming: PhoneOutcomeExtraction,
): PhoneErrandAcceptedTerms {
  const prevFacts = existing?.facts ?? [];
  const nextFacts = incoming.acceptedTerms.facts ?? [];
  const mergedFacts = [...prevFacts, ...nextFacts].slice(-64);

  const merged: PhoneErrandAcceptedTerms = {
    ...(existing?.confirmationReference || incoming.confirmationReference
      ? { confirmationReference: incoming.confirmationReference ?? existing?.confirmationReference }
      : {}),
    ...(existing?.etaOrTime || incoming.etaOrTime
      ? { etaOrTime: incoming.etaOrTime ?? existing?.etaOrTime }
      : {}),
    ...(existing?.date || incoming.date ? { date: incoming.date ?? existing?.date } : {}),
    ...(existing?.price || incoming.price ? { price: incoming.price ?? existing?.price } : {}),
    ...(existing?.terms || incoming.terms ? { terms: incoming.terms ?? existing?.terms } : {}),
    ...(existing?.address || incoming.address
      ? { address: incoming.address ?? existing?.address }
      : {}),
    ...(existing?.partNumber || incoming.partNumber
      ? { partNumber: incoming.partNumber ?? existing?.partNumber }
      : {}),
    ...(existing?.substitution || incoming.substitution
      ? { substitution: incoming.substitution ?? existing?.substitution }
      : {}),
    ...(existing?.deliveryWindow ? { deliveryWindow: existing.deliveryWindow } : {}),
  };

  const parts = [
    merged.confirmationReference ? `ref ${merged.confirmationReference}` : undefined,
    merged.date,
    merged.etaOrTime,
    merged.price
      ? unitPrice.test(merged.price)
        ? merged.price
        : "total " + merged.price
      : undefined,
    merged.partNumber ? `part ${merged.partNumber}` : undefined,
    merged.substitution,
    merged.terms,
  ].filter(Boolean);

  return {
    ...merged,
    ...(parts.length > 0 ? { summary: truncateChars(parts.join(" · "), 560) } : {}),
    ...(mergedFacts.length > 0 ? { facts: mergedFacts } : {}),
  };
}
