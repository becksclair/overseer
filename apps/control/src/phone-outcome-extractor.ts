import type {
  CallLanguage,
  CallLanguageCatalog,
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
  /** These answers stay in the exchange. They supersede only the corresponding earlier terms. */
  quotedFields?: readonly AnswerKey[];
  withdrawnTerms?: ErrandReview["withdrawnTerms"];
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

/** Apply the same withdrawals when counting answers and when saving them. */
function remainingTerms(
  earlier: PhoneErrandAcceptedTerms | null | undefined,
  {
    withdrawnTerms,
    isHourOpen,
    isDaySettled,
  }: Pick<PhoneOutcomeExtraction, "withdrawnTerms" | "isHourOpen" | "isDaySettled">,
) {
  if (!earlier) return;
  const kept = { ...earlier };
  for (const field of withdrawnTerms ?? []) delete kept[field];
  if (isHourOpen || isDaySettled || withdrawnTerms?.includes("date")) {
    delete kept.date;
    delete kept.etaOrTime;
  }
  if (withdrawnTerms?.includes("minimum") || withdrawnTerms?.includes("notice")) delete kept.terms;
  if (withdrawnTerms?.includes("price")) {
    delete kept.minimum;
    delete kept.notice;
    delete kept.terms;
  }
  return kept;
}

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
  for (const clause of normalized.split(/(?<=[.!?;])\s*|,\s+/u)) {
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

const unitPrice = / (?:por (?:persona|comensal|cabeza)|per person|a persona)$/iu;
/** Overseer adds the unit in the owner's language, which can have changed since. */
const withAnyUnit = (price: string) => price.replace(unitPrice, " each");
const isSamePrice = (price: string, earlier?: string) =>
  earlier !== undefined && withAnyUnit(price) === withAnyUnit(earlier);
/**
 * An earlier price in the owner's language of today. The venue speaks that of the call, so a unit in
 * another one is Overseer's own wording. One in the language of the call can be the venue's and stays.
 */
function carriedPrice(price?: string, language?: CallLanguage, ownerLocale?: VoiceLocale) {
  const unit = / (?:per person|por persona|a persona)$/u.exec(price ?? "");
  if (!price || !unit || !language || unit[0] === errandTexts(language).outcome.each(""))
    return price;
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

// Only render clock and calendar notation. The review decides which turn answers the question.
const clockHour =
  "(?:una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|(?:[01]?[0-9]|2[0-3])(?::[0-5][0-9])?)";
const clock = clockHour + "(?: y (?:cuarto|media)| menos cuarto)?";
const pickupRange = new RegExp(
  "\\bentre las " + clock + " y las " + clock + "\\b(?!:| (?:y|menos)\\b)",
  "giu",
);
const timeRange =
  /\b(?:de|from|dalle)\s+(\d{1,2}:[0-5]\d)\s+(?:a|to|alle)\s+(\d{1,2}:[0-5]\d)\b/giu;
const clockTime =
  /\b(?:(?:in|en) \d+ (?:minutes?|minutos?|hours?|horas?)|(?:(?:at|by|a las|para las|sobre las)\s+)?(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*(?:am|pm))?)\b/giu;
const calendarDate =
  /\b(?:\d{4}-\d{2}-\d{2}|(?:el\s+)?(?:lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)(?:\s+\d{1,2}(?:\s+de\s+[a-záéíóúñ]+)?)?|(?:next\s+|this\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+\d{1,2}(?:st|nd|rd|th)?)?|\d{1,2}\s+de\s+(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)|(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2}(?:st|nd|rd|th)?)\b/giu;

function normalizeUtcIso(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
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
): Array<{ field: SpeakerAttributedFactField; value: string; selected?: boolean }> {
  const found: Array<{ field: SpeakerAttributedFactField; value: string }> = [];
  const pushAll = (field: SpeakerAttributedFactField, values: string[]) => {
    for (const value of values) found.push({ field, value });
  };
  pushAll("confirmation_ref", jobTickets(turn.text));
  pushAll("confirmation_ref", extractMatches(CONFIRMATION_REF_RE, turn.text, 1));
  pushAll("part_number", extractMatches(PART_NUMBER_RE, turn.text, 1));
  if (turn.speaker === "assistant") pushAll("price", extractMatches(PRICE_RE, turn.text));
  const times = extractMatches(pickupRange, turn.text);
  const ranges = [...turn.text.matchAll(timeRange)];
  if (times.length) pushAll("eta_or_time", times);
  else if (ranges.length)
    pushAll(
      "eta_or_time",
      ranges.map((m) => m[1] + " – " + m[2]),
    );
  else pushAll("eta_or_time", extractMatches(clockTime, turn.text));
  pushAll("date", extractMatches(calendarDate, turn.text));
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

const conditionPattern = {
  minimum: minimumDiners,
  notice: advanceNotice,
};
const numberAndDateReader = {
  facts: extractFactsFromTurn,
  appointment: appointmentUpdate,
  conditions: conditionPattern,
};
const readers = {
  en: numberAndDateReader,
  "es-ES": numberAndDateReader,
  "it-IT": undefined,
} satisfies CallLanguageCatalog<typeof numberAndDateReader | undefined>;
const readerFor = (language?: CallLanguage | null) =>
  language === null ? undefined : readers[language ?? "en"];

/** Prices the review can identify individually. Otherwise it can cite the venue's own words. */
export function quoteCandidates(
  turns: readonly Pick<TranscriptTurn, "speaker" | "text">[],
  mandate?: PhoneErrandMandate,
  language?: CallLanguage | null,
) {
  const prices: QuoteCandidate[] = [];
  const reader = readerFor(language);
  const readbacks =
    reader && mandate?.action === "information" && mandate.requested?.includes("price")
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
      const explicit = reader
        ? amountsInSegment(segment, prices.findLast((p) => p.readbackTurn === undefined)?.value)
        : extractMatches(PRICE_RE, segment);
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

const conditionKinds = ["minimum", "notice"] as const;
export function conditionCandidates(
  turns: readonly Pick<TranscriptTurn, "speaker" | "text">[],
  includeClauses = true,
  forReview = false,
  language?: CallLanguage | null,
) {
  const patterns = readerFor(language)?.conditions;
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
          patterns &&
          [...spans].every((v) => v.length <= 360) &&
          [...text.matchAll(new RegExp(patterns[kind].source, "giu"))].length <= 1;
        for (const value of spans) {
          if (forReview && value.length > 360) continue;
          const excerpt = single && kind === "notice" && patterns[kind].exec(value)?.[0];
          conditions.push({ kind, turn, value, ...(excerpt && excerpt !== value && { excerpt }) });
        }
        if (single) continue;
      }
      if (!patterns) continue;
      for (const match of text.matchAll(new RegExp(patterns[kind].source, "giu"))) {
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
    const words = last?.speaker === turn.speaker ? turn.text.trim() : wordsOf(turn);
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
    // A neighbouring spoken letter can look like part of an otherwise literal code.
    const literal = [...text.matchAll(/\b(?=[A-Z0-9-]*\d)[A-Z0-9]+(?:-[A-Z0-9]+)+\b/giu)]
      .map(([form]) => form.toUpperCase())
      .filter((form) => /[A-Z]/u.test(form));
    const said = [...read(text), ...literal.map(plainCode)];
    for (const form of literal) forms.set(plainCode(form), form);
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

export function codeCandidates(
  turns: Parameters<typeof spokenCodes>[0],
  known: KnownCodes & { language?: CallLanguage },
) {
  const { codes, endings } = spokenCodes(turns, known);
  return [...new Set([...codes, ...endings])];
}

/** The same questions on a placed call and on a callback, using the evidence available here. */
export function reviewEvidence(
  turns: Parameters<typeof spokenCodes>[0],
  mandate: PhoneErrandMandate | undefined,
  context: KnownCodes,
) {
  const { facts: _facts, summary, ...earlierTerms } = context.previousTerms ?? {};
  return {
    earlierTerms,
    prices: quoteCandidates(turns, mandate),
    codes: codeCandidates(turns, context),
    statedFields: [
      "date",
      "etaOrTime",
      "confirmationReference",
      "partNumber",
      "address",
      "terms",
      "substitution",
      ...(mandate?.requested?.includes("price") || earlierTerms.price ? ["price" as const] : []),
    ] satisfies StatedField[],
    previousTerms: summary ?? earlierTerms.price,
    conditions: mandate?.requested?.some(
      (key) => key === "minimum" || key === "notice" || key === "price",
    )
      ? conditionCandidates(turns, true, true)
      : [],
  };
}

const isPiece = (code: string, others: readonly string[]) =>
  others.some((other) => other !== code && other.includes(code));

/** The codes to report. A piece of a longer one is not a code of its own. */
function reviewedCodes(
  reviewed: NonNullable<NonNullable<PhoneOutcomeExtractionContext["review"]>["codes"]>,
  turns: readonly TranscriptTurn[],
  context: PhoneOutcomeExtractionContext,
  reader: typeof numberAndDateReader | undefined,
) {
  const owners = ownersCodes(context);
  const found = foundCodes(turns, context);
  const { codes: spoken, forms } = spokenCodes(turns, context);
  if (!reader) {
    const written = new Set(
      turns.flatMap(({ text }) =>
        (text.match(/\b[A-Z0-9]+(?:-[A-Z0-9]+)*\b/giu) ?? []).map(plainCode),
      ),
    );
    written.add(plainCode(context.previousTerms?.confirmationReference));
    reviewed = reviewed.filter(({ code }) => written.has(code));
  }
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
  const venueLanguage = context.review?.venueLanguage;
  const language = venueLanguage === undefined ? context.language : venueLanguage;
  const reader = readerFor(language);
  const groupEnquiry =
    !transactional &&
    (Boolean(context.mandate?.partySize && requested.includes("price")) ||
      (!context.mandate && context.review?.verdict === "answered"));
  const knownCodes = new Set(
    [...context.goal.split(/[^a-z0-9-]+/iu), ...jobTickets(context.goal)].map(sameTicket),
  );
  const selectedPrice = context.review?.price;
  const candidates =
    selectedPrice !== undefined ? quoteCandidates(turns, context.mandate, language) : [];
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
  // A number proposed by a word reader is only a quote when the review could not identify
  // that language. A conflicting literal amount still leaves the price open.
  const quotedAmount =
    !reader &&
    !candidates.length &&
    selectedPrice &&
    context.review?.stated?.price === selectedPrice.turn;
  const conflictingOffer =
    Boolean(selectedPrice && !selectedOffer && !quotedAmount) ||
    (requested.includes("price") && candidates.length > 0 && !selectedOffer);
  const facts: SpeakerAttributedFact[] = [];
  const lastAcceptedValueByField = new Map<SpeakerAttributedFactField, string>();
  const review = context.review;
  const availableConditions = review?.conditions
    ? conditionCandidates(turns, true, false, language)
    : [];
  const selectedConditions = availableConditions.filter(({ kind, turn, value }) => {
    const chosen = review?.conditions?.[kind];
    return chosen?.turn === turn && chosen.value === value;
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
    const rawFacts = reader?.facts(turn) ?? [];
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

    if (groupEnquiry && reader?.conditions && turn.speaker === "venue") {
      for (const condition of selectedConditions) {
        if (condition.turn === turn.turnIndex && selectedOffer)
          rawFacts.push({ field: "terms", value: condition.value });
      }
    }
    if (appointment && reader) {
      for (let i = rawFacts.length - 1; i >= 0; i--) {
        if (["date", "eta_or_time", "confirmation_ref"].includes(rawFacts[i]!.field))
          rawFacts.splice(i, 1);
      }
      rawFacts.push(...reader.appointment(appointmentFragment(turns, turn), context));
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
    // A branch or a condition is a statement, not an address or policy inferred from its wording.
    for (const field of ["address", "terms", "substitution"] as const) {
      if (review?.stated?.[field] !== turn.turnIndex) continue;
      const value = context.scrubbedTurns?.[turn.turnIndex]?.text;
      if (value && value.length <= (field === "terms" ? 400 : 240)) rawFacts.push({ field, value });
    }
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

  /** Facts that the review found in the venue's words. They are quoted, not rewritten as fields. */
  const stated = review && review.verdict !== "unverified" ? review.stated : undefined;
  const { codes, doubtful, takenBack, asWritten } = reviewedCodes(
    review?.codes ?? [],
    turns,
    context,
    reader,
  );
  if (facts.some((fact) => fact.field === "confirmation_ref") && (review?.codes || stated)) {
    // The reviewer knows about later corrections, so it can rule out a reference found above. Only
    // the first group of a spaced-out code may have been found.
    const judged = codeCandidates(turns, context);
    const reported = review?.codes?.map(({ code }) => code) ?? [];
    for (const fact of facts) {
      const code = plainCode(fact.value);
      if (
        fact.field === "confirmation_ref" &&
        !codes.includes(code) &&
        ((review?.codes && judged.includes(code)) ||
          isPiece(code, reported) ||
          (stated && stated.confirmationReference !== fact.turnIndex))
      )
        fact.acceptedByVenue = false;
    }
  }
  const referenceTakenBack = takenBack.includes(
    plainCode(context.previousTerms?.confirmationReference),
  );
  const reference =
    latestAccepted("confirmation_ref")?.value ??
    ((referenceTakenBack || stated?.confirmationReference !== undefined) && codes.length === 1
      ? asWritten(codes[0]!)
      : undefined);
  const timeTurn = turns[stated?.etaOrTime ?? -1];
  // The review looked for the time. What a pattern takes for one in another turn is something else,
  // or was corrected since. An appointment has a reading of its own, also if only its time is asked.
  const isReviewed = !!stated && (!reading || reading.appointment === "none");
  const isTimeReviewed = isReviewed && (requested.includes("etaOrTime") || !!timeTurn);
  const dayTurn = turns[stated?.date ?? -1];
  if (isReviewed) {
    for (const [field, cited] of [
      ["date", dayTurn],
      ["eta_or_time", timeTurn],
    ] as const) {
      const matches = facts.filter((fact) => fact.field === field && fact.speaker === "venue");
      const ambiguous = matches.filter((fact) => fact.turnIndex === cited?.turnIndex).length > 1;
      for (const fact of matches)
        if (
          ambiguous ||
          fact.turnIndex !== cited?.turnIndex ||
          verdict === "changed" ||
          verdict === "declined"
        )
          fact.acceptedByVenue = false;
    }
  }
  const etaFact = latestAccepted("eta_or_time");
  const dateFact = latestAccepted("date");
  const priceFact = latestAccepted("price");
  if (stated)
    for (const fact of facts)
      if (fact.field === "part_number" && fact.turnIndex !== stated.partNumber)
        fact.acceptedByVenue = false;
  const partNumberFact = latestAccepted("part_number");
  const quotedFields: AnswerKey[] = [];
  if (stated?.price !== undefined && !priceFact) quotedFields.push("price");
  if (stated?.partNumber !== undefined && !partNumberFact) quotedFields.push("partNumber");
  if (stated?.confirmationReference !== undefined && !reference && !codes.length)
    quotedFields.push("confirmationReference");
  const quotedPrice = quotedFields.includes("price");
  // What no pattern finds is kept in the venue's words, unless it was only offered. It is saved
  // beside the report, so it comes from what was scrubbed for it. What is too long to be saved
  // stands in the notes alone, and what was known earlier still gives way to it.
  const isQuotable =
    isReviewed && (verdict === "agreed" || (verdict === "answered" && !transactional));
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
  // An offered alternative can leave the original booking intact. Only the review knows
  // whether the venue also withdrew it, including on calls that did not settle a new slot.
  const withdrawnTerms = verdict === "unverified" ? undefined : review?.withdrawnTerms;
  const previousTerms = remainingTerms(context.previousTerms, {
    withdrawnTerms,
    isHourOpen,
    isDaySettled,
  });
  const perPerson = groupEnquiry
    ? facts.findLast((f) => f.field === "price" && f.acceptedByVenue && unitPrice.test(f.value))
        ?.value
    : undefined;
  const termsFact = groupEnquiry ? undefined : latestAccepted("terms");
  const lastCondition = (kind: (typeof conditionKinds)[number]) =>
    selectedConditions.findLast((c) => c.kind === kind)?.value;
  const sameQuote =
    !quotedPrice &&
    (!priceFact || isSamePrice(priceFact.value, context.previousTerms?.price)) &&
    !conflictingOffer &&
    selectedPrice !== null;
  const previous = sameQuote ? previousTerms : undefined;
  const minimum =
    lastCondition("minimum") ??
    (review?.conditions?.minimum === null ? undefined : previous?.minimum);
  const notice =
    lastCondition("notice") ?? (review?.conditions?.notice === null ? undefined : previous?.notice);
  const conditionsOnlyQuoted = quotedPrice || !reader?.conditions;
  const terms = [
    ...new Set(
      [...(conditionsOnlyQuoted ? [] : [minimum, notice]), termsFact?.value].filter(Boolean),
    ),
  ].join(" · ");
  const addressFact = latestAccepted("address");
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
  const isGiven = (key: AnswerKey) =>
    (!!stated && turns[stated[key] ?? -1]?.speaker === "venue") || !!answers[key];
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

  // The reviewer distinguishes the promise from other dates and corrected waits on the call.
  const wait = review?.callbackWithin ? review.callbackWithin * 60_000 : DEFAULT_CALLBACK_WINDOW_MS;
  const callbackExpectedUntil =
    classification === "pending_callback"
      ? (normalizeUtcIso(context.callbackDeadlineAt) ??
        new Date(Date.parse(observedAt) + wait).toISOString())
      : undefined;
  const promised =
    verdict === "callback" && evidence
      ? context.scrubbedTurns?.[evidence.turnIndex]?.text
      : undefined;
  // A longer promise stays in full in the exchange. Keep it out of the shared follow-up note.
  const callbackWindowText = promised && promised.length <= 200 ? promised : undefined;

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
  if (addressFact) summaryParts.push(addressFact.value);
  if (partNumberFact) summaryParts.push(text.part(partNumberFact.value));
  if (substitutionFact) summaryParts.push(substitutionFact.value);
  if (terms) summaryParts.push(terms);
  const acceptedTermsSummary =
    summaryParts.length > 0 ? truncateChars(summaryParts.join(" · "), 560) : undefined;

  const missingWords = missing.map((answer) => text.missing[answer]);
  const allMissing = text.and(missingWords);
  let openQuestion: string | undefined;
  if (classification === "pending_callback") {
    openQuestion = missing.length
      ? text.awaiting(allMissing, context.venueName)
      : text.awaitingAbout(context.venueName, context.goal);
  } else if (classification === "escalated") {
    openQuestion = context.lastEscalationQuestion ?? text.needsOwner;
  } else if (classification === "partial") {
    if (missing.length && groupEnquiry && (verdict === "answered" || verdict === "partial"))
      openQuestion = text.stillMissing(allMissing);
    else if (
      verdict === "partial" &&
      evidence &&
      turns.length === 1 &&
      text.partialOpen(evidence.text).length <= 560
    )
      openQuestion = text.partialOpen(evidence.text);
    else openQuestion = text.partialFrom(context.venueName);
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
      followup.awaiting,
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

  const notesParts: string[] = [];
  const venueQuotes = () => {
    const chosen = new Set(review?.supportingTurns ?? []);
    if (evidence?.speaker === "venue") chosen.add(evidence.turnIndex);
    const venue = turns.filter((t) => t.speaker === "venue");
    const material = venue.filter((t) => chosen.has(t.turnIndex));
    const quotes = (material.length ? material : venue.slice(-1)).map(wordsOf);
    return quotes.length ? `${text.venue}: ${text.quotes(quotes)}` : undefined;
  };
  if (phoneTask) {
    notesParts.push(verdict === "performed" ? text.performed : text.notPerformed);
    const quote = venueQuotes();
    if (quote) notesParts.push(quote);
  } else if (
    groupEnquiry &&
    !quotedFields.length &&
    (classification === "confirmed" || classification === "partial") &&
    priceFact
  ) {
    notesParts.push(
      groupPriceNotes(
        { ...context, language: language ?? undefined },
        priceFact.value,
        perPerson,
        minimum,
        notice,
      ),
    );
    if (!context.mandate || requested.some((field) => field !== "price")) {
      notesParts.push(exchange(turns, text));
    } else {
      for (const i of review?.supportingTurns ?? []) {
        const statement = turns[i];
        if (statement?.speaker === "venue" && verdict === "answered")
          notesParts.push(`${text.venue}: ${text.quotes([statement.text])}`);
      }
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
        text.lastHeard(evidence!.text),
      );
    else notesParts.push(unanswered.notes);
  } else if (
    verdict === "agreed" &&
    !quotedFields.length &&
    !review?.supportingTurns?.length &&
    isTimeReviewed &&
    !appointment &&
    !read &&
    (date || etaOrTime) &&
    requested.every((key) => key === "etaOrTime")
  ) {
    notesParts.push(wentAhead);
    for (const said of new Set([timeTurn, evidence])) {
      if (said) notesParts.push(`${text.venue}: ${text.quotes([said.text])}`);
    }
  } else if (turns.some(({ speaker }) => speaker === "venue")) {
    if (verdict === "agreed") notesParts.push(wentAhead);
    notesParts.push(exchange(turns, text));
    if (verdict === "answered" && classification !== "uncertain") notesParts.push(text.onlyAsked);
    if (classification === "declined" && nothingAgreed) notesParts.push(text.nothingAgreed);
  } else {
    notesParts.push(text.nothingTranscribed);
  }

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
    ...(minimum && !conditionsOnlyQuoted ? { minimum } : {}),
    ...(notice && !conditionsOnlyQuoted ? { notice } : {}),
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
    ...(quotedFields.length ? { quotedFields } : {}),
    ...(referenceTakenBack ? { referenceTakenBack } : {}),
    ...(withdrawnTerms?.length ? { withdrawnTerms } : {}),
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
    ...(callbackWindowText ? { callbackWindowText } : {}),
    ...(callbackExpectedUntil ? { callbackExpectedUntil } : {}),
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
 * A quoted answer replaces just that field. Price-dependent conditions follow the price.
 */
export function mergeAcceptedTerms(
  earlier: PhoneErrandAcceptedTerms | null | undefined,
  incoming: PhoneOutcomeExtraction,
  language?: CallLanguage,
  ownerLocale?: VoiceLocale,
): PhoneErrandAcceptedTerms {
  const spoke = incoming.classification !== "failed" && incoming.classification !== "unanswered";
  const existing = remainingTerms(earlier, incoming);
  const replaced = (key: AnswerKey) => spoke && incoming.quotedFields?.includes(key);

  const revised =
    replaced("price") ||
    (incoming.price && existing?.price && !isSamePrice(incoming.price, existing.price));
  const minimum = incoming.acceptedTerms.minimum ?? (revised ? undefined : existing?.minimum);
  const notice = incoming.acceptedTerms.notice ?? (revised ? undefined : existing?.notice);
  const conditions =
    [minimum, notice].filter(Boolean).join(" · ") ||
    incoming.terms ||
    (revised ? undefined : existing?.terms);
  const confirmationReference =
    incoming.confirmationReference ??
    (incoming.referenceTakenBack || replaced("confirmationReference")
      ? undefined
      : existing?.confirmationReference);
  const price =
    incoming.price ??
    (replaced("price") ? undefined : carriedPrice(existing?.price, language, ownerLocale));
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
    ...((existing?.partNumber && !replaced("partNumber")) || incoming.partNumber
      ? { partNumber: incoming.partNumber ?? existing?.partNumber }
      : {}),
    ...(existing?.substitution || incoming.substitution
      ? { substitution: incoming.substitution ?? existing?.substitution }
      : {}),
    ...(existing?.deliveryWindow ? { deliveryWindow: existing.deliveryWindow } : {}),
  };

  // The attempt keeps its own history. Only evidence of terms that still stand belongs here.
  const current = {
    confirmation_ref: merged.confirmationReference,
    date: merged.date,
    eta_or_time: merged.etaOrTime,
    price: merged.price,
    part_number: merged.partNumber,
    address: merged.address,
    terms: merged.terms,
    substitution: merged.substitution,
    callback_promise: undefined,
    decline_reason: undefined,
  };
  const prevFacts =
    existing?.facts?.filter(
      ({ field, value }) =>
        current[field] === value || (field === "terms" && (minimum === value || notice === value)),
    ) ?? [];
  const mergedFacts = [...prevFacts, ...(incoming.acceptedTerms.facts ?? [])].slice(-64);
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
    merged.address,
    merged.substitution,
    merged.terms,
  ].filter(Boolean);

  return {
    ...merged,
    ...(parts.length > 0 ? { summary: truncateChars(parts.join(" · "), 560) } : {}),
    ...(mergedFacts.length > 0 ? { facts: mergedFacts } : {}),
  };
}
