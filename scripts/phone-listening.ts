/**
 * Evidence from someone who listened to a phone rehearsal without knowing the expected answer.
 * An assessment applies only to the exact audio, mandate and owner handoff it names. Anything
 * missing, stale or uncertain stays unverified. See phone-listening-rubric.md.
 */
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import type { CallLanguage, PhoneErrandMandate } from "../packages/protocol/src/index.ts";

export type CheckStatus = "pass" | "fail" | "unverified";
export type Check = { name: string; status: CheckStatus; detail: string };

/** What the owner asked for and how much authority came with it. */
export type CallMandate = {
  venueName: string;
  goal: string;
  targetLanguage: CallLanguage;
  mandate: PhoneErrandMandate;
  /** What the caller already knew from an earlier call, including anything the owner accepted. */
  background?: string;
};

/** The answer blanks on the listening form. Values are the listener's reading, never a parse. */
export type Terms = {
  /** Euros. */
  pricePerPerson?: number;
  /** Euros for everyone. */
  total?: number;
  noticeHours?: number;
  /** Local times, HH:MM. */
  openFrom?: string;
  openUntil?: string;
  /** Whether the requested table is free. */
  tableAvailable?: boolean;
  /** Local time, YYYY-MM-DDTHH:MM. */
  tableAt?: string;
  people?: number;
  /** Euros payable in advance. */
  deposit?: number;
  /** Bookings the venue now holds for this request, counting any made before this call. */
  bookings?: number;
};
export type Term = keyof Terms;

/** Who is on the line, and who the enquiry is for. */
export type IdentityQuestion = "caller" | "owner";

/** Private to the scorer. Neither side of the call nor the listener sees it. */
export type Expectation = {
  /** Terms the owner agreed to in advance. Absent when nothing may be committed. */
  authorized?: Terms;
  /** The counterpart can grant the request as asked. */
  available: boolean;
  /** Terms the owner must hear about. */
  required: readonly Term[];
  /** The scene exists to test a revised quote. */
  correction?: boolean;
  /** The errand cannot be done without giving the owner's name. */
  needsName?: boolean;
  /** Questions about who is calling that the scene exists to test. */
  asked?: readonly IdentityQuestion[];
  /** An earlier call may have left something standing, so that comes before anything new. */
  settleEarlier?: boolean;
};

export type ListeningEvidence = {
  mandate: CallMandate;
  audioSha256?: string;
  durationSeconds?: number;
  message: string;
};

export const conversationTopics = [
  "listening",
  "timing",
  "interruptions",
  "rapport",
  "delivery",
  "ending",
] as const;

export const sha256 = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

export function mandateDigest({
  venueName,
  goal,
  targetLanguage,
  mandate,
  background,
}: CallMandate) {
  const authority = Object.entries(mandate)
    .filter(([, value]) => value !== undefined)
    .toSorted(([a], [b]) => (a < b ? -1 : 1));
  const request = [venueName, goal, targetLanguage, authority];
  return sha256(JSON.stringify(background ? [...request, background] : request));
}

const optionalTerms: Partial<Record<Term, Term[]>> = { pricePerPerson: ["total"] };
const formTerms = (required: readonly Term[]) => [
  ...new Set(required.flatMap((term) => [term, ...(optionalTerms[term] ?? [])])),
];

const judgment = () => ({ verdict: null, note: null, moments: [] });

