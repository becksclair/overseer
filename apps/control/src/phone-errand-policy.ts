import type { PhoneErrandBusinessHoursWindow, PhoneErrandPolicy } from "@overseer/protocol";

export type PolicyActionProposal =
  | { kind: "price"; amountEur: number; description?: string }
  | { kind: "fee"; amountEur: number; description?: string }
  | { kind: "substitution"; item: string; amountEur?: number; description?: string }
  | { kind: "preference"; description: string };

export type PolicyActionDecision = {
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

function normalizeText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const PREF_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "only",
  "para",
  "con",
  "por",
  "las",
  "los",
  "una",
  "uno",
  "del",
  "que",
]);

function distinctiveTokens(value: string): string[] {
  return [
    ...new Set(
      normalizeText(value)
        .split(" ")
        .filter((token) => token.length >= 3 && !PREF_STOPWORDS.has(token)),
    ),
  ];
}

function zonedClockParts(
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
  const minuteOfDay = parts.hour * 60 + parts.minute;
  return minuteOfDay >= window.openMinuteOfDay && minuteOfDay < window.closeMinuteOfDay;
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
  const openHour = Math.floor(window.openMinuteOfDay / 60);
  const openMinute = window.openMinuteOfDay % 60;

  // Step day-by-day in UTC calendar slots starting from today and solve the local open time.
  for (let dayOffset = 0; dayOffset <= 8; dayOffset += 1) {
    const probe = new Date(date.getTime() + dayOffset * 24 * 60 * 60 * 1000);
    const local = zonedClockParts(probe, window.timezone);
    if (!allowedDays.has(local.weekday)) continue;

    // Initial guess: construct UTC date with the target local Y-M-D H:M, then adjust by observed offset.
    let candidateMs = Date.UTC(local.year, local.month - 1, local.day, openHour, openMinute, 0, 0);
    for (let iter = 0; iter < 3; iter += 1) {
      const obs = zonedClockParts(new Date(candidateMs), window.timezone);
      const obsUtcEquivalent = Date.UTC(
        obs.year,
        obs.month - 1,
        obs.day,
        obs.hour,
        obs.minute,
        0,
        0,
      );
      const targetUtcEquivalent = Date.UTC(
        local.year,
        local.month - 1,
        local.day,
        openHour,
        openMinute,
        0,
        0,
      );
      const diffMs = targetUtcEquivalent - obsUtcEquivalent;
      if (diffMs === 0) break;
      candidateMs += diffMs;
    }

    if (candidateMs > date.getTime() && isWithinBusinessHours(new Date(candidateMs), window)) {
      return new Date(candidateMs).toISOString();
    }
  }

  // Fallback: 24 hours later if misconfigured.
  return new Date(date.getTime() + 24 * 60 * 60 * 1000).toISOString();
}

