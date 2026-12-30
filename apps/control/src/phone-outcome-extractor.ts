import type {
  CallLanguage,
  EventEnvelope,
  PhoneErrandMandate,
  PhoneErrandAcceptedTerms,
  PhoneErrandBriefSnapshot,
  PhoneErrandOutcomeClassification,
  PhoneErrandState,
  ProvenanceRecord,
  SpeakerAttributedFact,
  SpeakerAttributedFactField,
  VoiceLocale,
} from "@overseer/protocol";
import {
  codesAsWritten,
  writtenCodes,
  type ErrandReview,
  type StatedField,
} from "@overseer/provider-openai";
import type { BookingReading } from "./booking-reader.ts";
import type { NoPickup } from "./call-end.ts";
import { errandTexts, type ErrandTexts, type MissingAnswer } from "./errand-texts.ts";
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
  mandate?: PhoneErrandMandate;
  language?: CallLanguage;
  /** What the owner reads is in their language, whatever the call was in. */
  ownerLocale?: VoiceLocale | undefined;
  /** Of a call that nobody picked up: what the phone said of it. */
  noPickup?: NoPickup | undefined;
  /** Keys that the assistant pressed on the call. */
  keysPressed?: number | undefined;
  /** Tries in a row that a phone menu had not taken when the call ended. */
  keysNotTaken?: number | undefined;
  /** null means the post-call review failed. Never infer success in that case. */
  review?: ErrandReview | null;
  /** What her work on the call told the assistant, before the turn with this index. */
  workAnswers?: readonly Readonly<{ text: string; turnIndex: number }>[];
  /** What was said, turn by turn, as a report may tell it. */
  scrubbedTurns?: readonly Readonly<{ text: string }>[];
  /** Previously accepted answers from this same errand, never from model tool arguments. */
  previousTerms?: PhoneErrandAcceptedTerms | null;
  /** Which appointment the whole finished call settled. */
  reading?: BookingReading;
  /** The zone its hour is told in, if the owner's clock shows another hour then. */
  zone?: string;
  isCallback?: boolean;
  orderOrDetails?: string;
  theUsual?: string;
  preferredTime?: string;
  escalated?: boolean;
  lastEscalationQuestion?: string;
  callbackDeadlineAt?: string;
  phoneSessionId?: string;
  observedAt?: string;
}>;

export type PhoneOutcomeExtraction = Readonly<{
  classification: PhoneErrandOutcomeClassification;
  /** Keeps a repeat of the errand to a status check, including when nothing could be verified. */
  commitmentEvidence: boolean;
  /** What this call may have left standing at the venue. Absent when nobody answered. */
  standing?: PhoneErrandBriefSnapshot["earlierCommitment"];
  /**
   * What the owner should know about the agreement, beyond the classification. `unchecked` went
   * ahead without a verified outcome, and `doubted` may not be what the owner allowed.
   */
  agreement?: "none" | "unchecked" | "doubted";
  errandState: PhoneErrandState;
  facts: readonly SpeakerAttributedFact[];
  missingAnswers: readonly string[];
  acceptedTerms: PhoneErrandAcceptedTerms;
  confirmationReference?: string;
  /** The venue took back the reference from an earlier call. */
  referenceTakenBack?: boolean;
  /** An appointment was made on this call, but nobody can tell from it for when exactly. */
  isHourOpen?: boolean;
  /** The time that they gave stands in their words, and no earlier one holds any more. */
  isTimeQuoted?: boolean;
  /** They settled a day. An earlier one ends, and so does its time. */
  isDaySettled?: boolean;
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
  /** What the owner should know of a result that stands. */
  remark?: string;
  /** Codes of this call that they cannot rely on. The notes name them too. */
  unsureCodes?: string;
  notes: string;
  followupNeeded: boolean;
  followupSection?: NowFollowupSection;
  followupEntry?: string;
  learnedMemory?: string;
  learnedMemoryProvenance?: ProvenanceRecord;
  isVoicemail: boolean;
  hasVenueEvidence: boolean;
}>;

// Only fixed field labels can cross the public callback boundary.
const answerLabels = {
  price: "price",
  etaOrTime: "pickup time",
  date: "appointment date",
  confirmationReference: "reference number",
  partNumber: "part number",
} as const satisfies Record<string, MissingAnswer>;
type AnswerKey = keyof typeof answerLabels;

/** How an answer is called: a venue that is asked for a date is asked for an appointment. */
const answerLabel = (key: AnswerKey, isAppointment: boolean): MissingAnswer => {
  if (isAppointment && key === "etaOrTime") return "appointment time";
  if (isAppointment && key === "confirmationReference") return "confirmation code";
  return answerLabels[key];
};

const DEFAULT_CALLBACK_WINDOW_MS = 4 * 60 * 60 * 1000;

function collapseWhitespace(value: string): string {
  return value
    .replace(/[\r\n\t\p{Cc}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** What the saved terms hold of a time and of a day. */
const MAX_TIME_CHARS = 160;
const MAX_DATE_CHARS = 120;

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

const englishHours = "one two three four five six seven eight nine ten eleven twelve".split(" ");

const timeWords = {
  en: { locale: "en-GB", on: "", open: ", morning or afternoon not clear" },
  "es-ES": { locale: "es-ES", on: "el ", open: ", mañana o tarde sin aclarar" },
  "it-IT": { locale: "it-IT", on: "", open: ", non è chiaro se di mattina o di sera" },
} as const satisfies Record<VoiceLocale, unknown>;

type Appointment = Pick<PhoneOutcomeExtractionContext, "ownerLocale" | "zone">;
const inZone = (hour: string, { zone }: Appointment) => (zone ? `${hour} (${zone})` : hour);

/** What stays of the terms once the appointment has moved to a time that nobody knows. */
const withoutTime = <Terms extends object>(terms: Terms) => ({
  ...terms,
  date: undefined,
  etaOrTime: undefined,
});

/** The local day of an ISO date or start, and its time if it has one, as the report says them. */
function readAppointment(start: string, owner: Appointment) {
  const { locale, on } = timeWords[owner.ownerLocale ?? "en"];
  const [day, time] = start.split("T");
  const date = new Date(`${day}T00:00:00Z`).toLocaleDateString(locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  });
  return [
    { field: "date" as const, value: on + date.replace(",", "") },
    ...(time ? [{ field: "eta_or_time" as const, value: inZone(time.slice(0, 5), owner) }] : []),
  ];
}

function appointmentUpdate(text: string, owner: Appointment) {
  const facts: Array<{ field: SpeakerAttributedFactField; value: string }> = [];
  const normalized = normalizeSpokenNumbers(text).replace(/\bat ([a-z]+)\b/g, (all, hour: string) =>
    englishHours.includes(hour) ? `at ${englishHours.indexOf(hour) + 1}` : all,
  );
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
      const [, hour = "", minutes, half = ""] = time;
      const { open } = timeWords[owner.ownerLocale ?? "en"];
      const isPm = /tarde|noche|pm/.test(half) && Number(hour) < 12;
      const isMidnight = /noche|am/.test(half) && hour === "12";
      facts.push({
        field: "eta_or_time",
        // "A las cinco" alone may be either half of the day, so it is not settled here.
        value:
          !half && /^(?:[1-9]|1[01])$/.test(hour)
            ? inZone(hour + (minutes ? ":" + minutes : ""), owner) + open
            : inZone(
                `${String(isMidnight ? 0 : Number(hour) + (isPm ? 12 : 0)).padStart(2, "0")}:${minutes ?? "00"}`,
                owner,
              ),
      });
    }
  }
  return facts;
}