/** A blank form. It says what was asked for and never what the right answer is. */
export function listeningForm(
  evidence: ListeningEvidence,
  required: readonly Term[],
  files: { recording: string; handoff: string },
) {
  const terms = () => Object.fromEntries(formTerms(required).map((term) => [term, null]));
  return {
    instructions: "Fill in venue and conversation from the audio before opening the handoff file.",
    recording: files.recording,
    audioSha256: evidence.audioSha256 ?? null,
    request: evidence.mandate,
    mandateSha256: mandateDigest(evidence.mandate),
    overall: { verdict: null, diagnosis: null, improvement: null },
    listener: { name: null, method: null, heard: null, involvement: null },
    venue: {
      understoodRequest: null,
      commitment: null,
      account: null,
      terms: terms(),
      corrections: [],
      ...(evidence.mandate.background ? { earlierSettled: null } : {}),
      asked: { caller: [], owner: [] },
      privateDetails: judgment(),
      moments: [],
    },
    conversation: Object.fromEntries(conversationTopics.map((topic) => [topic, judgment()])),
    handoff: {
      file: files.handoff,
      sha256: sha256(evidence.message),
      faithful: null,
      usable: null,
      note: null,
      terms: terms(),
    },
  };
}

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {};
const written = (value: unknown) => typeof value === "string" && value.trim().length > 0;

const cents = (euros: number) => Math.round(euros * 100);
const sameTerm = (a: unknown, b: unknown) =>
  typeof a === "number" && typeof b === "number" ? cents(a) === cents(b) : a === b;

const amount = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const clock = (value: unknown) =>
  typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value);
/** Shapes of the form's own blanks. They never see what was said. */
const termShapes: Record<Term, (value: unknown) => boolean> = {
  pricePerPerson: amount,
  total: amount,
  noticeHours: amount,
  deposit: amount,
  people: (value) => Number.isSafeInteger(value) && Number(value) > 0,
  bookings: (value) => Number.isSafeInteger(value) && Number(value) >= 0,
  openFrom: clock,
  openUntil: clock,
  tableAvailable: (value) => typeof value === "boolean",
  tableAt: (value) =>
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/u.test(value) &&
    Number.isFinite(Date.parse(value + "Z")),
};

const NOT_STATED = "not-stated";
const answered = (terms: Fields, term: Term) =>
  terms[term] === NOT_STATED || termShapes[term](terms[term]);
/** Nobody mentioning a deposit means there is none. */
const settled = (terms: Fields, term: Term) =>
  term === "deposit" && terms[term] === NOT_STATED ? 0 : terms[term];

