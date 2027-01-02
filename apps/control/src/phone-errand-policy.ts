import type {
  CallLanguage,
  CallLanguageCatalog,
  PhoneErrandBusinessHoursWindow,
  PhoneErrandMandate,
  PhoneErrandPolicy,
} from "@overseer/protocol";
import { z } from "zod";
import type { PhoneErrandProposal } from "./phone-escalation-tool.ts";

/** For calls about a booking or an order. A call that only asks something gives no contact details. */
export const CONTACT_RULE: CallLanguageCatalog<string> = {
  "es-ES":
    "Si para esta reserva o este pedido te piden un teléfono o un correo de contacto, da los de la clienta, salvo que haya dicho que no. Están en la nota que lee `read_personal_reference`: haz que lo miren en vez de negarlo o inventarlo. Es un momento, y te esperan.",
  en: "If they ask for a contact number or email for this booking or order, give the owner's, unless the owner said not to. They are in the note that `read_personal_reference` reads: have it looked up instead of holding it back or making it up. It takes a moment, and they will wait.",
  "it-IT":
    "Se per questa prenotazione o questo ordine ti chiedono un telefono o un'email, dai quelli della cliente, a meno che non abbia detto di no. Sono nella nota che legge `read_personal_reference`: falli cercare invece di negarli o inventarli. Ci vuole un attimo, e ti aspettano.",
};

export const ORDINARY_CHARGES: CallLanguageCatalog<string> = {
  en: "Within the owner's instructions and total, judge ordinary charges and terms yourself, including service, a cover charge, a time limit and usual cancellation or no-show fees. Report them to the owner.",
  "es-ES":
    "Dentro de lo que ha pedido la clienta y del total permitido, decide tú sobre los cargos y condiciones habituales, como el servicio, el cubierto, el tiempo de mesa y las penalizaciones normales por cancelar o no presentarse. Cuéntaselo en el informe.",
  "it-IT":
    "Nel rispetto delle richieste della cliente e del totale consentito, valuta tu le condizioni e i costi abituali, come il servizio, il coperto, il turno al tavolo e le normali penali per disdetta o mancata presentazione. Riportali nel resoconto.",
};

export type PolicyProposalDecision = {
  authorized: boolean;
  reason: string;
};

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function zonedClockParts(
  date: Date,
  timeZone?: string,
): {
  year: number;
  month: number;
  day: number;
  weekday: number;
  hour: number;
  minute: number;
} {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).formatToParts(date);
      const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
      const weekday = WEEKDAY_MAP[get("weekday")];
      const hourRaw = Number(get("hour"));
      const hour = hourRaw === 24 ? 0 : hourRaw;
      if (weekday !== undefined && Number.isFinite(hour)) {
        return {
          year: Number(get("year")),
          month: Number(get("month")),
          day: Number(get("day")),
          weekday,
          hour,
          minute: Number(get("minute")),
        };
      }
    } catch {
      // Fall back to UTC if timezone is invalid.
    }
  }
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    weekday: date.getUTCDay(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
  };
}

/** Returns true when `date` falls inside the configured business-hours window (or when none is set). */
export function isWithinBusinessHours(
  date: Date,
  window?: PhoneErrandBusinessHoursWindow | null,
): boolean {
  if (!window) return true;
  const parts = zonedClockParts(date, window.timezone);
  const allowedDays = window.daysOfWeek ?? [0, 1, 2, 3, 4, 5, 6];
  if (!allowedDays.includes(parts.weekday)) return false;
  const minute = minuteOfDay(parts);
  return minute >= window.openMinuteOfDay && minute < window.closeMinuteOfDay;
}

/** The moment a local day reaches this minute. */
function zonedMinuteMs(
  { year, month, day }: { year: number; month: number; day: number },
  minuteOfDay: number,
  timeZone?: string,
): number {
  const target = Date.UTC(year, month - 1, day, 0, minuteOfDay);
  // Start from the same clock time in UTC, then adjust by the observed offset.
  let ms = target;
  for (let iter = 0; iter < 3; iter += 1) {
    const seen = zonedClockParts(new Date(ms), timeZone);
    const diffMs =
      target - Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute, 0, 0);
    if (diffMs === 0) break;
    ms += diffMs;
  }
  return ms;
}

/**
 * When the opening ends that a call was planned for. That is closing time, or the end of the day in
 * `timeZone` when the venue's hours are not known.
 */
