import type {
  CallLanguageCatalog,
  PhoneErrandMandate,
  PhoneErrandPolicy,
} from "@overseer/protocol";
import type { ActionDetails } from "./action-review.ts";
import type { OutboundCallBrief } from "./outbound-errand.ts";
import { hasPolicyLimits } from "./phone-errand-policy.ts";

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const ASKED: Record<NonNullable<PhoneErrandMandate["requested"]>[number], string> = {
  price: "the price",
  etaOrTime: "the time",
  date: "the date",
  confirmationReference: "a confirmation number",
  partNumber: "a part number",
  notice: "how much notice they need",
  minimum: "the minimum order",
};
const COMMITMENTS: Record<NonNullable<PhoneErrandPolicy["permittedActions"]>[number], string> = {
  purchase: "a purchase",
  booking: "a booking",
};

const LANGUAGE_NAMES: CallLanguageCatalog<string> = {
  en: "English",
  "es-ES": "Spanish",
  "it-IT": "Italian",
};

const euros = (amount: number) =>
  new Intl.NumberFormat("en-GB", { style: "currency", currency: "EUR" }).format(amount);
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

const moment = (iso: string, timeZone?: string) =>
  new Date(iso).toLocaleString("en-GB", {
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
function terms(policy: PhoneErrandPolicy, action?: PhoneErrandMandate["action"]) {
  const { permittedActions = [], approvedSubstitutions = [], standingPreferences } = policy;
  const limited = hasPolicyLimits(policy);
  const decides =
    limited &&
    action === "transaction" &&
    permittedActions.length > 0 &&
    !standingPreferences?.length;
  const limit = (amount: number | undefined, unset?: string) =>
    amount !== undefined
      ? euros(amount)
      : decides
        ? "Nothing. No amount was set, so whatever costs money comes back to you first."
        : unset;

  const named = approvedSubstitutions.join("\n");
  const replaces = decides && named && policy.allowSubstitutions !== false;
  const accepted = permittedActions.map((permitted) => COMMITMENTS[permitted]).join(" or ");
  return {
    "May agree to": decides
      ? `What the goal says, and ${accepted} within the limits below, without asking you again. Anything else comes back to you first.`
      : limited
        ? "What the goal says. Every price, fee and replacement comes back to you first."
        : "What the goal says. A deposit, a card guarantee, a cancellation charge, an unexpected fee or a replacement comes back to you first.",
    "Spend at most": limit(
      policy.maxBudgetEur,
      limited
        ? "No amount was set. Every price comes back to you first."
        : "No amount was set. The price of what the goal says is fine if it is paid there. Anything to pay in advance comes back to you first.",
    ),
    "Of that in fees": limit(policy.maxFeeEur),
    Replacements: replaces
      ? `${named}\nAny other comes back to you first.`
      : `Each one comes back to you first${named ? `, also these:\n${named}` : "."}`,
  };
}

function hours({
  openMinuteOfDay,
  closeMinuteOfDay,
  timezone,
  daysOfWeek,
}: NonNullable<PhoneErrandPolicy["businessHoursWindow"]>) {
  const days = daysOfWeek?.map((day) => DAYS[day]).join(", ") ?? "any day";
  return `${clock(openMinuteOfDay)} to ${clock(closeMinuteOfDay)} (${knownZone(timezone)}), ${days}`;
}

/** Everything that a phone errand may do, for the owner to approve. What binds them comes first. */
export function errandCard(
  brief: Omit<OutboundCallBrief, "renderedPrompt">,
  retries: { most: number; minutesApart: number },
  policy: PhoneErrandPolicy = {},
): ActionDetails["details"] {
  const { mandate, goal, orderOrDetails, theUsual } = brief;
  const { businessHoursWindow, callbackDeadlineAt } = policy;
  const others = (policy.allowAlternateVenues && !theUsual ? policy.alternateVenues : [])
    ?.filter(({ phoneNumber }) => phoneNumber)
    .toSorted((one, other) => (one.priority ?? 99) - (other.priority ?? 99))
    .map(({ venueName, phoneNumber }) => `${venueName}, ${phoneNumber}`);
  const callsAgain = policy.maxRetryAttempts !== undefined || businessHoursWindow !== undefined;

  const lines: Record<string, string | false | undefined> = {
    Calls: `${brief.venueName}, ${brief.phoneNumber}`,
    Goal: goal,
    ...(mandate?.action === "information"
      ? { "May agree to": "Nothing. It only asks." }
      : mandate?.action === "status"
        ? { "May agree to": "Nothing. It only asks how something stands." }
        : terms(policy, mandate?.action)),
    [`May call instead, if they decline${callsAgain ? " or nobody answers" : ""}`]:
      others?.join("\n"),
    "Order and notes": orderOrDetails !== goal && orderOrDetails,
    "Preferred time": brief.preferredTime,
    Preferences: policy.standingPreferences?.join("\n"),
    "Party size": mandate?.partySize?.toString(),
    "Asks for": mandate?.requested?.map((fact) => ASKED[fact]).join(", "),
    "If they need your name": mandate?.action !== "information" && brief.clientNameForExternalParty,
    When: businessHoursWindow
      ? `Once you approve, but only from ${hours(businessHoursWindow)}. Otherwise when those hours next begin.`
      : "Once you approve.",
    "If nobody answers":
      callsAgain && retries.most > 0
        ? `Up to ${retries.most} more calls to ${others?.length ? "each" : "that"} number, about ${retries.minutesApart} minutes apart.`
        : "No further call to that number.",
    "If they promise to call back and do not":
      retries.most > 0
        ? `Up to ${retries.most} calls to ask how it stands.`
        : "No further call to that number.",
    "Latest time for their call back":
      callbackDeadlineAt &&
      moment(callbackDeadlineAt, businessHoursWindow && knownZone(businessHoursWindow.timezone)),
    Speaks: `${LANGUAGE_NAMES[brief.targetLanguage]}, as ${brief.personaDisplayName}`,
  };
  return Object.entries(lines).flatMap(([label, value]) => (value ? { label, value } : []));
}