/** Evaluates a concrete action proposal against the errand's standing owner policy. */
export function evaluateErrandPolicyAction(
  policy: PhoneErrandPolicy | null | undefined,
  proposal: PolicyActionProposal,
): PolicyActionDecision {
  if (!policy) {
    return { authorized: false, reason: "No standing policy configured for this errand." };
  }

  if (proposal.kind === "price") {
    if (policy.maxBudgetEur === undefined) {
      return { authorized: false, reason: "No standing maxBudgetEur authorized." };
    }
    if (proposal.amountEur <= policy.maxBudgetEur) {
      return {
        authorized: true,
        reason: `Quoted price ${proposal.amountEur} € is within standing budget cap (${policy.maxBudgetEur} €).`,
      };
    }
    return {
      authorized: false,
      reason: `Quoted price ${proposal.amountEur} € exceeds standing budget cap (${policy.maxBudgetEur} €).`,
    };
  }

  if (proposal.kind === "fee") {
    if (policy.maxFeeEur === undefined) {
      return { authorized: false, reason: "No standing maxFeeEur authorized." };
    }
    if (proposal.amountEur <= policy.maxFeeEur) {
      return {
        authorized: true,
        reason: `Fee ${proposal.amountEur} € is within standing fee cap (${policy.maxFeeEur} €).`,
      };
    }
    return {
      authorized: false,
      reason: `Fee ${proposal.amountEur} € exceeds standing fee cap (${policy.maxFeeEur} €).`,
    };
  }

  if (proposal.kind === "substitution") {
    if (
      proposal.amountEur !== undefined &&
      policy.maxBudgetEur !== undefined &&
      proposal.amountEur > policy.maxBudgetEur
    ) {
      return {
        authorized: false,
        reason: `Substitution cost ${proposal.amountEur} € exceeds standing budget cap (${policy.maxBudgetEur} €).`,
      };
    }
    const itemNorm = normalizeText(proposal.item);
    const approvedList = policy.approvedSubstitutions ?? [];
    for (const approved of approvedList) {
      const approvedNorm = normalizeText(approved);
      if (!approvedNorm) continue;
      if (itemNorm.includes(approvedNorm) || approvedNorm.includes(itemNorm)) {
        return {
          authorized: true,
          reason: `Substitution matches approved option "${approved}".`,
        };
      }
      const approvedTokens = distinctiveTokens(approved);
      const itemTokens = new Set(distinctiveTokens(proposal.item));
      if (approvedTokens.length > 0 && approvedTokens.every((t) => itemTokens.has(t))) {
        return {
          authorized: true,
          reason: `Substitution matches approved option "${approved}".`,
        };
      }
    }
    if (policy.allowSubstitutions === true && approvedList.length === 0) {
      return {
        authorized: true,
        reason: "Substitutions are explicitly authorized by standing policy.",
      };
    }
    return {
      authorized: false,
      reason: `Substitution "${proposal.item}" is not in approvedSubstitutions.`,
    };
  }

  // Preference evaluation: fail closed on any negated/exclusion preference (e.g. "No pork or shellfish",
  // "Sin lactosa") OR negated/contradictory venue proposal ("no afternoon pickup", "morning only")
  // so dietary/exclusion rules NEVER auto-approve conflicting items.
  const prefs = policy.standingPreferences ?? [];
  if (prefs.length === 0) {
    return { authorized: false, reason: "No standing preferences configured." };
  }
  if (NEGATED_PROPOSAL_RE.test(proposal.description)) {
    return {
      authorized: false,
      reason: "Proposal contains negation or restriction cues; escalating to owner.",
    };
  }
  const descNorm = normalizeText(proposal.description);
  const descTokens = new Set(distinctiveTokens(proposal.description));
  for (const pref of prefs) {
    if (NEGATION_OR_EXCLUSION_PREF_RE.test(pref)) {
      continue;
    }
    const prefNorm = normalizeText(pref);
    if (!prefNorm) continue;
    if (descNorm.includes(prefNorm)) {
      return { authorized: true, reason: `Covered by standing preference "${pref}".` };
    }
    const prefTokens = distinctiveTokens(pref);
    const matched = prefTokens.filter((t) => descTokens.has(t)).length;
    if (prefTokens.length >= 2 && matched >= 2) {
      return { authorized: true, reason: `Covered by standing preference "${pref}".` };
    }
  }
  return { authorized: false, reason: "Not covered by standing preferences." };
}

const NEGATION_OR_EXCLUSION_PREF_RE =
  /(?:^|(?<![\p{L}\p{N}]))(?:no|not|never|avoid|without|allergic|allergy|allergies|intolerant|intolerance|exclude|excluding|free\s+of|dairy-?free|gluten-?free|nut-?free|meat-?free|shellfish-?free|pork-?free|don'?t|do\s+not|cannot|can'?t|hate|dislike|sin|nunca|jam[aá]s|evitar|evita|al[eé]rgic[oa]s?|alergia|intolerante|intolerancia|nada\s+de|libre\s+de|excepto|menos)(?![\p{L}\p{N}])/iu;