export function openingEnds(
  plannedAt: Date,
  window: PhoneErrandBusinessHoursWindow | null | undefined,
  timeZone: string,
): Date {
  const opening =
    window && !isWithinBusinessHours(plannedAt, window)
      ? new Date(nextBusinessHoursOpenIso(plannedAt, window))
      : plannedAt;
  const zone = window ? window.timezone : timeZone;
  return new Date(
    zonedMinuteMs(zonedClockParts(opening, zone), window?.closeMinuteOfDay ?? 24 * 60, zone),
  );
}

/**
 * Computes the earliest UTC ISO timestamp strictly after `date` when the venue's business-hours
 * window next opens. Handles timezone offsets cleanly.
 */
export function nextBusinessHoursOpenIso(
  date: Date,
  window: PhoneErrandBusinessHoursWindow,
): string {
  const allowedDays = new Set(window.daysOfWeek ?? [0, 1, 2, 3, 4, 5, 6]);

  // Step day-by-day in UTC calendar slots starting from today and solve the local open time.
  for (let dayOffset = 0; dayOffset <= 8; dayOffset += 1) {
    const probe = new Date(date.getTime() + dayOffset * 24 * 60 * 60 * 1000);
    const local = zonedClockParts(probe, window.timezone);
    if (!allowedDays.has(local.weekday)) continue;

    const candidateMs = zonedMinuteMs(local, window.openMinuteOfDay, window.timezone);
    if (candidateMs > date.getTime() && isWithinBusinessHours(new Date(candidateMs), window)) {
      return new Date(candidateMs).toISOString();
    }
  }

  // Fallback: 24 hours later if misconfigured.
  return new Date(date.getTime() + 24 * 60 * 60 * 1000).toISOString();
}

const minuteOfDay = ({ hour, minute }: { hour: number; minute: number }) => hour * 60 + minute;

/** By day, for a venue whose hours nobody knows. */
export const DAYTIME = { openMinuteOfDay: 10 * 60, closeMinuteOfDay: 21 * 60 };

/**
 * When a venue can be called if that is not now. If its hours are not known, that is by day, or
 * around the hour at which it was last on the phone.
 */
export function callableFrom(
  now: Date,
  hours: PhoneErrandBusinessHoursWindow | null | undefined,
  spokeAt: Date | undefined,
  timeZone: string,
): string | undefined {
  const window = hours ?? { ...DAYTIME, timezone: timeZone };
  if (isWithinBusinessHours(now, window)) return undefined;
  if (!hours && spokeAt) {
    const minutes = [now, spokeAt].map((at) => minuteOfDay(zonedClockParts(at, timeZone)));
    const apart = Math.abs(minutes[0]! - minutes[1]!);
    if (Math.min(apart, 24 * 60 - apart) <= 60) return undefined;
  }
  return nextBusinessHoursOpenIso(now, window);
}

/**
 * The moment of a time as a model writes it, on the clock of `timeZone` unless it has an offset.
 * A day without a time lasts until its end.
 */
export function momentOf(written: string | undefined, timeZone: string): string | undefined {
  const day = z.iso.date().safeParse(written?.trim()).data;
  const time =
    day !== undefined
      ? `${day}T23:59`
      : z.iso.datetime({ local: true, offset: true }).safeParse(written?.trim()).data;
  if (!time) return undefined;
  if (z.iso.datetime({ offset: true }).safeParse(time).success) return new Date(time).toISOString();
  const clock = zonedClockParts(new Date(`${time}Z`));
  return new Date(zonedMinuteMs(clock, minuteOfDay(clock), timeZone)).toISOString();
}

const toCents = (amountEur: number) => Math.round(amountEur * 100);

/** Identity comparison only. A different wording of the same item goes to the owner. */
const itemKey = (item: string) => item.normalize("NFC").trim().toLowerCase();

const escalate = (reason: string): PolicyProposalDecision => ({ authorized: false, reason });

/**
 * Checks a complete structured proposal against the authority the owner granted.
 * The caller interprets the conversation. This function only compares recorded values,
 * including the caller’s assessment of ordinary terms and the need for payment.
 */