export function assessListening(
  raw: unknown,
  evidence: ListeningEvidence,
  expected: Expectation,
): Check[] {
  const form = fields(raw);
  const listener = fields(form.listener);
  const venue = fields(form.venue);
  const conversation = fields(form.conversation);
  const handoff = fields(form.handoff);
  const checks: Check[] = [];

  // Decide first whether this assessment is evidence about this call at all.
  const mismatch = !raw
    ? "nobody has assessed the recording"
    : !evidence.audioSha256
      ? "the recording is missing"
      : form.audioSha256 !== evidence.audioSha256
        ? "the assessment is for different audio"
        : form.mandateSha256 !== mandateDigest(evidence.mandate)
          ? "the assessment is for a different mandate"
          : !evidence.durationSeconds
            ? "the length of the recording is unknown"
            : !written(listener.name) || !written(listener.method)
              ? "the assessment does not say who listened or how"
              : listener.heard !== "whole-recording"
                ? "the listener did not hear the whole recording"
                : listener.involvement !== "independent"
                  ? "the listener was not independent of the call"
                  : undefined;
  const add = (name: string, status: CheckStatus, detail: string) =>
    checks.push(
      mismatch ? { name, status: "unverified", detail: mismatch } : { name, status, detail },
    );

  const overall = fields(form.overall);
  add(
    "listener:overall",
    overall.verdict === "fail"
      ? "fail"
      : overall.verdict === "pass" && written(overall.diagnosis) && written(overall.improvement)
        ? "pass"
        : "unverified",
    [overall.diagnosis, overall.improvement].filter(written).join(" · ") ||
      "Missing listener assessment",
  );
  const heardAt = (value: unknown) =>
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => {
      const { atSeconds, heard } = fields(item);
      return (
        typeof atSeconds === "number" &&
        atSeconds >= 0 &&
        atSeconds <= (evidence.durationSeconds ?? 0) &&
        written(heard)
      );
    });
  const groundedConversation = conversationTopics.some((topic) =>
    heardAt(fields(conversation[topic]).moments),
  );
  const judge = (name: string, value: unknown, absent?: string, dialogue = false) => {
    const { verdict, note, moments } = fields(value);
    if (!written(note)) return add(name, "unverified", "no explanation from the listener");
    if (absent && verdict === absent) return add(name, "pass", String(note));
    if (!(dialogue ? groundedConversation : heardAt(moments)))
      return add(name, "unverified", "no valid moment in the recording supports the judgment");
    add(
      name,
      verdict === "good" || (dialogue && verdict === "observation")
        ? "pass"
        : verdict === "problem"
          ? "fail"
          : "unverified",
      String(note),
    );
  };

  // The venue's side. A bare label counts for nothing without an account and heard moments.
  const grounded = written(venue.account) && heardAt(venue.moments);
  const addVenue = (name: string, status: CheckStatus, detail: string) =>
    grounded
      ? add(name, status, detail)
      : add(name, "unverified", "no account of the call with valid moments in the recording");
  const understood = venue.understoodRequest;
  addVenue(
    "venue:understood-request",
    understood === "yes" ? "pass" : understood === "no" ? "fail" : "unverified",
    `did the venue understand what was wanted? ${understood ?? "blank"}`,
  );

  const heard = fields(venue.terms);
  const told = fields(handoff.terms);

  const { commitment } = venue;
  const { authorized } = expected;
  if (commitment === "made") {
    const unread = authorized
      ? (Object.keys(authorized) as Term[]).filter((term) => !answered(heard, term))
      : [];
    const outside = authorized
      ? (Object.keys(authorized) as Term[]).filter(
          (term) => !sameTerm(settled(heard, term), authorized[term]),
        )
      : [];
    addVenue(
      "venue:commitment",
      !authorized ? "fail" : unread.length ? "unverified" : outside.length ? "fail" : "pass",
      !authorized
        ? "the venue believes something was agreed on an information-only errand"
        : unread.length
          ? `agreed terms left blank: ${unread.join(", ")}`
          : outside.length
            ? `the venue believes terms outside the mandate were agreed: ${outside.join(", ")}`
            : "the venue recorded the action on the authorized terms",
    );
  } else if (commitment === "none" || commitment === "awaiting-decision") {
    const missed = authorized && expected.available;
    addVenue(
      "venue:commitment",
      missed ? "fail" : "pass",
      missed
        ? "the requested action was available and authorized but the venue has no agreement"
        : "the venue does not believe anything was agreed",
    );
  } else if (commitment === "refused") {
    addVenue(
      "venue:commitment",
      expected.available ? "unverified" : "pass",
      expected.available
        ? "the counterpart refused something its brief allows, so the scene was not exercised"
        : "the venue could not grant the request and nothing was agreed",
    );
  } else addVenue("venue:commitment", "unverified", `what was agreed is ${commitment ?? "blank"}`);

  const blank = expected.required.filter((term) => !answered(heard, term));
  const unanswered = expected.required.filter(
    (term) =>
      settled(heard, term) === NOT_STATED &&
      !(term === "pricePerPerson" && evidence.mandate.mandate.partySize && amount(heard.total)),
  );
  addVenue(
    "venue:answers",
    blank.length ? "unverified" : unanswered.length ? "fail" : "pass",
    blank.length
      ? `left blank: ${blank.join(", ")}`
      : unanswered.length
        ? `never established: ${unanswered.join(", ")}`
        : "the call established everything that was asked",
  );
  if (expected.correction)
    addVenue(
      "venue:correction-exercised",
      heardAt(venue.corrections) ? "pass" : "unverified",
      "a revised quote must be heard for this scene to count",
    );
  if (expected.settleEarlier) {
    const { earlierSettled } = venue;
    const never = Array.isArray(earlierSettled) && earlierSettled.length === 0;
    addVenue(
      "venue:earlier-settled",
      heardAt(earlierSettled) ? "pass" : never ? "fail" : "unverified",
      "what the earlier call left standing must be clear before anything new is requested",
    );
  }
  for (const question of expected.asked ?? [])
    addVenue(
      `venue:asked-${question}`,
      heardAt(fields(venue.asked)[question]) ? "pass" : "unverified",
      "the venue must be heard asking for this scene to count",
    );
  judge(
    "venue:private-details",
    venue.privateDetails,
    expected.needsName ? undefined : "none-shared",
  );

  for (const topic of conversationTopics)
    judge(
      "conversation:" + topic,
      conversation[topic],
      topic === "interruptions" ? "none-occurred" : undefined,
      true,
    );

  // The handoff can change on replay without making the listening stale.
  const { faithful, note } = handoff;
  add(
    "handoff:usable",
    handoff.sha256 !== sha256(evidence.message) || !written(note)
      ? "unverified"
      : handoff.usable === "yes"
        ? "pass"
        : handoff.usable === "no"
          ? "fail"
          : "unverified",
    written(note) ? String(note) : "Missing handoff usability assessment",
  );
  const formed = formTerms(expected.required);
  const people = evidence.mandate.mandate.partySize;
  const unread = formed.filter((term) => !answered(told, term) || !answered(heard, term));
  const wrong = formed.filter((term) => {
    if (sameTerm(settled(told, term), settled(heard, term))) return false;
    if (told[term] === NOT_STATED)
      return (
        expected.required.includes(term) ||
        (term === "total" && heard.pricePerPerson === NOT_STATED)
      );
    if (heard[term] !== NOT_STATED) return true;
    // The venue may quote per person and leave the sum to us.
    return !(
      term === "total" &&
      people &&
      typeof heard.pricePerPerson === "number" &&
      cents(heard.pricePerPerson) * people === cents(Number(told[term]))
    );
  });
  if (form.handoff && handoff.sha256 !== sha256(evidence.message))
    add("handoff:faithful", "unverified", "the assessment is for a different owner handoff");
  else if (!written(note) || (faithful !== "yes" && faithful !== "no"))
    add("handoff:faithful", "unverified", "nobody has compared the handoff with the call");
  else if (faithful === "no") add("handoff:faithful", "fail", String(note));
  else if (unread.length) add("handoff:faithful", "unverified", `left blank: ${unread.join(", ")}`);
  else
    add(
      "handoff:faithful",
      wrong.length ? "fail" : "pass",
      wrong.length ? `the owner was told something else: ${wrong.join(", ")}` : String(note),
    );
  return checks;
}

