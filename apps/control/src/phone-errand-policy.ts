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

/** Only without limits of the owner's, because those are checked against every charge. */
export const ORDINARY_CHARGES: CallLanguageCatalog<string> = {
  en: "What is normal everywhere is part of it, such as a cover charge, service, luggage in a taxi or how long they wait if somebody is late. Accept it unless the owner has said otherwise, for this call or in general. The owner reads it in the report.",
  "es-ES":
    "Lo que es normal en todas partes va incluido, como el cubierto, el servicio, las maletas en el taxi o cuánto esperan si se llega tarde. Acéptalo, salvo que la clienta haya dicho otra cosa, para esta llamada o en general. La clienta lo lee en el informe.",
  "it-IT":
    "Quello che è normale ovunque fa già parte della richiesta: il coperto, il servizio, le valigie in taxi, quanto aspettano se si arriva tardi. Accettalo pure, a meno che la cliente non abbia detto altro, per questa telefonata o in generale. Lo legge nel resoconto.",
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
 * and a missing, inconsistent or unlisted term leaves the decision with the owner.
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
  if (!policy?.permittedActions?.includes(proposal.action))
    return escalate("The standing policy does not permit this action.");

  if (policy.standingPreferences?.length)
    return escalate("The owner needs to check additional preferences.");
  if (proposal.otherTerms.length > 0) return escalate("The proposal has terms outside the policy.");
  if (proposal.totalEur === null) return escalate("The full price is unknown.");

  const total = toCents(proposal.totalEur);
  const fees = proposal.fees.reduce((sum, fee) => sum + toCents(fee.amountEur), 0);
  if (fees > total) return escalate("The itemized fees exceed the stated total.");
  if (total > toCents(policy.maxBudgetEur ?? 0)) return escalate("The total exceeds the budget.");
  if (fees > toCents(policy.maxFeeEur ?? 0)) return escalate("The fees exceed the fee limit.");

  if (proposal.substitutions.length > 0) {
    const approved = new Set((policy.approvedSubstitutions ?? []).map(itemKey));
    if (
      policy.allowSubstitutions === false ||
      proposal.substitutions.some(({ replacement }) => !approved.has(itemKey(replacement)))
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

/** What a caller for the owner may accept: whatever is ordinary, or only what keeps to her limits. */
export function formatPolicyPromptConstraints(
  policy: PhoneErrandPolicy | null | undefined,
  language: CallLanguage,
): string[] {
  if (!hasPolicyLimits(policy)) return [ORDINARY_CHARGES[language]];
  const proposal =
    language === "it-IT"
      ? "Prima di accettare un prezzo, un supplemento o una sostituzione, manda a `escalate_to_owner` la proposta completa del locale (totale, supplementi, sostituzioni e ogni altra condizione)."
      : language === "es-ES"
        ? "Consulta `escalate_to_owner` con la propuesta completa del local (total, recargos, sustituciones y demás condiciones) antes de aceptar un precio, recargo o sustitución."
        : "Use `escalate_to_owner` with the venue's complete proposal (total, fees, substitutions and any other terms) before accepting a price, fee or substitution.";
  return [`${proposal} ${keepLimitsPrivate(language)}`];
}