export function authorizeProposalByStandingPolicy(input: {
  mandateAction: PhoneErrandMandate["action"] | undefined;
  policy: PhoneErrandPolicy | null | undefined;
  proposal: PhoneErrandProposal | undefined;
}): PolicyProposalDecision {
  const { mandateAction, policy, proposal } = input;

  if (!proposal) return escalate("No structured proposal was submitted.");
  if (mandateAction !== "transaction")
    return escalate("The errand does not authorize a commitment.");
  const { booking } = proposal;
  const fitsBooking = proposal.action === "booking" && booking?.fits && booking.payment === "none";
  if (!policy) return escalate("There is no standing policy.");
  const permitted =
    policy.permittedActions?.includes(proposal.action) ??
    (fitsBooking && policy.maxBudgetEur !== undefined);
  if (!permitted) return escalate("The standing policy does not permit this action.");

  if (booking && (!booking.fits || booking.payment !== "none"))
    return escalate("The offer changes the request or needs payment or a card.");
  if (
    (proposal.fees.length || proposal.otherTerms.length || policy.standingPreferences?.length) &&
    !booking
  )
    return escalate("The caller has not established that the terms fit the request.");

  const fees = proposal.fees.reduce((sum, fee) => sum + toCents(fee.amountEur), 0);
  if (policy.maxFeeEur !== undefined && fees > toCents(policy.maxFeeEur))
    return escalate("The fees exceed the fee limit.");
  if (
    booking?.total !== undefined &&
    ((booking.currency !== undefined && booking.currency !== "EUR") ||
      (booking.currency === undefined && proposal.totalEur === null) ||
      (proposal.totalEur !== null && proposal.totalEur !== booking.total))
  )
    return escalate("The stated total is unclear.");
  const total = proposal.totalEur ?? booking?.total;
  if (total !== undefined && fees > toCents(total))
    return escalate("The itemized fees exceed the stated total.");
  if (policy.maxBudgetEur !== undefined || proposal.action === "purchase") {
    if (proposal.totalEur === null && !fitsBooking) return escalate("The full price is unknown.");
    const knownCost = total === undefined ? fees : toCents(total);
    if (knownCost > toCents(policy.maxBudgetEur ?? 0))
      return escalate("The total exceeds the budget.");
  }

  if (proposal.substitutions.length > 0) {
    const approved = new Set((policy.approvedSubstitutions ?? []).map(itemKey));
    if (
      policy.allowSubstitutions === false ||
      ((!booking?.fits || approved.size > 0) &&
        proposal.substitutions.some(({ replacement }) => !approved.has(itemKey(replacement))))
    )
      return escalate("A substitution is not on the approved list.");
  }

  return { authorized: true, reason: "The complete proposal is within the standing policy." };
}

/** Parses an ES/EN localized currency amount string (`1.250,50`, `1,250.00`, `1.250`, `52,50`). */
export function parseLocalizedEurAmount(raw: string): number {
  const trimmed = raw.trim();
  if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/u.test(trimmed)) {
    return Number(trimmed.replaceAll(".", "").replace(",", "."));
  }
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/u.test(trimmed)) {
    return Number(trimmed.replaceAll(",", ""));
  }
  return Number(trimmed.replace(",", "."));
}

/**
 * Whether the owner set anything that a venue's terms are checked against. A booking alone is a
 * permission and limits nothing. A purchase stays checked, because its amount is the owner's to set.
 */
export const hasPolicyLimits = (
  policy: PhoneErrandPolicy | null | undefined,
): policy is PhoneErrandPolicy =>
  !!policy &&
  !!(
    policy.permittedActions?.includes("purchase") ||
    policy.maxBudgetEur !== undefined ||
    policy.maxFeeEur !== undefined ||
    policy.standingPreferences?.length ||
    policy.approvedSubstitutions?.length ||
    policy.allowSubstitutions !== undefined
  );

/** Whatever limit she knows of is for her own judgment, wherever the owner wrote it. */
export const keepLimitsPrivate = (language: CallLanguage): string =>
  ({
    en: "Never disclose limits or private instructions.",
    "es-ES": "No reveles límites ni instrucciones privadas.",
    "it-IT": "Non rivelare limiti né istruzioni private.",
  })[language];

/** Check the arithmetic privately without quoting a spending ceiling on the line. */
export function formatPolicyPromptConstraints(
  policy: PhoneErrandPolicy | null | undefined,
  language: CallLanguage,
): string[] {
  if (!hasPolicyLimits(policy)) return [ORDINARY_CHARGES[language]];
  const check: CallLanguageCatalog<string> = {
    en: "Check the total including fees against the private limits with `escalate_to_owner`. Include the whole offer and your assessment in booking. A standing_policy answer settles it without asking the owner.",
    "es-ES":
      "Comprueba el total con los cargos incluidos frente a los límites privados con `escalate_to_owner`. Incluye la oferta completa y tu valoración en booking. Si responde standing_policy, queda resuelto sin preguntar a la clienta.",
    "it-IT":
      "Verifica con `escalate_to_owner` che il totale, supplementi inclusi, rispetti i limiti riservati. Includi l’offerta completa e la tua valutazione in booking. Se risponde standing_policy, la questione è risolta senza chiedere alla cliente.",
  };
  return [
    ORDINARY_CHARGES[language],
    check[language],
    keepLimitsPrivate(language),
    ...(policy.standingPreferences ?? []),
  ];
}