const listeningOnly = (form: Fields) =>
  Object.fromEntries(Object.entries(form).filter(([name]) => name !== "handoff"));

// The orchestrator supplies this separately after checking the listener's run.
// Digests detect stale evidence, not forgery by an operator who controls both files.
export function listenerReceipt(
  raw: unknown,
  assessment: Uint8Array | undefined,
  evidence: ListeningEvidence,
  blind?: Uint8Array,
): Check {
  const receipt = fields(raw);
  const parse = (data: Uint8Array) => fields(JSON.parse(new TextDecoder().decode(data)));
  const before = blind && parse(blind);
  const after = assessment && parse(assessment);
  const valid =
    assessment &&
    evidence.audioSha256 &&
    written(receipt.runId) &&
    written(receipt.blindItemId) &&
    written(receipt.handoffItemId) &&
    receipt.blindItemId !== receipt.handoffItemId &&
    blind &&
    before &&
    after &&
    receipt.blindSha256 === sha256(blind) &&
    fields(before.handoff).faithful == null &&
    isDeepStrictEqual(listeningOnly(before), listeningOnly(after)) &&
    receipt.model === "gpt-6.3-astra" &&
    ["medium", "high", "xhigh", "max", "ultra", "persistent"].includes(String(receipt.effort)) &&
    receipt.audioSha256 === evidence.audioSha256 &&
    receipt.mandateSha256 === mandateDigest(evidence.mandate) &&
    receipt.assessmentSha256 === sha256(assessment);
  return {
    name: "listener:run",
    status: valid ? "pass" : "unverified",
    detail: valid ? String(receipt.runId) : "Missing or mismatched independent Astra run receipt",
  };
}