const NEGATED_PROPOSAL_RE =
  /(?:^|(?<![\p{L}\p{N}]))(?:no|not|unavailable|cannot|can'?t|without|instead|only|sin|imposible|solo|solamente|no\s+hay|no\s+podemos)(?![\p{L}\p{N}])/iu;

// Matches plain numbers (`45`, `52,50`, `52.50`) AND grouped thousands (`1.250`, `1.250,50`,
// `1,250`, `1,250.00`) with strict digit/separator boundaries so `1.250 €` NEVER parses as `250 €`.
const EUR_NUM_SRC =
  "(?:\\d{1,3}(?:\\.\\d{3})+(?:,\\d{1,2})?|\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d{1,7}(?:[.,]\\d{1,2})?)";

const EUR_AMOUNT_RE = new RegExp(
  `(?:€\\s*(${EUR_NUM_SRC})(?![.,]?\\d)|(?<![\\d.,])(${EUR_NUM_SRC})(?![.,]?\\d)\\s*(?:€|euros?|eur\\b))`,
  "giu",
);

const FEE_CUE_RE =
  /\b(?:fee|surcharge|extra\s+charge|deposit|delivery\s+fee|recargo|suplemento|comisi[oó]n|fianza|gastos\s+de\s+env[ií]o|cargo\s+adicional)\b/iu;

const SUBSTITUTION_CUE_RE =
  /\b(?:substitut|instead\s+of|alternative|swap|replace\s+with|out\s+of\s+stock|sold\s+out|en\s+vez\s+de|en\s+lugar\s+de|alternativa|sustitu|cambio\s+por|agotad[oa]s?|sin\s+stock)\b/iu;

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

type ExtractedEurAmount = {
  amount: number;
  index: number;
  endIndex: number;
};

function extractEurAmountMatches(text: string): ExtractedEurAmount[] {
  EUR_AMOUNT_RE.lastIndex = 0;
  const results: ExtractedEurAmount[] = [];
  let match: RegExpExecArray | null;
  while ((match = EUR_AMOUNT_RE.exec(text)) !== null) {
    const raw = match[1] ?? match[2] ?? "";
    const num = parseLocalizedEurAmount(raw);
    if (Number.isFinite(num) && num >= 0) {
      results.push({
        amount: num,
        index: match.index,
        endIndex: match.index + match[0].length,
      });
    }
  }
  return results;
}

function extractFeeScopedAmounts(text: string, matches: readonly ExtractedEurAmount[]): number[] {
  const feeScoped: number[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const item = matches[i]!;
    const prevEnd = i > 0 ? matches[i - 1]!.endIndex : 0;
    const nextStart = i + 1 < matches.length ? matches[i + 1]!.index : text.length;
    let windowStart = Math.max(prevEnd, item.index - 28);
    let windowEnd = Math.min(nextStart, item.endIndex + 32);
    // Do not cross sentence boundaries so a fee mentioned in an earlier/later sentence does not
    // misclassify a total amount in the adjacent sentence.
    const before = text.slice(windowStart, item.index);
    const lastSentenceBreak = Math.max(
      before.lastIndexOf("."),
      before.lastIndexOf("!"),
      before.lastIndexOf("?"),
      before.lastIndexOf(";"),
    );
    if (lastSentenceBreak >= 0) {
      windowStart = windowStart + lastSentenceBreak + 1;
    }
    const after = text.slice(item.endIndex, windowEnd);
    const firstSentenceBreak = after.search(/[.!?;]/u);
    if (firstSentenceBreak >= 0) {
      windowEnd = item.endIndex + firstSentenceBreak;
    }
    const slice = text.slice(windowStart, windowEnd);
    if (FEE_CUE_RE.test(slice)) {
      feeScoped.push(item.amount);
    }
  }
  return feeScoped;
}

/**
 * Checks whether a mid-call escalation question is already authorized by the errand's standing
 * `PhoneErrandPolicy`, avoiding unnecessary owner approval cards for in-policy choices.
 * Fails closed whenever any quoted cost exceeds budget/fee caps or any substitution is unapproved.
 */
export function tryResolveEscalationByStandingPolicy(
  policy: PhoneErrandPolicy | null | undefined,
  escalation: { summary: string; question: string },
): PolicyActionDecision | undefined {
  if (!policy) return undefined;
  const combined = `${escalation.summary} ${escalation.question}`;
  const amountMatches = extractEurAmountMatches(combined);
  const amounts = amountMatches.map((m) => m.amount);
  const isFeeQuestion = FEE_CUE_RE.test(combined);
  const isSubQuestion = SUBSTITUTION_CUE_RE.test(combined);

  // Hard ceiling checks first: if any quoted price/fee exceeds policy, NEVER auto-approve.
  if (amounts.length > 0) {
    const maxAmount = Math.max(...amounts);
    if (isFeeQuestion) {
      if (policy.maxFeeEur === undefined) {
        return undefined;
      }
      // Fee wording MUST NEVER bypass maxBudgetEur! Whenever maxBudgetEur is configured, EVERY
      // quoted amount (total or fee) must stay <= maxBudgetEur. When multiple amounts appear
      // (e.g. total + fee) and no maxBudgetEur is configured, fail closed.
      if (policy.maxBudgetEur !== undefined && maxAmount > policy.maxBudgetEur) {
        return undefined;
      }
      if (amounts.length >= 2) {
        if (policy.maxBudgetEur === undefined) {
          return undefined;
        }
        // A fee is additional unless the venue explicitly said the total includes
        // it. The question may repeat the summary; count each charge once per quote.
        const quoted = extractEurAmountMatches(escalation.summary);
        const asked = extractEurAmountMatches(escalation.question);
        const distinct = new Set(amounts);
        if (distinct.size > 2 || quoted.length > 2 || asked.length > 2) return undefined;
        const inclusive =
          quoted.length === 2 &&
          quoted[0]?.amount === maxAmount &&
          /\btotal\b.*\b(?:including|includes|incluye|incluyendo|incluid[oa]s?)\b/iu.test(
            escalation.summary,
          ) &&
          !/(?:\+|\b(?:plus|before|excluding|not|without|m[aá]s|sin|aparte|no)\b)/iu.test(combined);
        const repeatedSingle = distinct.size === 1 && quoted.length === 1 && asked.length === 1;
        const additional = inclusive || repeatedSingle ? 0 : Math.min(...amounts);
        if (
          Math.round(maxAmount * 100) + Math.round(additional * 100) >
          Math.round(policy.maxBudgetEur * 100)
        )
          return undefined;
        const feeScoped = extractFeeScopedAmounts(combined, amountMatches);
        const maxFeeCandidate = feeScoped.length > 0 ? Math.max(...feeScoped) : maxAmount;
        if (maxFeeCandidate > policy.maxFeeEur) {
          return undefined;
        }
        if (!isSubQuestion) {
          return {
            authorized: true,
            reason: `Total up to ${(maxAmount + additional).toFixed(2)} € is within standing budget cap (${policy.maxBudgetEur} €) and fee ${maxFeeCandidate} € is within standing fee cap (${policy.maxFeeEur} €).`,
          };
        }
      } else {
        if (maxAmount > policy.maxFeeEur) {
          return undefined;
        }
        if (!isSubQuestion) {
          return evaluateErrandPolicyAction(policy, { kind: "fee", amountEur: maxAmount });
        }
      }
    } else {
      if (policy.maxBudgetEur === undefined || maxAmount > policy.maxBudgetEur) {
        return undefined;
      }
      if (!isSubQuestion) {
        return evaluateErrandPolicyAction(policy, { kind: "price", amountEur: maxAmount });
      }
    }
  }

  if (isSubQuestion) {
    const subDecision = evaluateErrandPolicyAction(policy, {
      kind: "substitution",
      item: combined,
      ...(amounts.length > 0 ? { amountEur: Math.max(...amounts) } : {}),
    });
    return subDecision.authorized ? subDecision : undefined;
  }

  const prefDecision = evaluateErrandPolicyAction(policy, {
    kind: "preference",
    description: combined,
  });
  return prefDecision.authorized ? prefDecision : undefined;
}

/** Formats standing policy guardrails as concise prompt instructions for the outbound voice agent. */
export function formatPolicyPromptConstraints(
  policy: PhoneErrandPolicy | null | undefined,
  language: "es-ES" | "en",
): string[] {
  if (!policy) return [];
  const rules: string[] = [];
  const isEs = language === "es-ES";

  if (policy.maxBudgetEur !== undefined) {
    rules.push(
      isEs
        ? `Presupuesto autorizado sin preguntar: hasta ${policy.maxBudgetEur} € en total. Si supera ${policy.maxBudgetEur} €, escala con \`escalate_to_owner\`.`
        : `Standing budget authorized without escalating: up to ${policy.maxBudgetEur} € total. If above ${policy.maxBudgetEur} €, call \`escalate_to_owner\`.`,
    );
  }
  if (policy.maxFeeEur !== undefined) {
    rules.push(
      isEs
        ? `Recargos/suplementos autorizados sin preguntar: hasta ${policy.maxFeeEur} €. Si supera ${policy.maxFeeEur} €, escala con \`escalate_to_owner\`.`
        : `Standing fee/surcharge cap authorized without escalating: up to ${policy.maxFeeEur} €. If above ${policy.maxFeeEur} €, call \`escalate_to_owner\`.`,
    );
  }
  if (policy.approvedSubstitutions && policy.approvedSubstitutions.length > 0) {
    const list = policy.approvedSubstitutions.join(", ");
    rules.push(
      isEs
        ? `Sustituciones ya autorizadas (procede sin preguntar): ${list}.`
        : `Pre-approved substitutions (proceed without escalating): ${list}.`,
    );
  } else if (policy.allowSubstitutions === true) {
    rules.push(
      isEs
        ? "Se permiten sustituciones equivalentes razonables dentro del presupuesto sin preguntar."
        : "Reasonable equivalent substitutions within budget are authorized without escalating.",
    );
  }
  if (policy.standingPreferences && policy.standingPreferences.length > 0) {
    const prefs = policy.standingPreferences.join("; ");
    rules.push(
      isEs
        ? `Preferencias habituales autorizadas: ${prefs}.`
        : `Standing owner preferences: ${prefs}.`,
    );
  }

  return rules;
}