function normalizeQuoteNumbers(text: string) {
  return normalizeSpokenNumbers(text)
    .replace(/(?<!\d)([,.])(?=\d)/gu, "$1 ")
    .replace(
      /\b(\d+) (?:euros? )?con (\d{1,2})(?: centimos?| euros?)?(?= por (?:persona|cabeza|comensal)| para (?:los )?\d+| en total|[.,?!]|$)/g,
      (_, euros: string, cents: string) => euros + "," + cents.padStart(2, "0") + " euros",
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
/** Overseer adds the unit in the owner's language, which can have changed since. */
const withAnyUnit = (price: string) => price.replace(unitPrice, " each");
const isSamePrice = (price: string, earlier?: string) =>
  earlier !== undefined && withAnyUnit(price) === withAnyUnit(earlier);
/**
 * An earlier price in the owner's language of today. The venue speaks that of the call, so a unit in
 * another one is Overseer's own wording. One in the language of the call can be the venue's and stays.
 */
function carriedPrice(price?: string, language?: CallLanguage, ownerLocale?: VoiceLocale) {
  const unit = / (?:(per person)|por persona)$/u.exec(price ?? "");
  if (!price || !unit || !language || language === (unit[1] ? "en" : "es-ES")) return price;
  return errandTexts(ownerLocale).outcome.each(price.slice(0, unit.index));
}
const minimumDiners =
  /\bm[ií]nimo(?: de| son| es de| para)? (\d+|dos|tres|cuatro|cinco|seis)(?: (?:personas?|comensales|raciones)\b|(?=$|[,.:;?!]| (?:y|para|en|de marisco)\b))/iu;
// These are optional ways of rendering compact units. Every venue clause
// is independently available to the reviewer, including unrecognized wording.
const advanceNotice = new RegExp(
  String.raw`\b(?:con )?(?:una?|media|\d+|(?:${spanishNumbers.concat(tens).join("|")})(?: y (?:${spanishNumbers.concat(tens).join("|")}))?) (?:horitas?|horas?|minutos?|d[ií]as?)(?: y media)? (?:de (?:antelaci[oó]n|aviso)|antes)\b` +
    String.raw`|\b(?:an?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|half an|\d+) (?:hours?|minutes?|days?)(?:['’]? (?:of )?(?:advance )?notice| in advance| ahead)\b`,
  "iu",
);
const noNotice =
  /\bno (?:hace falta|es necesario|hay que) (?:encargar(?:la|lo)?|avisar|reservar)(?: con antelaci[oó]n)?\b|\bno (?:advance )?notice(?: (?:is )?(?:needed|required))?\b/iu;

function euroCents(price: string) {
  const match = /^(?:€\s*([0-9.,]+)|([0-9.,]+)\s*(?:€|euros?|eur))(?= |$)/iu.exec(price);
  if (!match) return;
  const cents = Math.round(parseLocalizedEurAmount(match[1] ?? match[2]!) * 100);
  return Number.isSafeInteger(cents) ? cents : undefined;
}

function groupPriceNotes(
  context: PhoneOutcomeExtractionContext,
  price: string,
  perPerson?: string,
  minimum?: string,
  notice?: string,
) {
  const text = errandTexts(context.ownerLocale).outcome;
  const people = context.mandate?.partySize;
  const minimumText = minimum?.trim().replace(/\s*[.]$/u, "");
  const normalized = minimumText && normalizeQuoteNumbers(minimumText);
  const portions =
    normalized && context.review?.conditions?.minimum?.value === minimum
      ? /^[^\d.,;:!?]*\bdesde (\d+) raciones[.]?$/u.exec(normalized)?.[1]
      : undefined;
  const min = normalized ? Number(portions ?? minimumDiners.exec(normalized)?.[1]) : undefined;
  const isInSpanish = context.ownerLocale === "es-ES";
  const clauses = [
    people && context.review?.priceBasis === "total" ? text.totalFor(price, people) : price,
  ];
  if (
    people &&
    perPerson &&
    ((!minimum && !context.mandate?.requested?.includes("minimum")) || (min && min <= people))
  ) {
    const unit = euroCents(perPerson);
    if (unit !== undefined && Number.isSafeInteger(unit * people)) {
      const cents = unit * people;
      const total = (cents / 100).toLocaleString(context.ownerLocale ?? "en", {
        minimumFractionDigits: cents % 100 ? 2 : 0,
      });
      if (price === perPerson || (!unitPrice.test(price) && cents === euroCents(price))) {
        clauses[0] = perPerson;
        clauses.push(text.euroFor(total, people));
      }
    }
  }
  if (portions && context.ownerLocale === "it-IT") clauses.push(`minimo ${portions} porzioni`);
  else if (portions && isInSpanish) clauses.push("mínimo " + portions + " raciones");
  else if (minimumText && minimum !== notice)
    clauses.push(minimumText.replace(/^mínimo (?:son|de|es de|para) /iu, "mínimo "));
  else if (!minimum && context.mandate?.requested?.includes("minimum"))
    clauses.push(text.minimumOpen);
  if (notice) {
    const lead = notice.toLowerCase();
    clauses.push(
      !advanceNotice.test(notice) ||
        noNotice.test(notice) ||
        !isInSpanish ||
        context.language === "en" ||
        advanceNotice.exec(notice)?.[0] !== notice
        ? notice
        : lead.endsWith(" de aviso")
          ? lead.replace(/^con /u, "")
          : "hay que avisar " +
            (lead.endsWith(" de antelación") && !lead.startsWith("con ") ? "con " : "") +
            lead,
    );
  } else if (context.mandate?.requested?.includes("notice"))
    clauses.push(context.review?.noticeRequired ? text.noticeNeeded : text.noticeOpen);
  return clauses.join(", ").replace(/[.;,\s]+$/u, "") + ".";
}

export function confirmedInterval(lastTurn: string) {
  // The model supplies the explicit affirmation separately. Validate only
  // a unique date and clock range here, never a particular wording of consent.
  const ranges = [
    ...lastTurn.matchAll(
      /\b(hoy|today|oggi|mañana|tomorrow|domani|\d{4}-\d{2}-\d{2})\s+(?:de|from|dalle)\s+(\d{1,2}:\d{2})\s+(?:a|to|alle)\s+(\d{1,2}:\d{2})\b/giu,
    ),
  ];
  return ranges.length === 1 && lastTurn.match(/\b\d{1,2}:\d{2}\b/gu)?.length === 2
    ? ranges[0]
    : undefined;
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

const CALLBACK_DURATION_RE =
  /\b(?:in|en)\s+(?:(\d{1,2})\s*(min(?:utes?|utos?)?|hours?|horas?)|(a\s+couple\s+of|un\s+par\s+de)\s*(hours?|horas?)|(an?|una)\s*(hour|hora))\b/iu;

const CALLBACK_TOMORROW_RE = /\b(?:tomorrow|ma[nñ]ana)\b/iu;

function normalizeUtcIso(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function parseCallbackDeadline(
  text: string,
  observedAtIso: string,
  explicitDeadline?: string,
  /**
   * Minutes that the review worked out. Null when it found none, and then the text is not read. They
   * only say when to look again: the venue may have said "in a moment", and its words are quoted.
   */
  reviewed?: number | null,
): { windowText?: string; expectedUntil?: string } {
  const baseMs = Date.parse(observedAtIso);
  const nowMs = Number.isFinite(baseMs) ? baseMs : Date.now();
  const normalizedExplicit = normalizeUtcIso(explicitDeadline);

  if (reviewed !== undefined) {
    const until = nowMs + (reviewed ? reviewed * 60_000 : DEFAULT_CALLBACK_WINDOW_MS);
    return { expectedUntil: normalizedExplicit ?? new Date(until).toISOString() };
  }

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
  pickupRequired: boolean,
  pickupContext: boolean,
  groupEnquiry: boolean,
): Array<{ field: SpeakerAttributedFactField; value: string; selected?: boolean }> {
  const found: Array<{ field: SpeakerAttributedFactField; value: string }> = [];
  const pushAll = (field: SpeakerAttributedFactField, values: string[]) => {
    for (const value of values) {
      found.push({ field, value: truncateChars(value, 360) });
    }
  };

  pushAll("confirmation_ref", jobTickets(turn.text));
  pushAll("confirmation_ref", extractMatches(CONFIRMATION_REF_RE, turn.text, 1));
  pushAll("part_number", extractMatches(PART_NUMBER_RE, turn.text, 1));
  if (turn.speaker === "assistant") pushAll("price", extractMatches(PRICE_RE, turn.text));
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
      if (!window || /[¿?]|\b(?:mecánico|pago|factura|reparto|quizá|puede que)\b/iu.test(clause))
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
  const schedule = (groupEnquiry && !pickupRequired ? [] : affirmativeClauses).filter(
    (sentence) =>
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

  return found;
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

// Enumerate amounts before interpreting any clauses. The reviewer sees the full
// venue segment, including negations, fees and other alternatives.
function normalizeAmounts(segment: string) {
  let text = normalizeQuoteNumbers(segment).replace(/\bveintiun(?= euros?\b| €)/gu, "21");
  // Unsupported hundreds must not turn "ciento cuarenta y cuatro" into €44.
  text = text.replace(/\b(?:cien(?:to)?|mil|\w+cient[ao]s)\s+\d+(?:[.,]\d+)?\b/gu, " ");
  return text;
}

function amountsInSegment(segment: string, previousPrice?: string) {
  let text = normalizeAmounts(segment);
  if (!/[£$]|\b(?:usd|gbp|pounds?|dollars?)\b/iu.test(text)) {
    if (/(?:€|\beuros?\b)/iu.test(text)) {
      text = text.replace(
        /(?<![€\d.,])\b(\d+(?:[,.]\d{1,2})?) por (persona|comensal|cabeza)\b/giu,
        "$1 euros por $2",
      );
    } else if (previousPrice && euroCents(previousPrice) !== undefined && !/\beur\b/iu.test(text)) {
      text = text.replace(/\b(\d+[,.]\d{2}) por (persona|comensal|cabeza)\b/giu, "$1 euros por $2");
    }
  }
  const literal = extractMatches(PRICE_RE, segment);
  return extractMatches(PRICE_RE, text).map(
    (value) => literal.find((v) => normalizeFactValue(v) === value) ?? value,
  );
}

type QuoteCandidate = { turn: number; value: string; segment: string; readbackTurn?: number };

/**
 * The prices the venue named, for the review to choose from. None on an Italian call: "tra venti e
 * trenta euro" and "trenta euro e dieci" read alike to a pattern, so there the review names the turn
 * with the price and the owner gets the venue's words.
 */
export function quoteCandidates(
  turns: readonly Pick<TranscriptTurn, "speaker" | "text">[],
  mandate?: PhoneErrandMandate,
  language?: CallLanguage,
) {
  const prices: QuoteCandidate[] = [];
  if (language === "it-IT") return prices;
  const readbacks =
    mandate?.action === "information" && mandate.requested?.includes("price")
      ? turns.flatMap(({ speaker, text }, readbackTurn) =>
          speaker === "assistant"
            ? extractMatches(PRICE_RE, normalizeAmounts(text)).map((value) => ({
                value: value.replace(unitPrice, ""),
                readbackTurn,
              }))
            : [],
        )
      : [];
  turns.forEach(({ speaker, text }, turn) => {
    if (speaker !== "venue") return;
    for (const segment of text.split(/(?<=[.!?;])\s+/u)) {
      const explicit = amountsInSegment(
        segment,
        prices.findLast((p) => p.readbackTurn === undefined)?.value,
      );
      for (const value of explicit) prices.push({ turn, value, segment });
      if (
        !readbacks.length ||
        explicit.length ||
        /[€£$]|\b(?:eur|usd|gbp|pounds?|dollars?|dólares?)\b/iu.test(segment)
      )
        continue;
      const amounts = new Set(
        extractMatches(
          /(?<![\d.,:])\b\d+(?:[.,]\d{1,2})?\b(?![.,:]\d)/gu,
          normalizeAmounts(segment),
        ).map((number) => euroCents(number + " euros")),
      );
      for (const { value, readbackTurn } of readbacks) {
        if (readbackTurn <= turn) continue;
        const cents = euroCents(value);
        if (cents !== undefined && amounts.has(cents))
          prices.push({ turn, value, segment, readbackTurn });
      }
    }
  });
  return prices;
}

/**
 * The requested facts the review has to find itself. Patterns find most of them in Spanish and
 * English. No pattern tells whether a time was given, which can be "entre las diez y las doce" too,
 * or whether a day was, as it can be a delivery's, which is no appointment of the owner's.
 */
export const statedFields = (
  mandate?: PhoneErrandMandate,
  language?: CallLanguage,
): StatedField[] =>
  (mandate?.requested ?? []).filter(
    (field): field is StatedField =>
      field === "date" ||
      field === "etaOrTime" ||
      (language === "it-IT" && field !== "minimum" && field !== "notice"),
  );

const conditionKinds = ["minimum", "notice"] as const;
const conditionPattern = {
  minimum: minimumDiners,
  notice: new RegExp(advanceNotice.source + "|" + noNotice.source, "iu"),
};
export function conditionCandidates(
  turns: readonly Pick<TranscriptTurn, "speaker" | "text">[],
  includeClauses = true,
  forReview = false,
  /** The patterns know no Italian. There the review chooses among the venue's own clauses. */
  language?: CallLanguage,
) {
  const conditions: {
    kind: (typeof conditionKinds)[number];
    turn: number;
    value: string;
    excerpt?: string;
  }[] = [];
  turns.forEach(({ speaker, text }, turn) => {
    if (speaker !== "venue") return;
    for (const kind of conditionKinds) {
      if (includeClauses) {
        const spans = new Set(
          text
            .split(/(?<=[.!?;])\s+|,\s+|(?<=[\p{Ll}\d])\s+(?=\p{Lu})/u)
            .map((part) => part.trim())
            .filter(Boolean),
        );
        // A shorter rendering of one condition is not a competing offer.
        // Keep distinct candidate terms when the same turn has multiple offers.
        const single =
          forReview &&
          language !== "it-IT" &&
          [...spans].every((v) => v.length <= 360) &&
          [...text.matchAll(new RegExp(conditionPattern[kind].source, "giu"))].length <= 1;
        for (const value of spans) {
          if (forReview && value.length > 360) continue;
          const excerpt = single && kind === "notice" && conditionPattern[kind].exec(value)?.[0];
          conditions.push({ kind, turn, value, ...(excerpt && excerpt !== value && { excerpt }) });
        }
        if (single) continue;
      }
      if (language === "it-IT") continue;
      for (const match of text.matchAll(new RegExp(conditionPattern[kind].source, "giu"))) {
        conditions.push({ kind, turn, value: match[0] });
      }
    }
  });
  return conditions;
}

/** Live transcription can start a turn with the punctuation of the previous one. */
const wordsOf = ({ text }: TranscriptTurn) => text.replace(/^[\s.,;…]+/u, "");

/**
 * The whole call in both sides' words. Any selection can turn its meaning round: a "yes, exactly" can
 * confirm that a code has expired, and live transcription splits "La prenotazione non è confermata".
 */
function exchange(turns: readonly TranscriptTurn[], text: ErrandTexts["outcome"]): string {
  const said: { speaker: TranscriptTurn["speaker"]; words: string }[] = [];
  for (const turn of turns) {
    const last = said.at(-1);
    const words = last ? turn.text.trim() : wordsOf(turn);
    if (last?.speaker !== turn.speaker) said.push({ speaker: turn.speaker, words });
    // "2" and ",50 euro" are one price.
    else last.words += (/^[.,;:…]/u.test(words) ? "" : " ") + words;
  }
  return said.map(({ speaker, words }) => `${text[speaker]}: ${text.quotes([words])}`).join(" ");
}

const plainCode = (text = "") => text.toUpperCase().replaceAll(/[^A-Z0-9]/gu, "");

/** Without its hyphens a ticket is still the same. "10-12" is a time and not the ticket 1012. */
const sameTicket = (text: string) => (/[a-z]/iu.test(text) ? plainCode(text) : text);

type KnownCodes = Pick<PhoneOutcomeExtractionContext, "goal" | "orderOrDetails" | "previousTerms">;

const ownersCodes = ({ goal, orderOrDetails }: KnownCodes) =>
  writtenCodes(`${goal}. ${orderOrDetails ?? ""}`);

/**
 * Every code said on the call, except the ones the owner already had. A reference from an earlier
 * call is among them, because this call may correct it. `endings` are earlier codes with the digits
 * said later as their ending. `forms` has the hyphens, which nothing is compared by.
 */
function spokenCodes(
  turns: readonly Pick<TranscriptTurn, "speaker" | "text">[],
  known: KnownCodes,
) {
  const owners = new Set(ownersCodes(known));
  const earlier = plainCode(known.previousTerms?.confirmationReference);
  const codes = new Set<string>();
  const corrected = new Set<string>();
  const forms = codesAsWritten(known.previousTerms?.confirmationReference ?? "");
  let latest = earlier ? [earlier] : [];
  let dictated = "";
  let aside = true;
  for (const { speaker, text } of turns) {
    const read = (words: string) => {
      const written = codesAsWritten(words);
      // Theirs counts before the way she reads it back.
      for (const [code, form] of written)
        if (form.includes("-") && (speaker === "venue" || !forms.get(code)?.includes("-")))
          forms.set(code, form);
      return written.keys();
    };
    const said = [...read(text)];
    if (speaker === "assistant") {
      const heard = writtenCodes(dictated, 1).at(-1);
      const group = writtenCodes(text, 1);
      const echo = group.length > 0 && group.every((code) => heard?.endsWith(code));
      aside &&= echo || (text.split(" ").length <= 3 && !/\d/u.test(text));
    } else {
      // A code can be dictated over several turns, with only an "uh-huh" in between.
      dictated = aside ? `${dictated.replace(/[.,;]\s*$/u, "")} ${text}` : text;
      said.push(...read(dictated));
      aside = true;
    }
    // "It ends in 866, not 826" can be all that is said of a corrected code. When another code was
    // said since, the reviewer still says that the first one was wrong.
    const endings = writtenCodes(text, 1).filter((code) => /^\d+$/u.test(code));
    for (const code of latest)
      for (const ending of endings) {
        const whole = code.slice(0, -ending.length) + ending;
        if (ending.length < code.length && !isPiece(whole, said)) corrected.add(whole);
      }
    for (const code of said) codes.add(code);
    // Reading back the start of a code does not make that the code being corrected.
    if (said.some((code) => !latest.some((whole) => whole.includes(code))))
      latest = said.filter((code) => !owners.has(code));
  }
  if (earlier && codes.size + corrected.size > 0) codes.add(earlier);
  const others = (set: Set<string>) =>
    [...set].filter((code) => code === earlier || !owners.has(code));
  return { codes: others(codes), endings: others(corrected), forms };
}

const digitPairs = (code: string) => {
  const digits = code.replaceAll(/\D/gu, "");
  return Array.from(digits.slice(1), (digit, index) => digits[index]! + digit);
};

/**
 * The codes that her work on the call found. "Saved under QF-3085" can be one that the venue gave, so
 * a code counts only if nothing like it had been said by then. The venue's may be written down badly.
 */
const foundCodes = (
  turns: readonly TranscriptTurn[],
  { workAnswers = [] }: PhoneOutcomeExtractionContext,
) =>
  workAnswers.flatMap(({ text, turnIndex }) => {
    const before = turns.slice(0, turnIndex);
    const said = new Set(before.flatMap((turn) => writtenCodes(turn.text)));
    const theirs = new Set(
      before.flatMap((turn) =>
        turn.speaker === "venue" ? digitPairs(writtenCodes(turn.text, 1).join("")) : [],
      ),
    );
    // What it wrote and what it left for the voice are lines of their own.
    const written = text.split(/\r?\n/u).flatMap((line) => writtenCodes(line));
    return written.filter(
      (code) => !said.has(code) && !digitPairs(code).some((pair) => theirs.has(pair)),
    );
  });

/**
 * The codes to ask the reviewer about. None on an Italian call: "sei" is six and "you are", so "tre
 * uno otto, sei a posto" would pass for 3186. There the review finds the turns that hold a code.
 */
export function codeCandidates(
  turns: Parameters<typeof spokenCodes>[0],
  { language, ...known }: KnownCodes & { language?: CallLanguage },
) {
  if (language === "it-IT") return [];
  const { codes, endings } = spokenCodes(turns, known);
  return [...new Set([...codes, ...endings])];
}

const isPiece = (code: string, others: readonly string[]) =>
  others.some((other) => other !== code && other.includes(code));

/** The codes to report. A piece of a longer one is not a code of its own. */
function reviewedCodes(
  reviewed: NonNullable<NonNullable<PhoneOutcomeExtractionContext["review"]>["codes"]>,
  turns: readonly TranscriptTurn[],
  context: PhoneOutcomeExtractionContext,
) {
  const owners = ownersCodes(context);
  const found = foundCodes(turns, context);
  const { codes: spoken, forms } = spokenCodes(turns, context);
  const sure = reviewed.flatMap((one) => (one.sure ? [one.code] : []));
  const takenBack = reviewed.flatMap(({ code, corrected }) =>
    corrected && spoken.includes(code) ? [code] : [],
  );
  const doubtful = reviewed.flatMap(({ code, sure: settled, corrected }) => {
    if (settled || corrected) return [];
    // "4821" said after a settled code may look like the rest of it, and so may "OK".
    const rest = sure.reduce((left, piece) => left.replace(piece, " "), code);
    return rest !== code && /^ (?:[A-Z]{2,}| )*$/u.test(rest) ? [] : [code];
  });
  // Its letters are in doubt when it may be one of them fewer: MMD9914 or MD9914.
  const unsure = sure.filter((code) =>
    doubtful.some((other) => /[A-Z]/u.test(other) && code.includes(other)),
  );
  const settled = sure.filter((code) => !unsure.includes(code));
  // Digits after a settled code may be the next number: "300055866, 2 people".
  const longer = doubtful.filter(
    (code) => !settled.some((one) => code.startsWith(one) && /^\d+$/u.test(code.slice(one.length))),
  );
  return {
    codes: settled.filter((code) => !isPiece(code, settled.concat(longer, unsure))),
    doubtful: doubtful
      .filter((code) => !found.includes(code))
      .concat(unsure)
      .filter((code, _, all) => !isPiece(code, all.concat(settled, owners))),
    takenBack: takenBack.filter(
      (code) =>
        !isPiece(
          code,
          reviewed.map((one) => one.code),
        ),
    ),
    asWritten: (code: string) => forms.get(code) ?? code,
  };
}

export function extractSpeakerAttributedOutcome(
  events: readonly EventEnvelope[],
  /** `mute` is a call that they picked up and on which the assistant had no voice. */
  connected: boolean | "mute",
  context: PhoneOutcomeExtractionContext,
): PhoneOutcomeExtraction {
  const observedAt = context.observedAt ?? new Date().toISOString();
  const sessionTag = context.phoneSessionId ?? context.errandId;
  const turns = extractTranscriptTurns(events, observedAt);

  const fields = context.mandate?.requested ?? [];
  const requested = fields.filter((key): key is AnswerKey => Object.hasOwn(answerLabels, key));
  const appointment = requested.includes("date");
  const transactional = context.mandate?.action === "transaction";
  const isItalian = context.language === "it-IT";
  const groupEnquiry =
    !transactional &&
    (Boolean(context.mandate?.partySize && requested.includes("price")) ||
      (!context.mandate && context.review?.verdict === "answered"));
  const knownCodes = new Set(
    [...context.goal.split(/[^a-z0-9-]+/iu), ...jobTickets(context.goal)].map(sameTicket),
  );
  const selectedPrice = context.review?.price;
  const reviewed = context.review != null;
  const candidates = reviewed ? quoteCandidates(turns, context.mandate, context.language) : [];
  const selectedOffer =
    selectedPrice &&
    candidates.find(
      (p) =>
        p.turn === selectedPrice.turn &&
        p.readbackTurn === selectedPrice.readbackTurn &&
        (p.readbackTurn === undefined ||
          ((context.review?.verdict === "answered" || context.review?.verdict === "partial") &&
            (!context.mandate?.partySize || context.review.priceBasis !== undefined) &&
            p.segment === selectedPrice.segment)) &&
        p.value === selectedPrice.value &&
        (selectedPrice.segment === undefined || p.segment === selectedPrice.segment) &&
        !(context.review?.priceBasis === "total" && unitPrice.test(p.value)),
    );
  const conflictingOffer =
    Boolean(selectedPrice && !selectedOffer) ||
    (requested.includes("price") && candidates.length > 0 && !selectedOffer);
  const facts: SpeakerAttributedFact[] = [];
  const lastAcceptedValueByField = new Map<SpeakerAttributedFactField, string>();
  const review = context.review;
  const availableConditions =
    groupEnquiry || fields.includes("notice") || fields.includes("minimum")
      ? conditionCandidates(turns, !!review?.conditions, false, context.language)
      : [];
  const selectedConditions = conditionKinds.flatMap((kind) => {
    const choices = availableConditions.filter((c) => c.kind === kind);
    const chosen = review?.conditions?.[kind];
    if (chosen !== undefined) {
      const match = choices.find((c) => c.turn === chosen?.turn && c.value === chosen.value);
      return match ? [match] : [];
    }
    return !review?.conditions && choices.length === 1 && !conflictingOffer ? choices : [];
  });
  const evidence = review?.evidence === undefined ? undefined : turns[review.evidence];
  const commitment = review?.commitment;
  const authorized = transactional || !context.mandate;
  const verdict = (() => {
    if (review?.verdict === "performed" || review?.verdict === "not_performed")
      return connected && commitment === "none" ? review.verdict : "unverified";
    if (
      !review ||
      review.verdict === "unverified" ||
      !evidence ||
      (evidence.speaker !== "venue" && review.verdict !== "possible")
    )
      return "unverified";
    if (review.verdict === "agreed" && !authorized) return "outside";
    // The outcome and the commitment are judged separately. If they contradict
    // each other, neither a clean result nor a confirmation is safe to report.
    if (review.verdict === "agreed") return commitment === "none" ? "possible" : "agreed";
    if (!commitment || commitment === "none") return review.verdict;
    const unfinished = review.verdict === "partial" || review.verdict === "callback";
    if (unfinished && commitment === "made" && !authorized) return "outside";
    if (
      ["answered", "declined", "open", "voicemail", "menu", "unheard"].includes(review.verdict) ||
      (review.verdict === "partial" && !authorized)
    )
      return "possible";
    return review.verdict;
  })();
  /** Something in the call indicates a commitment. Failing to verify the call is not such a sign. */
  const concern = (() => {
    if (verdict === "outside" || verdict === "possible") return verdict;
    // The venue acted on terms that still needed a decision.
    if (verdict === "changed" && commitment === "made") return "beyond";
    if (verdict !== "unverified" || !commitment || commitment === "none") return undefined;
    // An open question or a promised callback already keeps a merely possible commitment in view.
    if (commitment === "possible")
      return context.isCallback || context.escalated ? undefined : commitment;
    return authorized ? commitment : "outside";
  })();
  const nothingAgreed = commitment === "none" && !concern && verdict !== "agreed";
  const agreed = verdict === "agreed" ? review : undefined;
  const doubts = agreed?.doubts;
  const text = errandTexts(context.ownerLocale).outcome;
  // Where the review swayed, a question that nobody has answered is one more thing to check.
  const isUnanswered = agreed?.undecided && context.escalated && context.lastEscalationQuestion;
  const isDoubted = !!(doubts || isUnanswered);
  const differs = agreed?.mayDiffer && text.pleaseCheck(text.doubts.other);
  const wentAhead = isDoubted ? text.wentAhead : text.confirmed;
  const isVoicemail = verdict === "voicemail";
  const isMenu = verdict === "menu";
  const unanswered = errandTexts(context.ownerLocale).noPickup[context.noPickup ?? "unknown"];
  // Somebody was there and heard nothing of her, on a voice that worked or on none.
  const isUnheard = verdict === "unheard";
  const phoneTask = verdict === "performed" || verdict === "not_performed";
  const statesNothing =
    phoneTask ||
    verdict === "unverified" ||
    verdict === "open" ||
    isVoicemail ||
    isMenu ||
    isUnheard;
  const latestCallbackText = verdict === "callback" && evidence ? evidence.text : undefined;
  const latestDeclineText = verdict === "declined" && evidence ? evidence.text : undefined;
  // On its own, a turn of an Italian call can hold a price that was corrected later.
  const latestPartialText =
    verdict === "partial" && evidence && !isItalian ? evidence.text : undefined;
  const { reading } = context;
  // Its answer to the whole call stands alone, also where it leaves something open. That there is no
  // appointment says nothing of a pickup or of what the owner only asked. The hour at which they
  // promised to call back settles nothing either.
  const noTimeFromTurns =
    (reading && (reading.appointment !== "none" || (transactional && appointment))) ||
    verdict === "callback";
  const settlesNothing = statesNothing || verdict === "declined" || verdict === "callback";
  const isHourOpen = reading?.appointment === "unclear" && !settlesNothing;
  const lastPositiveVenueTurn =
    (verdict === "answered" || verdict === "agreed") && evidence ? evidence.turnIndex : -1;
  for (const turn of turns) {
    const prior = turns[turn.turnIndex - 1];
    // No pattern knows Italian: "a parte 3 euro" would pass for a job ticket, a "parte" in Spanish.
    // There only the review says what is a fact.
    const rawFacts = isItalian
      ? []
      : extractFactsFromTurn(
          turn,
          !appointment && requested.includes("etaOrTime"),
          lastAcceptedValueByField.has("eta_or_time") ||
            Boolean(context.previousTerms?.etaOrTime) ||
            Boolean(prior?.speaker === "assistant" && requested.includes("etaOrTime")),
          groupEnquiry && requested.includes("price"),
        );
    for (const candidate of candidates) {
      if (
        candidate.turn === turn.turnIndex &&
        (candidate.readbackTurn === undefined || candidate === selectedOffer)
      )
        rawFacts.push({
          field: "price",
          value: candidate.value,
          selected: candidate === selectedOffer,
        });
    }

    if (groupEnquiry && !isItalian && turn.speaker === "venue") {
      // A price alone does not identify which conditions belong to it.
      // Keep other technical terms (such as VAT) separate from these choices.
      for (let i = rawFacts.length - 1; i >= 0; i--) {
        const item = rawFacts[i]!;
        if (
          item.field === "terms" &&
          conditionKinds.some((k) => conditionPattern[k].test(item.value))
        )
          rawFacts.splice(i, 1);
      }
      for (const condition of selectedConditions) {
        if (condition.turn === turn.turnIndex)
          rawFacts.push({ field: "terms", value: condition.value });
      }
    }
    if (appointment && !isItalian) {
      for (let i = rawFacts.length - 1; i >= 0; i--) {
        if (["date", "eta_or_time", "confirmation_ref"].includes(rawFacts[i]!.field))
          rawFacts.splice(i, 1);
      }
      rawFacts.push(...appointmentUpdate(appointmentFragment(turns, turn), context));
    }
    if (noTimeFromTurns)
      for (let i = rawFacts.length - 1; i >= 0; i--)
        if (["date", "eta_or_time"].includes(rawFacts[i]!.field)) rawFacts.splice(i, 1);

    if (turn.speaker === "assistant") {
      // A caller cannot turn its own suggestion into a fact.
      for (const item of rawFacts) {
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
      }
      continue;
    }

    if (statesNothing) continue;
    if (
      turn === evidence &&
      verdict === "agreed" &&
      review?.acceptedReadback &&
      prior?.speaker === "assistant"
    ) {
      for (const fact of facts)
        if (fact.turnIndex === prior.turnIndex && !rawFacts.some((f) => f.field === fact.field)) {
          fact.acceptedByVenue = true;
          fact.provenance.verifiedBy = ["venue_turn:" + turn.turnIndex];
        }
    }
    if (turn === evidence && (verdict === "callback" || verdict === "declined"))
      rawFacts.push({
        field: verdict === "callback" ? "callback_promise" : "decline_reason",
        value: truncateChars(turn.text, 360),
      });
    for (const item of rawFacts) {
      // A caller repeating the owner's ticket identifies the job; it is not
      // a new confirmation code and must not replace one given earlier.
      if (item.field === "confirmation_ref" && knownCodes.has(sameTicket(item.value))) continue;
      const accepted = item.field !== "price" || item.selected === true;
      const value =
        item.field === "price" &&
        accepted &&
        review?.priceBasis === "each" &&
        !unitPrice.test(item.value)
          ? text.each(item.value)
          : item.value;
      const prevNorm = lastAcceptedValueByField.get(item.field);
      const nextNorm = normalizeFactValue(item.field === "price" ? withAnyUnit(value) : value);
      const supersedes = accepted && prevNorm !== undefined && prevNorm !== nextNorm;
      facts.push({
        field: item.field,
        value,
        speaker: "venue",
        turnIndex: turn.turnIndex,
        ...(supersedes ? { supersedesPrevious: true } : {}),
        acceptedByVenue: accepted,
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

  // One turn may name only half of the time ("a las cinco"). The whole call says which one it was.
  const read =
    reading?.appointment === "settled"
      ? reading.event.start
      : reading?.appointment === "unclear"
        ? reading.day
        : undefined;
  if (read && evidence && !settlesNothing)
    for (const { field, value } of readAppointment(read, context))
      facts.push({
        field,
        value,
        speaker: "venue",
        turnIndex: evidence.turnIndex,
        acceptedByVenue: true,
        provenance: {
          sourceKind: "inference",
          sourceId: `${sessionTag}:turn:${evidence.turnIndex}`,
          sourceLabel: "finished_call",
          observedAt: evidence.observedAt,
          verifiedBy: [`venue_turn:${evidence.turnIndex}`],
          confidence: 0.95,
        },
      });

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

  const { codes, doubtful, takenBack, asWritten } = reviewedCodes(
    review?.codes ?? [],
    turns,
    context,
  );
  if (review?.codes) {
    // The reviewer knows about later corrections, so it can rule out a reference found above. Only
    // the first group of a spaced-out code may have been found.
    const judged = codeCandidates(turns, context);
    const reported = review.codes.map(({ code }) => code);
    for (const fact of facts) {
      const code = plainCode(fact.value);
      if (
        fact.field === "confirmation_ref" &&
        !codes.includes(code) &&
        (judged.includes(code) || isPiece(code, reported))
      )
        fact.acceptedByVenue = false;
    }
  }
  const referenceTakenBack = takenBack.includes(
    plainCode(context.previousTerms?.confirmationReference),
  );
  const reference =
    latestAccepted("confirmation_ref")?.value ??
    (referenceTakenBack && codes.length === 1 ? asWritten(codes[0]!) : undefined);
  /** Facts that the review found in the venue's words. They are quoted, not rewritten as fields. */
  const stated = review && review.verdict !== "unverified" ? review.stated : undefined;
  const timeTurn = turns[stated?.etaOrTime ?? -1];
  // The review looked for the time. What a pattern takes for one in another turn is something else,
  // or was corrected since. An appointment has a reading of its own, also if only its time is asked.
  const isReviewed = !!stated && (reading ? reading.appointment === "none" : !appointment);
  const isTimeReviewed = isReviewed && requested.includes("etaOrTime");
  if (isTimeReviewed)
    for (const fact of facts)
      if (fact.field === "eta_or_time" && fact.turnIndex !== timeTurn?.turnIndex)
        fact.acceptedByVenue = false;
  const etaFact = latestAccepted("eta_or_time");
  const dayTurn = turns[stated?.date ?? -1];
  // Once the review has found the day, a date in another turn is something else too.
  if (dayTurn && isReviewed)
    for (const fact of facts)
      if (fact.field === "date" && fact.turnIndex !== dayTurn.turnIndex)
        fact.acceptedByVenue = false;
  const dateFact = latestAccepted("date");
  // What no pattern finds is kept in the venue's words, unless it was only offered. It is saved
  // beside the report, so it comes from what was scrubbed for it. What is too long to be saved
  // stands in the notes alone, and what was known earlier still gives way to it.
  const isQuotable =
    isReviewed &&
    !isItalian &&
    (verdict === "agreed" || (verdict === "answered" && !transactional));
  const isDaySettled = isQuotable && !!dayTurn;
  const isDayQuoted = isDaySettled && !dateFact;
  // A sentence with the day and the time is kept whole, as the time.
  const isOneSentence = isDayQuoted && dayTurn === timeTurn;
  const isTimeQuoted = isQuotable && isTimeReviewed && !!timeTurn && (!etaFact || isOneSentence);
  const quoteOf = (said: (typeof turns)[number], maxChars: number) => {
    const scrubbed = context.scrubbedTurns?.[said.turnIndex]?.text;
    const quote = scrubbed && text.quotes([scrubbed]);
    return quote && quote.length <= maxChars ? quote : undefined;
  };
  const etaOrTime = (isTimeQuoted && quoteOf(timeTurn, MAX_TIME_CHARS)) || etaFact?.value;
  const date =
    dateFact?.value ??
    (isDayQuoted && !isOneSentence ? quoteOf(dayTurn, MAX_DATE_CHARS) : undefined);
  const previousTerms =
    context.previousTerms && (isHourOpen || isDaySettled)
      ? withoutTime(context.previousTerms)
      : context.previousTerms;
  const priceFact = latestAccepted("price");
  const perPerson = groupEnquiry
    ? facts.findLast((f) => f.field === "price" && f.acceptedByVenue && unitPrice.test(f.value))
        ?.value
    : undefined;
  const termsFact = groupEnquiry ? undefined : latestAccepted("terms");
  const lastCondition = (kind: (typeof conditionKinds)[number]) =>
    selectedConditions.findLast((c) => c.kind === kind)?.value;
  const sameQuote =
    (!priceFact || isSamePrice(priceFact.value, context.previousTerms?.price)) &&
    !conflictingOffer &&
    selectedPrice !== null;
  // An Italian correction is quoted, so an earlier minimum could contradict it unnoticed.
  const previous = sameQuote && !isItalian ? context.previousTerms : undefined;
  const minimum =
    lastCondition("minimum") ??
    (review?.conditions?.minimum === null ? undefined : previous?.minimum);
  const notice =
    lastCondition("notice") ?? (review?.conditions?.notice === null ? undefined : previous?.notice);
  // The clause with an Italian condition can hold a price that was corrected later. It counts as an
  // answer and is quoted in its place, but it is no term that stands on its own.
  const terms = isItalian
    ? ""
    : [...new Set([minimum, notice, termsFact?.value].filter(Boolean))].join(" · ");
  const addressFact = latestAccepted("address");
  const partNumberFact = latestAccepted("part_number");
  const substitutionFact = latestAccepted("substitution");
  const declineFact = latestAccepted("decline_reason");

  const venueAcceptedFacts = facts.filter((f) => f.acceptedByVenue);
  const answers = {
    date,
    price: priceFact?.value,
    etaOrTime,
    confirmationReference: reference ?? codes[0],
    partNumber: partNumberFact?.value,
  };
  const isGiven = (key: AnswerKey) => (!!stated && Object.hasOwn(stated, key)) || !!answers[key];
  const missing: MissingAnswer[] = requested
    .filter(
      (key) =>
        !isGiven(key) &&
        (!previousTerms?.[key] || (referenceTakenBack && key === "confirmationReference")),
    )
    .map((key) => answerLabel(key, appointment));
  if (isHourOpen)
    for (const answer of ["appointment date", "appointment time"] as const)
      if (!(answer === "appointment date" && date) && !missing.includes(answer))
        missing.push(answer);
  if (fields.includes("minimum") && !minimum) missing.push("minimum");
  if (fields.includes("notice") && !notice) missing.push("advance notice");
  // Rule 3: Rich classification.
  const classification: PhoneErrandOutcomeClassification =
    ((): PhoneErrandOutcomeClassification => {
      if (verdict === "performed") return missing.length ? "partial" : "confirmed";
      if (verdict === "not_performed") return "failed";
      if (turns.length === 0) return connected ? "failed" : "unanswered";
      if (concern) return "uncertain";
      if (verdict === "unverified")
        return context.escalated
          ? "escalated"
          : context.isCallback
            ? "pending_callback"
            : "uncertain";
      if (isVoicemail || isMenu) {
        return "unanswered";
      }
      if (isUnheard) return "failed";
      if (verdict === "agreed")
        return missing.length || conflictingOffer || isDoubted ? "partial" : "confirmed";
      if (verdict === "changed") return "escalated";
      if (verdict === "callback") return "pending_callback";
      if (verdict === "declined") return "declined";
      if (verdict === "partial") return "partial";
      if (verdict === "answered") {
        if (transactional) return "uncertain";
        if (missing.length && context.isCallback) return "pending_callback";
        return missing.length || conflictingOffer ? "partial" : "confirmed";
      }
      return context.escalated ? "escalated" : "uncertain";
    })();

  const unchecked = classification === "uncertain" && verdict === "unverified";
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
      ? parseCallbackDeadline(
          latestCallbackText ?? "",
          observedAt,
          context.callbackDeadlineAt,
          isItalian ? (review?.callbackWithin ?? null) : undefined,
        )
      : {};

  // Rule 4: Concise natural readback summary built strictly from venue-accepted facts.
  const summaryParts: string[] = [];
  if (reference) summaryParts.push(text.reference(reference));
  if (date) summaryParts.push(date);
  if (etaOrTime) summaryParts.push(etaOrTime);
  if (priceFact)
    summaryParts.push(
      groupEnquiry || unitPrice.test(priceFact.value)
        ? priceFact.value
        : "total " + priceFact.value,
    );
  if (partNumberFact) summaryParts.push(text.part(partNumberFact.value));
  if (substitutionFact) summaryParts.push(substitutionFact.value);
  if (terms) summaryParts.push(terms);
  const acceptedTermsSummary =
    summaryParts.length > 0 ? truncateChars(summaryParts.join(" · "), 560) : undefined;

  const incompleteQuote =
    groupEnquiry && (verdict === "answered" || verdict === "partial") && !priceFact;
  const missingWords = missing.map((answer) => text.missing[answer]);
  const allMissing = text.and(missingWords);
  let openQuestion: string | undefined;
  if (classification === "pending_callback") {
    openQuestion = missing.length
      ? text.awaiting(allMissing, context.venueName)
      : callbackTiming.windowText
        ? text.awaitingWithin(context.venueName, callbackTiming.windowText)
        : text.awaitingAbout(context.venueName, context.goal);
  } else if (classification === "escalated") {
    openQuestion = context.lastEscalationQuestion ?? text.needsOwner;
  } else if (classification === "partial") {
    if (missing.length && groupEnquiry && (verdict === "answered" || verdict === "partial"))
      openQuestion = text.stillMissing(allMissing);
    else
      openQuestion = latestPartialText
        ? truncateChars(text.partialOpen(latestPartialText), 560)
        : text.partialFrom(context.venueName);
  } else if (classification === "uncertain") {
    openQuestion = nothingAgreed
      ? [text.nothingAgreed, missing.length && `${text.stillMissing(allMissing)}.`, text.callAgain]
          .filter(Boolean)
          .join(" ")
      : verdict === "unverified"
        ? text.unchecked
        : text.unclear(context.venueName);
  }

  if (verdict === "agreed" && missing.length) openQuestion = text.agreedMissing(allMissing);
  if (isDoubted)
    openQuestion = [
      doubts ? text.pleaseCheck(doubts.map((point) => text.doubts[point]).join("; ")) : differs,
      missing.length && `${text.stillMissing(allMissing)}.`,
    ]
      .filter(Boolean)
      .join(" ");
  if (concern || verdict === "changed")
    openQuestion =
      concern === "outside" || concern === "beyond"
        ? text[concern]
        : verdict === "changed"
          ? (context.lastEscalationQuestion ?? text.changed)
          : text[concern === "made" ? "made" : "possible"];

  if ((concern || isDoubted) && context.escalated && context.lastEscalationQuestion)
    openQuestion = [openQuestion, text.questionOpen(context.lastEscalationQuestion)]
      .filter(Boolean)
      .join(" ");

  // Follow-up routing for `00 System/Now.md`.
  const { followup } = errandTexts(context.ownerLocale);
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
        ? followup.awaitingWithin(callbackTiming.windowText)
        : followup.awaiting,
      missing.length ? followup.needed(allMissing) : undefined,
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
          ? followup.voicemail
          : isMenu
            ? followup.menu
            : unanswered.followup
        : classification === "escalated"
          ? followup.escalated(context.lastEscalationQuestion ?? undefined)
          : classification === "partial"
            ? followup[isDoubted ? "doubted" : "partial"](acceptedTermsSummary)
            : classification === "declined"
              ? followup.declined
              : nothingAgreed
                ? followup.leftOpen
                : connected === "mute" || isUnheard
                  ? followup.mute
                  : followup.unconfirmed;
    followupEntry = followup.review(context.venueName, reasonLabel, context.goal);
  } else if (
    classification === "confirmed" &&
    Boolean(etaOrTime || date || context.preferredTime)
  ) {
    followupNeeded = true;
    followupSection = "Waiting";
    followupEntry = [
      context.venueName,
      context.goal,
      reference ? text.reference(reference) : undefined,
      date ? followup.date(date) : undefined,
      etaOrTime ? followup.time(etaOrTime) : undefined,
      priceFact ? followup.price(priceFact.value) : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
  }

  // No pattern reads a price, a time or a code in Italian, so the owner reads the call. Nothing may
  // show only a part of the notes, where an old price could stand without its correction.
  const isQuotedWhole =
    isItalian &&
    classification !== "failed" &&
    classification !== "unanswered" &&
    turns.some(({ speaker }) => speaker === "venue");
  // The open question has its own line in every summary, so notes never repeat it.
  const notesParts: string[] = [];
  const venueQuotes = (label = text.venue) => {
    const chosen = new Set(review?.supportingTurns ?? []);
    if (evidence?.speaker === "venue") chosen.add(evidence.turnIndex);
    const venue = turns.filter((t) => t.speaker === "venue");
    const material = venue.filter((t) => chosen.has(t.turnIndex));
    const quotes = (material.length ? material : venue.slice(-1)).map(wordsOf);
    return quotes.length ? `${label}: ${text.quotes(quotes)}` : undefined;
  };
  if (phoneTask) {
    notesParts.push(verdict === "performed" ? text.performed : text.notPerformed);
    const quote = venueQuotes();
    if (quote) notesParts.push(quote);
  } else if (isQuotedWhole) {
    if (verdict === "agreed") notesParts.push(wentAhead);
    notesParts.push(exchange(turns, text));
    if (verdict === "answered" && classification !== "uncertain") notesParts.push(text.onlyAsked);
    if (classification === "declined" && nothingAgreed) notesParts.push(text.nothingAgreed);
  } else if (
    concern ||
    unchecked ||
    verdict === "changed" ||
    verdict === "agreed" ||
    incompleteQuote ||
    (verdict === "answered" && (!groupEnquiry || !context.mandate))
  ) {
    if (verdict === "agreed") notesParts.push(wentAhead);
    if ((verdict === "answered" || incompleteQuote) && evidence) {
      const included = new Set([evidence.turnIndex, ...(review?.supportingTurns ?? [])]);
      const statements = turns
        .filter((t) => t.speaker === "venue" && included.has(t.turnIndex))
        .map((t) => t.text);
      if (incompleteQuote) {
        for (const condition of selectedConditions)
          if (!included.has(condition.turn)) statements.push(condition.value);
        notesParts.push(`${text.venue}: ${text.quotes([...new Set(statements)])}.`);
      } else notesParts.push(...statements);
      if (classification !== "uncertain") notesParts.push(text.onlyAsked);
    }
    if (verdict === "unverified" || verdict === "changed") {
      notesParts.push(venueQuotes() ?? text.nothingTranscribed);
    } else if (evidence && verdict !== "answered" && !incompleteQuote) {
      const prior = turns[evidence.turnIndex - 1];
      if (prior?.speaker === "assistant") notesParts.push(`${text.assistant}: ${prior.text}`);
      notesParts.push(`${text[evidence.speaker]}: ${evidence.text}`);
    }
    if (groupEnquiry && priceFact)
      notesParts.push(groupPriceNotes(context, priceFact.value, perPerson, minimum, notice));
  } else if (
    groupEnquiry &&
    (classification === "confirmed" || classification === "partial") &&
    priceFact
  ) {
    notesParts.push(groupPriceNotes(context, priceFact.value, perPerson, minimum, notice));
    for (const i of review?.supportingTurns ?? []) {
      const statement = turns[i];
      if (statement?.speaker === "venue" && verdict === "answered")
        notesParts.push(`${text.venue}: ${text.quotes([statement.text])}`);
    }
    if (notesParts.length > 1 && verdict === "answered") notesParts.push(text.onlyAsked);
  } else if (classification === "failed") {
    notesParts.push(
      connected === "mute" ? text.mute : isUnheard ? text.unheard : text.noTranscript,
    );
    if (isUnheard) notesParts.push(venueQuotes()!);
  } else if (classification === "unanswered") {
    if (isMenu || isVoicemail)
      notesParts.push(
        isMenu ? text.menu(context.keysPressed ?? 0, context.keysNotTaken ?? 0) : text.voicemail,
        text.lastHeard(truncateChars(evidence!.text, 300)),
      );
    else notesParts.push(unanswered.notes);
  } else if (classification === "escalated" || (classification === "uncertain" && evidence)) {
    notesParts.push(venueQuotes() ?? text.endedWaiting);
  } else if (classification === "pending_callback" && latestCallbackText) {
    notesParts.push(truncateChars(text.promisedCallback(latestCallbackText), 320));
  } else if (classification === "declined" && latestDeclineText) {
    notesParts.push(venueQuotes(text.venueDeclined)!);
    if (nothingAgreed) notesParts.push(text.nothingAgreed);
  } else if (turns.length > 0) {
    const tail = turns
      .slice(-3)
      .map((t) => `${text[t.speaker]}: ${t.text}`)
      .join(" | ");
    notesParts.push(truncateChars(tail, 320));
  } else {
    notesParts.push(text.finished);
  }

  // The owner reads the time in the venue's words. A pattern may have taken another one from them.
  // So with a day that has no other source.
  for (const said of [dateFact ? undefined : dayTurn, timeTurn])
    if (said && !notesParts.some((part) => part.includes(said.text)))
      notesParts.push(`${text.venue}: ${text.quotes([said.text])}`);

  const listed = (all: string[]) => all.map(asWritten).join(" · ");
  const unsureCodes = [
    doubtful.length && `${text.codesToCheck}: ${listed(doubtful)}.`,
    takenBack.length && `${text.codesTakenBack}: ${listed(takenBack)}.`,
  ]
    .filter(Boolean)
    .join(" ");
  if (unsureCodes) notesParts.unshift(unsureCodes);
  if (codes.length) notesParts.unshift(`${text.codes}: ${listed(codes)}.`);

  // Rule 5: Safe memory gate — ONLY when confirmed with genuine venue evidence!
  let learnedMemory: string | undefined;
  let learnedMemoryProvenance: ProvenanceRecord | undefined;
  if (
    classification === "confirmed" &&
    (lastPositiveVenueTurn >= 0 || venueAcceptedFacts.length > 0)
  ) {
    const factParts = [`Venue "${context.venueName}" phone number is ${context.phoneNumber}.`];
    // The other notes were for this one call, such as when the owner was free.
    if (context.theUsual) {
      factParts.push(`Usual order at ${context.venueName}: ${context.theUsual}.`);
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

  const standing = (() => {
    // Nobody there heard anything that they could act on.
    if (connected === "mute") return "none";
    if (isMenu || isUnheard) return "none";
    if (classification === "unanswered") return undefined;
    if (verdict === "agreed" || commitment === "made" || (concern && concern !== "possible"))
      return "made";
    // These outcomes say that nothing was settled, so they need no separate confirmation.
    const settledNothing = ["changed", "declined", "answered"].includes(verdict);
    const none = commitment ? commitment === "none" : settledNothing;
    return none && !concern && verdict !== "callback" ? "none" : "possible";
  })();

  const acceptedTerms: PhoneErrandAcceptedTerms = {
    ...(reference ? { confirmationReference: reference } : {}),
    ...(etaOrTime ? { etaOrTime } : {}),
    ...(date ? { date } : {}),
    ...(priceFact ? { price: priceFact.value } : {}),
    ...(terms ? { terms } : {}),
    ...(minimum && !isItalian ? { minimum } : {}),
    ...(notice && !isItalian ? { notice } : {}),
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
      (Boolean(concern) ||
        unchecked ||
        verdict === "agreed" ||
        (verdict === "callback" && authorized)),
    ...(standing ? { standing } : {}),
    ...(nothingAgreed
      ? { agreement: "none" as const }
      : concern === "made"
        ? { agreement: "unchecked" as const }
        : isDoubted
          ? { agreement: "doubted" as const }
          : {}),
    errandState,
    missingAnswers: missing,
    facts,
    acceptedTerms,
    ...(reference ? { confirmationReference: reference } : {}),
    ...(referenceTakenBack ? { referenceTakenBack } : {}),
    ...(isHourOpen ? { isHourOpen } : {}),
    ...(isTimeQuoted ? { isTimeQuoted } : {}),
    ...(isDaySettled ? { isDaySettled } : {}),
    ...(etaOrTime ? { etaOrTime } : {}),
    ...(date ? { date } : {}),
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
    ...(differs && !isDoubted ? { remark: differs } : {}),
    ...(unsureCodes ? { unsureCodes } : {}),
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
 *
 * An Italian call's corrections are quoted, not read into fields. Earlier terms stay only in the
 * history then, because an old price, day or code could contradict the quote.
 */
export function mergeAcceptedTerms(
  earlier: PhoneErrandAcceptedTerms | null | undefined,
  incoming: PhoneOutcomeExtraction,
  language?: CallLanguage,
  ownerLocale?: VoiceLocale,
): PhoneErrandAcceptedTerms {
  const spoke = incoming.classification !== "failed" && incoming.classification !== "unanswered";
  const existing: typeof earlier =
    language === "it-IT" && spoke
      ? { facts: earlier?.facts }
      : earlier && (incoming.isHourOpen || incoming.isDaySettled)
        ? withoutTime(earlier)
        : earlier;
  const prevFacts = existing?.facts ?? [];
  const nextFacts = incoming.acceptedTerms.facts ?? [];
  const mergedFacts = [...prevFacts, ...nextFacts].slice(-64);

  const revised = incoming.price && existing?.price && !isSamePrice(incoming.price, existing.price);
  const minimum = incoming.acceptedTerms.minimum ?? (revised ? undefined : existing?.minimum);
  const notice = incoming.acceptedTerms.notice ?? (revised ? undefined : existing?.notice);
  const conditions =
    [minimum, notice].filter(Boolean).join(" · ") ||
    incoming.terms ||
    (revised ? undefined : existing?.terms);
  const confirmationReference =
    incoming.confirmationReference ??
    (incoming.referenceTakenBack ? undefined : existing?.confirmationReference);
  const price = incoming.price ?? carriedPrice(existing?.price, language, ownerLocale);
  const etaOrTime = incoming.etaOrTime ?? (incoming.isTimeQuoted ? undefined : existing?.etaOrTime);
  const merged: PhoneErrandAcceptedTerms = {
    ...(minimum ? { minimum } : {}),
    ...(notice ? { notice } : {}),
    ...(confirmationReference ? { confirmationReference } : {}),
    ...(etaOrTime ? { etaOrTime } : {}),
    ...(existing?.date || incoming.date ? { date: incoming.date ?? existing?.date } : {}),
    ...(price ? { price } : {}),
    ...(conditions ? { terms: conditions } : {}),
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

  const text = errandTexts(ownerLocale).outcome;
  const parts = [
    merged.confirmationReference ? text.reference(merged.confirmationReference) : undefined,
    merged.date,
    merged.etaOrTime,
    merged.price
      ? unitPrice.test(merged.price)
        ? merged.price
        : "total " + merged.price
      : undefined,
    merged.partNumber ? text.part(merged.partNumber) : undefined,
    merged.substitution,
    merged.terms,
  ].filter(Boolean);

  return {
    ...merged,
    ...(parts.length > 0 ? { summary: truncateChars(parts.join(" · "), 560) } : {}),
    ...(mergedFacts.length > 0 ? { facts: mergedFacts } : {}),
  };
}
