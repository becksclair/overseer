import { isGoalCall } from "./phone-errand-goal.ts";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
  PHONE_INBOX_POST_REVIEW_TTL_MS,
  PHONE_QUESTION_RENEWED_FOR_MS,
  phoneDecisionCardSchema,
  phoneDecisionReplyRequestSchema,
  phoneErrandAcceptedTermsSchema,
  phoneErrandAttemptSchema,
  phoneErrandBriefSnapshotSchema,
  phoneErrandOutcomeClassificationSchema,
  phoneErrandPolicySchema,
  phoneErrandRecordSchema,
  phoneErrandStateSchema,
  phoneInboxItemSchema,
  phoneInboxSnapshotSchema,
  whatsappAudioSchema,
  speakerAttributedFactSchema,
  type DeviceHealthReport,
  type PhoneDecisionCard,
  type PhoneDecisionOption,
  type PhoneDecisionReplyRequest,
  type PhoneDecisionReplyResponse,
  type PhoneDecisionCardUrgency,
  type PhoneErrandAcceptedTerms,
  type PhoneErrandAttempt,
  type PhoneErrandBriefSnapshot,
  type PhoneErrandEffectType,
  type PhoneErrandOutcomeClassification,
  type PhoneErrandPolicy,
  type PhoneErrandRecord,
  type PhoneErrandState,
  type PhoneInboxItem,
  type PhoneInboxSnapshot,
  type WhatsAppAudio,
  type SpeakerAttributedFact,
  type VoiceLocale,
} from "@overseer/protocol";
import { z } from "zod";
import type { CallEnding } from "./call-end.ts";
import { openCodingQuestions } from "./coding-starts.ts";
import { errandTexts } from "./errand-texts.ts";
import { LEFT_OPEN } from "./goal-texts.ts";
import { ledgerHint } from "./ledger-hint.ts";
import type { OutboundCallOutcome } from "./outbound-errand.ts";
import { migratePhoneAuthThrottle } from "./phone-auth-throttle.ts";
import { normalizeE164PhoneNumber } from "./phone-trust-gate.ts";
import { recordChanged } from "./request-changes.ts";
import { noteWork } from "./requests.ts";

export type CallbackMatchMode = "none" | "single_exact" | "ambiguous_multiple" | "no_number_match";

export type PendingCallbackCandidates = {
  matchMode: CallbackMatchMode;
  numberMatched: PhoneErrandRecord[];
  allOpenCallbackErrands: PhoneErrandRecord[];
  awaitingOwnerInputErrands: PhoneErrandRecord[];
};

export type PhoneErrandEffectRecord = {
  effectKey: string;
  errandId: string;
  effectType: PhoneErrandEffectType;
  status: "claimed" | "completed" | "failed";
  externalRef?: string;
  payloadHash: string;
  createdAt: string;
  completedAt?: string;
};

export type ClaimEffectResult =
  | { claimed: true }
  | { claimed: false; status: "claimed" | "completed"; externalRef?: string };

export const IDEMPOTENT_RECONCILABLE_EFFECT_TYPES: ReadonlySet<PhoneErrandEffectType> = new Set([
  "owner_chat_notify",
  "now_followup_open",
  "now_followup_close",
  "calendar_upsert",
  "hindsight_retain",
  "inbox_upsert",
]);

export const NON_IDEMPOTENT_COMMITMENT_EFFECT_TYPES: ReadonlySet<PhoneErrandEffectType> = new Set([
  "retry_dial",
  "alternate_venue_dial",
  "commitment_commit",
]);

/** Normalizes any valid ISO-8601 datetime (including offset forms like `+02:00`) to canonical UTC `.toISOString()`. */
export function toCanonicalUtcIso(value: string): string {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : value;
}

function toOptionalCanonicalUtcIso(value: string | null | undefined): string | null {
  if (!value) return null;
  return toCanonicalUtcIso(value);
}

/** Nobody reviewed the interrupted call, so anything it settled is in doubt. */
function interruptedBrief(
  { brief, commitmentLocked }: PhoneErrandRecord,
  options?: { keepQuestionAuthority?: boolean },
) {
  if (!brief) return null;
  const earlier = brief.earlierCommitment ?? (commitmentLocked ? "made" : undefined);
  const keepQuestionAuthority = Boolean(
    options?.keepQuestionAuthority && !brief.toPutRight && earlier !== "made",
  );
  return {
    ...brief,
    ...(keepQuestionAuthority
      ? { checkStatusFirst: brief.checkStatusFirst || undefined }
      : { checkStatusFirst: true }),
    earlierCommitment: earlier === "made" ? ("made" as const) : ("possible" as const),
  };
}

export type StartupRecoveryResult = {
  recoveredUncertainErrands: PhoneErrandRecord[];
  preservedWaitingErrands: PhoneErrandRecord[];
  preservedAwaitingOwnerInput: PhoneErrandRecord[];
  preservedScheduledRetries: PhoneErrandRecord[];
  recoveredReclaimableEffects: string[];
  quarantinedCommitmentEffects: string[];
};

type PhoneErrandRow = {
  errand_id: string;
  originating_session_id: string;
  venue_name: string;
  normalized_phone: string;
  alternate_phones_json: string;
  goal: string;
  state: string;
  outcome_classification: string | null;
  brief_json: string | null;
  policy_json: string | null;
  accepted_terms_json: string | null;
  pending_question: string | null;
  callback_expected_until: string | null;
  callback_window_text: string | null;
  now_followup_id: string | null;
  now_followup_section: string | null;
  calendar_event_id: string | null;
  commitment_locked: number;
  retry_count: number;
  next_retry_at: string | null;
  active_phone_session_id: string | null;
  last_escalation_id: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

type PhoneErrandAttemptRow = {
  attempt_id: string;
  errand_id: string;
  direction: string;
  phone_session_id: string | null;
  caller_number_normalized: string | null;
  match_confidence: string | null;
  started_at: string;
  ended_at: string | null;
  connected: number;
  outcome_classification: string | null;
  extracted_facts_json: string;
  scrubbed_summary: string | null;
  wrapup_completed: number;
  created_at: string;
};

type PhoneErrandEffectRow = {
  effect_key: string;
  errand_id: string;
  effect_type: string;
  status: string;
  external_ref: string | null;
  payload_hash: string;
  created_at: string;
  completed_at: string | null;
};

type PhoneInboxItemRow = {
  item_id: string;
  dedupe_key: string;
  kind: string;
  priority: string;
  state: string;
  errand_id: string | null;
  session_id: string | null;
  payload_json: string;
  created_at: string;
  updated_at: string;
  expires_at: string;
  reviewed_at: string | null;
};

type PhoneDecisionCardRow = {
  card_id: string;
  errand_id: string | null;
  session_id: string;
  revision: number;
  state: string;
  single_use_nonce: string;
  payload_json: string;
  answer_json: string | null;
  idempotency_key: string | null;
  created_at: string;
  expires_at: string;
  answered_at: string | null;
  useful_until: string | null;
};

const phoneInboxSchema = `
    CREATE TABLE IF NOT EXISTS phone_inbox_items (
      item_id TEXT PRIMARY KEY,
      dedupe_key TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL CHECK (kind IN (
        'call_summary',
        'errand_update',
        'owner_decision',
        'callback_update',
        'device_health',
        'auth_alert',
        'whatsapp',
        'job_result'
      )),
      priority TEXT NOT NULL CHECK (priority IN ('critical', 'high', 'normal', 'quiet')),
      state TEXT NOT NULL CHECK (state IN ('unread', 'read', 'acted', 'dismissed', 'expired')),
      errand_id TEXT REFERENCES phone_errands(errand_id) ON DELETE SET NULL,
      session_id TEXT,
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      reviewed_at TEXT
    ) STRICT;

    CREATE INDEX IF NOT EXISTS phone_inbox_items_state_updated_idx
      ON phone_inbox_items (state, updated_at DESC);
    CREATE INDEX IF NOT EXISTS phone_inbox_items_expires_idx
      ON phone_inbox_items (expires_at);
`;

/** Rebuilds the table with the current kinds, keeping review state, expiry and errand links. */
export function rebuildPhoneInbox(database: Database): void {
  database.exec(`
    ALTER TABLE phone_inbox_items RENAME TO old_phone_inbox_items;
    DROP INDEX IF EXISTS phone_inbox_items_state_updated_idx;
    DROP INDEX IF EXISTS phone_inbox_items_expires_idx;
    ${phoneInboxSchema}
    INSERT INTO phone_inbox_items SELECT * FROM old_phone_inbox_items;
    DROP TABLE old_phone_inbox_items;
  `);
}

/**
 * Schema v68 idempotent migration for SkyPhone durable errands, attempts, idempotent effects,
 * Phone Inbox items, decision cards, and owner auth throttling state.
 */
export function migrateSkyPhoneErrands(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS phone_errands (
      errand_id TEXT PRIMARY KEY,
      originating_session_id TEXT NOT NULL,
      venue_name TEXT NOT NULL,
      normalized_phone TEXT NOT NULL,
      alternate_phones_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(alternate_phones_json)),
      goal TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN (
        'pending_dial',
        'dialing',
        'active',
        'awaiting_venue_callback',
        'awaiting_owner_input',
        'scheduled_retry',
        'confirmed',
        'partial',
        'declined',
        'uncertain',
        'unanswered',
        'cancelled',
        'failed'
      )),
      outcome_classification TEXT CHECK (
        outcome_classification IS NULL OR outcome_classification IN (
          'confirmed',
          'partial',
          'pending_callback',
          'uncertain',
          'declined',
          'unanswered',
          'escalated',
          'failed'
        )
      ),
      brief_json TEXT CHECK (brief_json IS NULL OR json_valid(brief_json)),
      policy_json TEXT CHECK (policy_json IS NULL OR json_valid(policy_json)),
      accepted_terms_json TEXT CHECK (accepted_terms_json IS NULL OR json_valid(accepted_terms_json)),
      pending_question TEXT,
      callback_expected_until TEXT,
      callback_window_text TEXT,
      now_followup_id TEXT,
      now_followup_section TEXT CHECK (
        now_followup_section IS NULL OR now_followup_section IN (
          'Needs review',
          'Assistant Tasks',
          'Waiting'
        )
      ),
      calendar_event_id TEXT,
      commitment_locked INTEGER NOT NULL DEFAULT 0 CHECK (commitment_locked IN (0, 1)),
      retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
      next_retry_at TEXT,
      active_phone_session_id TEXT,
      last_escalation_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    ) STRICT;

    CREATE INDEX IF NOT EXISTS phone_errands_phone_state_idx
      ON phone_errands (normalized_phone, state);
    CREATE INDEX IF NOT EXISTS phone_errands_state_retry_idx
      ON phone_errands (state, next_retry_at);
    CREATE INDEX IF NOT EXISTS phone_errands_state_callback_idx
      ON phone_errands (state, callback_expected_until);

    CREATE TABLE IF NOT EXISTS phone_errand_attempts (
      attempt_id TEXT PRIMARY KEY,
      errand_id TEXT NOT NULL REFERENCES phone_errands(errand_id) ON DELETE CASCADE,
      direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
      phone_session_id TEXT,
      caller_number_normalized TEXT,
      match_confidence TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      connected INTEGER NOT NULL DEFAULT 0 CHECK (connected IN (0, 1)),
      outcome_classification TEXT CHECK (
        outcome_classification IS NULL OR outcome_classification IN (
          'confirmed',
          'partial',
          'pending_callback',
          'uncertain',
          'declined',
          'unanswered',
          'escalated',
          'failed'
        )
      ),
      extracted_facts_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(extracted_facts_json)),
      scrubbed_summary TEXT,
      wrapup_completed INTEGER NOT NULL DEFAULT 0 CHECK (wrapup_completed IN (0, 1)),
      created_at TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS phone_errand_attempts_errand_idx
      ON phone_errand_attempts (errand_id, started_at);
    CREATE INDEX IF NOT EXISTS phone_errand_attempts_session_idx
      ON phone_errand_attempts (phone_session_id);

    CREATE TABLE IF NOT EXISTS phone_errand_effects (
      effect_key TEXT PRIMARY KEY,
      errand_id TEXT NOT NULL REFERENCES phone_errands(errand_id) ON DELETE CASCADE,
      effect_type TEXT NOT NULL CHECK (effect_type IN (
        'owner_chat_notify',
        'now_followup_open',
        'now_followup_close',
        'calendar_upsert',
        'hindsight_retain',
        'inbox_upsert',
        'retry_dial',
        'alternate_venue_dial',
        'commitment_commit'
      )),
      status TEXT NOT NULL CHECK (status IN ('claimed', 'completed', 'failed')),
      external_ref TEXT,
      payload_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      completed_at TEXT
    ) STRICT;

    CREATE INDEX IF NOT EXISTS phone_errand_effects_errand_type_idx
      ON phone_errand_effects (errand_id, effect_type);

    ${phoneInboxSchema}

    CREATE TABLE IF NOT EXISTS phone_decision_cards (
      card_id TEXT PRIMARY KEY,
      errand_id TEXT REFERENCES phone_errands(errand_id) ON DELETE SET NULL,
      session_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      state TEXT NOT NULL CHECK (state IN ('pending', 'answered', 'expired', 'superseded')),
      single_use_nonce TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
      answer_json TEXT CHECK (answer_json IS NULL OR json_valid(answer_json)),
      idempotency_key TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      answered_at TEXT
    ) STRICT;

    CREATE INDEX IF NOT EXISTS phone_decision_cards_errand_state_idx
      ON phone_decision_cards (errand_id, state);
    CREATE INDEX IF NOT EXISTS phone_decision_cards_session_state_idx
      ON phone_decision_cards (session_id, state);
    CREATE INDEX IF NOT EXISTS phone_decision_cards_expires_idx
      ON phone_decision_cards (expires_at);
  `);

  migratePhoneAuthThrottle(database);

  const attemptCols = database
    .query<{ name: string }, []>("PRAGMA table_info(phone_errand_attempts)")
    .all();
  if (!attemptCols.some((col) => col.name === "pending_outcome_json")) {
    database.exec("ALTER TABLE phone_errand_attempts ADD COLUMN pending_outcome_json TEXT");
  }
  if (!attemptCols.some((col) => col.name === "wrapup_completed")) {
    database.exec(
      "ALTER TABLE phone_errand_attempts ADD COLUMN wrapup_completed INTEGER NOT NULL DEFAULT 0 CHECK (wrapup_completed IN (0, 1));",
    );
  }
}

/**
 * When what a card asks about has passed, the card whose answer the next call of an errand takes
 * to the venue, the phone it was asked to call from, and how a call ended. None is in the saved JSON,
 * because an earlier release refuses that with a field it does not know, and then the whole inbox.
 */
const QUESTION_COLUMNS = [
  ["phone_decision_cards", "useful_until"],
  ["phone_errands", "answered_card_id"],
  ["phone_errands", "phone_role"],
  ["phone_errand_attempts", "ending_json"],
] as const;

export function addQuestionColumns(database: Database): void {
  const missing = () =>
    QUESTION_COLUMNS.filter(
      ([table, column]) =>
        !database.query("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column),
    );
  if (!missing().length) return;
  // Another process that starts on this ledger may add them first.
  database
    .transaction(() => {
      for (const [table, column] of missing())
        database.run(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
    })
    .immediate();
}

/**
 * Removes session-owned phone errand, dial, inbox, decision card, and attempt rows on confirmed
 * history deletion. Deleting a transient phone call session deletes its attempt and clears
 * `active_phone_session_id` without destroying the owner's durable errand row.
 */
export function purgePhoneErrandsForSession(database: Database, sessionId: string): void {
  database.query("DELETE FROM phone_inbox_items WHERE session_id = ?").run(sessionId);
  database.query("DELETE FROM phone_decision_cards WHERE session_id = ?").run(sessionId);
  database.query("DELETE FROM phone_errand_attempts WHERE phone_session_id = ?").run(sessionId);
  database
    .query(
      "UPDATE phone_errands SET active_phone_session_id = NULL WHERE active_phone_session_id = ?",
    )
    .run(sessionId);
  // `BusinessCallModels` creates this table with the first call it places.
  if (
    database
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'business_call_dials'")
      .get()
  )
    database
      .query(
        `DELETE FROM business_call_dials WHERE errand_id IN
           (SELECT errand_id FROM phone_errands WHERE originating_session_id = ?)`,
      )
      .run(sessionId);
  database.query("DELETE FROM phone_errands WHERE originating_session_id = ?").run(sessionId);
}

const phoneArraySchema = z.array(z.string());
const factsArraySchema = z.array(speakerAttributedFactSchema);

function parseJsonOrUndefined<T>(raw: string | null, schema: z.ZodType<T>): T | undefined {
  if (!raw) return undefined;
  const parsed = schema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : undefined;
}

export function readPhoneErrand(database: Database, errandId: string) {
  const row = database
    .query<PhoneErrandRow, [string]>("SELECT * FROM phone_errands WHERE errand_id = ?")
    .get(errandId);
  return row ? rowToErrand(row) : undefined;
}

function rowToErrand(row: PhoneErrandRow): PhoneErrandRecord {
  const alternatePhones = parseJsonOrUndefined(row.alternate_phones_json, phoneArraySchema) ?? [];
  const brief = parseJsonOrUndefined(row.brief_json, phoneErrandBriefSnapshotSchema);
  const policy = parseJsonOrUndefined(row.policy_json, phoneErrandPolicySchema);
  const acceptedTerms = parseJsonOrUndefined(
    row.accepted_terms_json,
    phoneErrandAcceptedTermsSchema,
  );
  return phoneErrandRecordSchema.parse({
    errandId: row.errand_id,
    originatingSessionId: row.originating_session_id,
    venueName: row.venue_name,
    normalizedPhone: row.normalized_phone,
    alternatePhones,
    goal: row.goal,
    state: phoneErrandStateSchema.parse(row.state),
    outcomeClassification: row.outcome_classification
      ? phoneErrandOutcomeClassificationSchema.parse(row.outcome_classification)
      : null,
    brief: brief ?? null,
    policy: policy ?? null,
    acceptedTerms: acceptedTerms ?? null,
    pendingQuestion: row.pending_question,
    callbackExpectedUntil: row.callback_expected_until,
    callbackWindowText: row.callback_window_text,
    nowFollowupId: row.now_followup_id,
    nowFollowupSection: row.now_followup_section as PhoneErrandRecord["nowFollowupSection"],
    calendarEventId: row.calendar_event_id,
    commitmentLocked: row.commitment_locked === 1,
    retryCount: row.retry_count,
    nextRetryAt: row.next_retry_at,
    activePhoneSessionId: row.active_phone_session_id,
    lastEscalationId: row.last_escalation_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
    recordCalls: false,
  });
}

function rowToAttempt(row: PhoneErrandAttemptRow): PhoneErrandAttempt {
  return phoneErrandAttemptSchema.parse({
    attemptId: row.attempt_id,
    errandId: row.errand_id,
    direction: row.direction,
    phoneSessionId: row.phone_session_id,
    callerNumberNormalized: row.caller_number_normalized,
    matchConfidence: row.match_confidence,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    connected: row.connected === 1,
    outcomeClassification: row.outcome_classification,
    extractedFacts: parseJsonOrUndefined(row.extracted_facts_json, factsArraySchema) ?? [],
    scrubbedSummary: row.scrubbed_summary,
    createdAt: row.created_at,
  });
}

function rowToEffect(row: PhoneErrandEffectRow): PhoneErrandEffectRecord {
  return {
    effectKey: row.effect_key,
    errandId: row.errand_id,
    effectType: row.effect_type as PhoneErrandEffectType,
    status: row.status as PhoneErrandEffectRecord["status"],
    ...(row.external_ref ? { externalRef: row.external_ref } : {}),
    payloadHash: row.payload_hash,
    createdAt: row.created_at,
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
  };
}

function rowToInboxItem(row: PhoneInboxItemRow): PhoneInboxItem {
  const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
  return phoneInboxItemSchema.parse({
    ...payload,
    itemId: row.item_id,
    dedupeKey: row.dedupe_key,
    kind: row.kind,
    priority: row.priority,
    state: row.state,
    ...(row.errand_id ? { errandId: row.errand_id } : {}),
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    ...(row.reviewed_at ? { reviewedAt: row.reviewed_at } : {}),
  });
}

function rowToDecisionCard(row: PhoneDecisionCardRow): PhoneDecisionCard {
  const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
  const answer = row.answer_json
    ? (JSON.parse(row.answer_json) as { selectedOptionId?: string; freeTextReply?: string })
    : undefined;
  return phoneDecisionCardSchema.parse({
    ...payload,
    cardId: row.card_id,
    ...(row.errand_id ? { errandId: row.errand_id } : {}),
    sessionId: row.session_id,
    revision: row.revision,
    state: row.state,
    singleUseNonce: row.single_use_nonce,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    ...(row.answered_at ? { answeredAt: row.answered_at } : {}),
    ...(answer?.selectedOptionId ? { selectedOptionId: answer.selectedOptionId } : {}),
    ...(answer?.freeTextReply ? { freeTextReply: answer.freeTextReply } : {}),
  });
}

export type CreatePhoneErrandInput = {
  errandId: string;
  originatingSessionId: string;
  venueName: string;
  normalizedPhone: string;
  alternatePhones?: readonly string[];
  goal: string;
  state: PhoneErrandState;
  outcomeClassification?: PhoneErrandOutcomeClassification | null;
  brief?: PhoneErrandBriefSnapshot | null;
  policy?: PhoneErrandPolicy | null;
  acceptedTerms?: PhoneErrandAcceptedTerms | null;
  pendingQuestion?: string | null;
  callbackExpectedUntil?: string | null;
  callbackWindowText?: string | null;
  nowFollowupId?: string | null;
  nowFollowupSection?: "Needs review" | "Assistant Tasks" | "Waiting" | null;
  calendarEventId?: string | null;
  commitmentLocked?: boolean;
  retryCount?: number;
  nextRetryAt?: string | null;
  activePhoneSessionId?: string | null;
  lastEscalationId?: string | null;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string | null;
};

export type UpdatePhoneErrandPatch = Partial<{
  venueName: string;
  normalizedPhone: string;
  alternatePhones: readonly string[];
  goal: string;
  state: PhoneErrandState;
  outcomeClassification: PhoneErrandOutcomeClassification | null;
  brief: PhoneErrandBriefSnapshot | null;
  policy: PhoneErrandPolicy | null;
  acceptedTerms: PhoneErrandAcceptedTerms | null;
  pendingQuestion: string | null;
  callbackExpectedUntil: string | null;
  callbackWindowText: string | null;
  nowFollowupId: string | null;
  nowFollowupSection: "Needs review" | "Assistant Tasks" | "Waiting" | null;
  calendarEventId: string | null;
  commitmentLocked: boolean;
  retryCount: number;
  nextRetryAt: string | null;
  activePhoneSessionId: string | null;
  lastEscalationId: string | null;
  updatedAt: string;
  completedAt: string | null;
}>;

export type CreateDecisionCardInput = {
  cardId?: string;
  errandId?: string;
  sessionId: string;
  title: string;
  question: string;
  lockScreenPrompt: string;
  urgency: PhoneDecisionCardUrgency;
  options: readonly PhoneDecisionOption[];
  allowFreeText: boolean;
  createdAt?: string;
  /** When what it is about has passed, so that a yes no longer helps. Unknown if left out. */
  usefulUntil?: string | undefined;
  supersedePreviousForErrand?: boolean;
};

/** Renewed with a week to spare, however rarely an app looks. */
const QUESTION_RENEWED_BEFORE_MS = PHONE_QUESTION_RENEWED_FOR_MS / 3;

/**
 * Of a row from before questions were renewed that ran out by the clock. Those had three days at
 * most. A question that ran out since then did so while the daemon was off, and still waits.
 */
const ranOutBefore = (since: "created_at" | "updated_at") =>
  `(expires_at <= ? AND julianday(expires_at) - julianday(${since}) < 7)`;

/** Whether the reply is to the card as it is now. */
export const isReplyTo = (card: PhoneDecisionCard, request: PhoneDecisionReplyRequest) =>
  request.revision === card.revision &&
  (!request.singleUseNonce || request.singleUseNonce === card.singleUseNonce);

const DECISION_ITEM_KEY = "'phone-inbox:decision:' || card_id";
/** The keys of the items whose question somebody still waits for. */
const openQuestions = (database: Database) =>
  [
    `SELECT ${DECISION_ITEM_KEY} FROM phone_decision_cards WHERE state = 'pending'`,
    openCodingQuestions(database),
  ]
    .filter(Boolean)
    .join(" UNION ALL ");

/** What a locked screen shows of a device that only its owner can put right. */
const DEVICE_NEEDS_THEM: Record<VoiceLocale, string> = {
  en: "A device needs your attention.",
  "es-ES": "Un dispositivo necesita tu atención.",
  "it-IT": "Un dispositivo richiede la tua attenzione.",
};

/**
 * Durable SQLite store for SkyPhone errand state, attempts, atomic idempotent effects,
 * Phone Inbox summaries, and single-use owner decision cards.
 */
export class PhoneErrandStore {
  readonly #errandListeners = new Set<(sessionId: string, errandId: string) => void>();

  onErrandChange(listener: (sessionId: string, errandId: string) => void) {
    this.#errandListeners.add(listener);
    return () => this.#errandListeners.delete(listener);
  }

  #errandChanged(sessionId: string, errandId: string) {
    recordChanged(this.#database, { kind: "errand", id: errandId });
    // Let nested transactions finish before the graph reads the committed row.
    if (this.#errandListeners.size)
      queueMicrotask(() => {
        for (const listener of this.#errandListeners) listener(sessionId, errandId);
      });
  }

  listWorkItems(sessionId: string, generation: number) {
    return this.#database
      .query<
        Pick<PhoneErrandRecord, "errandId" | "goal" | "state" | "createdAt" | "updatedAt"> & {
          isRehearsal: number;
        },
        [string, number]
      >(
        `SELECT errand_id AS errandId, goal, state, created_at AS createdAt, updated_at AS updatedAt,
         json_extract(brief_json, '$.rehearsal') IS NOT NULL AS isRehearsal
       FROM phone_errands WHERE originating_session_id = ?
         AND json_extract(brief_json, '$.originatingGeneration') = ?`,
      )
      .all(sessionId, generation);
  }

  /** The sessions that asked for an errand which is in one of these states. */
  sessionsWith(states: readonly PhoneErrandState[]): string[] {
    return this.#database
      .query<{ sessionId: string }, [string]>(
        `SELECT DISTINCT originating_session_id AS sessionId FROM phone_errands
         WHERE state IN (SELECT value FROM json_each(?)) ORDER BY sessionId`,
      )
      .all(JSON.stringify(states))
      .map(({ sessionId }) => sessionId);
  }

  readonly #inboxListeners = new Set<() => void>();
  #inboxDirty = false;

  /** Something that an item is shown with has changed, although no item has. */
  inboxMoved(): void {
    this.#inboxChanged();
  }

  onInboxChange(listener: () => void) {
    this.#inboxListeners.add(listener);
    return () => this.#inboxListeners.delete(listener);
  }

  #inboxChanged() {
    if (this.#inboxDirty || !this.#inboxListeners.size) return;
    this.#inboxDirty = true;
    queueMicrotask(() => {
      this.#inboxDirty = false;
      for (const listener of this.#inboxListeners) listener();
    });
  }
  readonly #database: Database;
  readonly #schedule: () => {
    expiry: string | null;
    question: string | null;
    work: string | null;
  };

  /** The request that an item is about. All that the inbox has of one is a single row there. */
  requestOf?: (item: PhoneInboxItem) => string | undefined;

  constructor(database: Database, options?: { ensureSchema?: boolean }) {
    this.#database = database;
    this.#schedule = ledgerHint(database, () =>
      database
        .query<{ expiry: string | null; question: string | null; work: string | null }, []>(`
          SELECT
            (SELECT min(due) FROM (
              SELECT min(expires_at) AS due FROM phone_inbox_items
              UNION ALL SELECT '' WHERE EXISTS (SELECT 1 FROM phone_inbox_items WHERE state = 'expired')
            )) AS expiry,
            (SELECT min(due) FROM (
              SELECT min(expires_at) AS due FROM phone_decision_cards WHERE state = 'pending'
              UNION ALL SELECT min(expires_at) FROM phone_inbox_items
                WHERE dedupe_key IN (${openQuestions(database)})
            )) AS question,
            (SELECT min(due) FROM (
              SELECT min(callback_expected_until) AS due FROM phone_errands WHERE state = 'awaiting_venue_callback'
              UNION ALL SELECT min(next_retry_at) FROM phone_errands WHERE state = 'scheduled_retry'
              UNION ALL SELECT '' WHERE EXISTS (
                SELECT 1 FROM phone_errand_attempts WHERE phone_session_id IS NOT NULL
                  AND wrapup_completed = 0 AND pending_outcome_json IS NOT NULL
              )
            )) AS work
        `)
        .get()!,
    );
    if (options?.ensureSchema) {
      migrateSkyPhoneErrands(database);
      addQuestionColumns(database);
    }
  }

  /** Empty timestamps mean immediate work. Compare the canonical UTC deadlines on every wake. */
  scheduledWorkDue(nowIso: string) {
    const { expiry, question, work } = this.#schedule();
    const renewal = new Date(Date.parse(nowIso) + QUESTION_RENEWED_BEFORE_MS).toISOString();
    return {
      purge: (expiry !== null && expiry <= nowIso) || (question !== null && question <= renewal),
      process: work !== null && work <= nowIso,
    };
  }

  /** Creates an isolated in-memory store with schema v68 migrated (for unit tests). */
  static inMemory(): { store: PhoneErrandStore; database: Database; close: () => void } {
    const database = new Database(":memory:", { create: true, strict: true });
    database.exec("PRAGMA foreign_keys = ON");
    migrateSkyPhoneErrands(database);
    addQuestionColumns(database);
    const store = new PhoneErrandStore(database);
    return {
      store,
      database,
      close: () => database.close(),
    };
  }

  #runTx<T>(fn: () => T): T {
    return this.#database.transaction(fn)();
  }

  createErrand(input: CreatePhoneErrandInput): PhoneErrandRecord {
    const nowIso = toCanonicalUtcIso(input.createdAt ?? new Date().toISOString());
    const updatedAt = toCanonicalUtcIso(input.updatedAt ?? nowIso);
    const normalizedPhone =
      normalizeE164PhoneNumber(input.normalizedPhone) ?? input.normalizedPhone;
    const alternatePhones = [
      ...new Set(
        (input.alternatePhones ?? [])
          .map((phone) => normalizeE164PhoneNumber(phone))
          .filter((phone): phone is string => Boolean(phone && phone !== normalizedPhone)),
      ),
    ].slice(-16);
    const validated = phoneErrandRecordSchema.parse({
      errandId: input.errandId,
      originatingSessionId: input.originatingSessionId,
      venueName: input.venueName,
      normalizedPhone,
      alternatePhones,
      goal: input.goal,
      state: input.state,
      outcomeClassification: input.outcomeClassification ?? null,
      brief: input.brief ?? null,
      policy: input.policy
        ? {
            ...input.policy,
            ...(input.policy.callbackDeadlineAt
              ? { callbackDeadlineAt: toCanonicalUtcIso(input.policy.callbackDeadlineAt) }
              : {}),
          }
        : null,
      acceptedTerms: input.acceptedTerms ?? null,
      pendingQuestion: input.pendingQuestion ?? null,
      callbackExpectedUntil: toOptionalCanonicalUtcIso(input.callbackExpectedUntil),
      callbackWindowText: input.callbackWindowText ?? null,
      nowFollowupId: input.nowFollowupId ?? null,
      nowFollowupSection: input.nowFollowupSection ?? null,
      calendarEventId: input.calendarEventId ?? null,
      commitmentLocked: input.commitmentLocked ?? false,
      retryCount: input.retryCount ?? 0,
      nextRetryAt: toOptionalCanonicalUtcIso(input.nextRetryAt),
      activePhoneSessionId: input.activePhoneSessionId ?? null,
      lastEscalationId: input.lastEscalationId ?? null,
      createdAt: nowIso,
      updatedAt,
      completedAt: toOptionalCanonicalUtcIso(input.completedAt),
      recordCalls: false,
    });

    this.#runTx(() => {
      this.#database
        .query(
          `
          INSERT INTO phone_errands (
            errand_id, originating_session_id, venue_name, normalized_phone, alternate_phones_json,
            goal, state, outcome_classification, brief_json, policy_json, accepted_terms_json,
            pending_question, callback_expected_until, callback_window_text,
            now_followup_id, now_followup_section, calendar_event_id,
            commitment_locked, retry_count, next_retry_at, active_phone_session_id,
            last_escalation_id, created_at, updated_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
          validated.errandId,
          validated.originatingSessionId,
          validated.venueName,
          validated.normalizedPhone,
          JSON.stringify(validated.alternatePhones),
          validated.goal,
          validated.state,
          validated.outcomeClassification ?? null,
          validated.brief ? JSON.stringify(validated.brief) : null,
          validated.policy ? JSON.stringify(validated.policy) : null,
          validated.acceptedTerms ? JSON.stringify(validated.acceptedTerms) : null,
          validated.pendingQuestion ?? null,
          validated.callbackExpectedUntil ?? null,
          validated.callbackWindowText ?? null,
          validated.nowFollowupId ?? null,
          validated.nowFollowupSection ?? null,
          validated.calendarEventId ?? null,
          validated.commitmentLocked ? 1 : 0,
          validated.retryCount,
          validated.nextRetryAt ?? null,
          validated.activePhoneSessionId ?? null,
          validated.lastEscalationId ?? null,
          validated.createdAt,
          validated.updatedAt,
          validated.completedAt ?? null,
        );

      if (!validated.brief?.rehearsal)
        noteWork(this.#database, { kind: "errand", id: validated.errandId });
    });
    this.#errandChanged(validated.originatingSessionId, validated.errandId);
    return validated;
  }

  getErrand(errandId: string): PhoneErrandRecord | undefined {
    return readPhoneErrand(this.#database, errandId);
  }

  findByActivePhoneSessionId(phoneSessionId: string): PhoneErrandRecord | undefined {
    const row = this.#database
      .query<PhoneErrandRow, [string]>(
        "SELECT * FROM phone_errands WHERE active_phone_session_id = ? ORDER BY updated_at DESC LIMIT 1",
      )
      .get(phoneSessionId);
    return row ? rowToErrand(row) : undefined;
  }

  listErrands(filter?: {
    states?: readonly PhoneErrandState[];
    sessionId?: string;
    limit?: number;
  }): PhoneErrandRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.states && filter.states.length > 0) {
      clauses.push(`state IN (${filter.states.map(() => "?").join(", ")})`);
      params.push(...filter.states);
    }
    if (filter?.sessionId) {
      clauses.push("originating_session_id = ?");
      params.push(filter.sessionId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(500, filter?.limit ?? 200));
    params.push(limit);
    const rows = this.#database
      .query<PhoneErrandRow, Array<string | number>>(
        `SELECT * FROM phone_errands ${where} ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(...params);
    return rows.map(rowToErrand);
  }

  updateErrand(errandId: string, patch: UpdatePhoneErrandPatch): PhoneErrandRecord | undefined {
    return this.#runTx(() => {
      const existing = this.getErrand(errandId);
      if (!existing) return undefined;

      const normalizedPhone =
        patch.normalizedPhone !== undefined
          ? (normalizeE164PhoneNumber(patch.normalizedPhone) ?? patch.normalizedPhone)
          : existing.normalizedPhone;
      const alternatePhones =
        patch.alternatePhones !== undefined
          ? [
              ...new Set(
                patch.alternatePhones
                  .map((p) => normalizeE164PhoneNumber(p))
                  .filter((p): p is string => Boolean(p && p !== normalizedPhone)),
              ),
            ].slice(-16)
          : existing.alternatePhones;

      // Single-commitment lock is monotonic: once locked, never implicitly unlocked.
      const commitmentLocked = existing.commitmentLocked || patch.commitmentLocked === true;
      const updatedAt = toCanonicalUtcIso(patch.updatedAt ?? new Date().toISOString());

      const merged = phoneErrandRecordSchema.parse({
        ...existing,
        ...(patch.venueName !== undefined ? { venueName: patch.venueName } : {}),
        normalizedPhone,
        alternatePhones,
        ...(patch.goal !== undefined ? { goal: patch.goal } : {}),
        ...(patch.state !== undefined ? { state: patch.state } : {}),
        ...(patch.outcomeClassification !== undefined
          ? { outcomeClassification: patch.outcomeClassification }
          : {}),
        ...(patch.brief !== undefined ? { brief: patch.brief } : {}),
        ...(patch.policy !== undefined
          ? {
              policy: patch.policy
                ? {
                    ...patch.policy,
                    ...(patch.policy.callbackDeadlineAt
                      ? { callbackDeadlineAt: toCanonicalUtcIso(patch.policy.callbackDeadlineAt) }
                      : {}),
                  }
                : null,
            }
          : {}),
        ...(patch.acceptedTerms !== undefined ? { acceptedTerms: patch.acceptedTerms } : {}),
        ...(patch.pendingQuestion !== undefined ? { pendingQuestion: patch.pendingQuestion } : {}),
        ...(patch.callbackExpectedUntil !== undefined
          ? { callbackExpectedUntil: toOptionalCanonicalUtcIso(patch.callbackExpectedUntil) }
          : {}),
        ...(patch.callbackWindowText !== undefined
          ? { callbackWindowText: patch.callbackWindowText }
          : {}),
        ...(patch.nowFollowupId !== undefined ? { nowFollowupId: patch.nowFollowupId } : {}),
        ...(patch.nowFollowupSection !== undefined
          ? { nowFollowupSection: patch.nowFollowupSection }
          : {}),
        ...(patch.calendarEventId !== undefined ? { calendarEventId: patch.calendarEventId } : {}),
        commitmentLocked,
        ...(patch.retryCount !== undefined ? { retryCount: patch.retryCount } : {}),
        ...(patch.nextRetryAt !== undefined
          ? { nextRetryAt: toOptionalCanonicalUtcIso(patch.nextRetryAt) }
          : {}),
        ...(patch.activePhoneSessionId !== undefined
          ? { activePhoneSessionId: patch.activePhoneSessionId }
          : {}),
        ...(patch.lastEscalationId !== undefined
          ? { lastEscalationId: patch.lastEscalationId }
          : {}),
        ...(patch.completedAt !== undefined
          ? { completedAt: toOptionalCanonicalUtcIso(patch.completedAt) }
          : {}),
        updatedAt,
        recordCalls: false,
      });

      this.#database
        .query(
          `
          UPDATE phone_errands SET
            venue_name = ?,
            normalized_phone = ?,
            alternate_phones_json = ?,
            goal = ?,
            state = ?,
            outcome_classification = ?,
            brief_json = ?,
            policy_json = ?,
            accepted_terms_json = ?,
            pending_question = ?,
            callback_expected_until = ?,
            callback_window_text = ?,
            now_followup_id = ?,
            now_followup_section = ?,
            calendar_event_id = ?,
            commitment_locked = ?,
            retry_count = ?,
            next_retry_at = ?,
            active_phone_session_id = ?,
            last_escalation_id = ?,
            updated_at = ?,
            completed_at = ?
          WHERE errand_id = ?
        `,
        )
        .run(
          merged.venueName,
          merged.normalizedPhone,
          JSON.stringify(merged.alternatePhones),
          merged.goal,
          merged.state,
          merged.outcomeClassification ?? null,
          merged.brief ? JSON.stringify(merged.brief) : null,
          merged.policy ? JSON.stringify(merged.policy) : null,
          merged.acceptedTerms ? JSON.stringify(merged.acceptedTerms) : null,
          merged.pendingQuestion ?? null,
          merged.callbackExpectedUntil ?? null,
          merged.callbackWindowText ?? null,
          merged.nowFollowupId ?? null,
          merged.nowFollowupSection ?? null,
          merged.calendarEventId ?? null,
          merged.commitmentLocked ? 1 : 0,
          merged.retryCount,
          merged.nextRetryAt ?? null,
          merged.activePhoneSessionId ?? null,
          merged.lastEscalationId ?? null,
          merged.updatedAt,
          merged.completedAt ?? null,
          errandId,
        );

      let retired = 0;
      if (["confirmed", "cancelled", "failed", "declined"].includes(merged.state)) {
        retired += this.#database
          .query(
            "UPDATE phone_decision_cards SET state = 'superseded' WHERE errand_id = ? AND state = 'pending'",
          )
          .run(errandId).changes;
      }
      // A question from one venue, answered or not, says nothing about the next one.
      if (merged.normalizedPhone !== existing.normalizedPhone)
        retired += this.#database
          .query(
            "UPDATE phone_decision_cards SET state = 'superseded' WHERE errand_id = ? AND state IN ('pending', 'answered')",
          )
          .run(errandId).changes;
      // A phone that shows the question takes it down.
      if (retired) {
        this.#closeQuestionItems(errandId, updatedAt);
        this.#inboxChanged();
      }
      this.#errandChanged(merged.originatingSessionId, merged.errandId);
      return merged;
    });
  }

  lockCommitment(errandId: string, nowIso = new Date().toISOString()): boolean {
    const result = this.#database
      .query("UPDATE phone_errands SET commitment_locked = 1, updated_at = ? WHERE errand_id = ?")
      .run(toCanonicalUtcIso(nowIso), errandId);
    return result.changes > 0;
  }

  /**
   * Lifts a precautionary commitment lock only after a status call proved nothing stands at the
   * venue. Never unlocks an errand whose earlier commitment was confirmed (`made`).
   */
  clearPossibleCommitmentLock(errandId: string, nowIso = new Date().toISOString()): boolean {
    return this.#runTx(() => {
      const existing = this.getErrand(errandId);
      if (!existing || !existing.commitmentLocked || existing.brief?.earlierCommitment === "made") {
        return false;
      }
      const updatedAt = toCanonicalUtcIso(nowIso);
      const result = this.#database
        .query("UPDATE phone_errands SET commitment_locked = 0, updated_at = ? WHERE errand_id = ?")
        .run(updatedAt, errandId);
      if (result.changes > 0) this.#errandChanged(existing.originatingSessionId, errandId);
      return result.changes > 0;
    });
  }

  recordAttempt(input: {
    attemptId?: string;
    errandId: string;
    direction: "inbound" | "outbound";
    phoneSessionId?: string | null;
    callerNumberNormalized?: string | null;
    matchConfidence?:
      | "direct_outbound"
      | "single_exact"
      | "corroborated_tool"
      | "corroborated_transcript"
      | null;
    startedAt: string;
    endedAt?: string | null;
    connected: boolean;
    outcomeClassification?: PhoneErrandOutcomeClassification | null;
    extractedFacts?: readonly SpeakerAttributedFact[];
    scrubbedSummary?: string | null;
    wrapupCompleted?: boolean;
    createdAt?: string;
  }): PhoneErrandAttempt {
    const startedAt = toCanonicalUtcIso(input.startedAt);
    const validated = phoneErrandAttemptSchema.parse({
      attemptId: input.attemptId ?? `att_${randomUUID()}`,
      errandId: input.errandId,
      direction: input.direction,
      phoneSessionId: input.phoneSessionId ?? null,
      callerNumberNormalized: input.callerNumberNormalized
        ? (normalizeE164PhoneNumber(input.callerNumberNormalized) ?? null)
        : null,
      matchConfidence: input.matchConfidence ?? null,
      startedAt,
      endedAt: toOptionalCanonicalUtcIso(input.endedAt),
      connected: input.connected,
      outcomeClassification: input.outcomeClassification ?? null,
      extractedFacts: [...(input.extractedFacts ?? [])],
      scrubbedSummary: input.scrubbedSummary ?? null,
      createdAt: toCanonicalUtcIso(input.createdAt ?? startedAt),
    });

    this.#database
      .query(
        `
        INSERT INTO phone_errand_attempts (
          attempt_id, errand_id, direction, phone_session_id, caller_number_normalized,
          match_confidence, started_at, ended_at, connected, outcome_classification,
          extracted_facts_json, scrubbed_summary, wrapup_completed, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      )
      .run(
        validated.attemptId,
        validated.errandId,
        validated.direction,
        validated.phoneSessionId ?? null,
        validated.callerNumberNormalized ?? null,
        validated.matchConfidence ?? null,
        validated.startedAt,
        validated.endedAt ?? null,
        validated.connected ? 1 : 0,
        validated.outcomeClassification ?? null,
        JSON.stringify(validated.extractedFacts),
        validated.scrubbedSummary ?? null,
        input.wrapupCompleted ? 1 : 0,
        validated.createdAt,
      );

    return validated;
  }

  /**
   * Idempotently records an attempt for `phoneSessionId` (returning any pre-existing row from a
   * crashed wrap-up attempt instead of inserting a duplicate).
   */
  recordAttemptIfAbsent(input: {
    attemptId?: string;
    errandId: string;
    direction: "inbound" | "outbound";
    phoneSessionId?: string | null;
    callerNumberNormalized?: string | null;
    matchConfidence?:
      | "direct_outbound"
      | "single_exact"
      | "corroborated_tool"
      | "corroborated_transcript"
      | null;
    startedAt: string;
    endedAt?: string | null;
    connected: boolean;
    outcomeClassification?: PhoneErrandOutcomeClassification | null;
    extractedFacts?: readonly SpeakerAttributedFact[];
    scrubbedSummary?: string | null;
    createdAt?: string;
  }): { attempt: PhoneErrandAttempt; created: boolean; wrapupCompleted: boolean } {
    return this.#runTx(() => {
      if (input.phoneSessionId) {
        const existing = this.#database
          .query<PhoneErrandAttemptRow, [string]>(
            "SELECT * FROM phone_errand_attempts WHERE phone_session_id = ? LIMIT 1",
          )
          .get(input.phoneSessionId);
        if (existing) {
          return {
            attempt: rowToAttempt(existing),
            created: false,
            wrapupCompleted: existing.wrapup_completed === 1,
          };
        }
      }
      const attempt = this.recordAttempt({ ...input, wrapupCompleted: false });
      return { attempt, created: true, wrapupCompleted: false };
    });
  }

  getAttemptByPhoneSession(
    phoneSessionId: string,
  ): { attempt: PhoneErrandAttempt; wrapupCompleted: boolean } | undefined {
    const row = this.#database
      .query<PhoneErrandAttemptRow, [string]>(
        "SELECT * FROM phone_errand_attempts WHERE phone_session_id = ? LIMIT 1",
      )
      .get(phoneSessionId);
    if (!row) return undefined;
    return {
      attempt: rowToAttempt(row),
      wrapupCompleted: row.wrapup_completed === 1,
    };
  }

  /** The phone that every call of this errand goes out from. Without one it is the usual one. */
  keepPhone(errandId: string, role: "full_line" | "outbound_companion"): void {
    this.#database
      .query("UPDATE phone_errands SET phone_role = ? WHERE errand_id = ?")
      .run(role, errandId);
  }

  phoneOf(errandId: string): "full_line" | "outbound_companion" | undefined {
    const row = this.#database
      .query<{ role: "full_line" | "outbound_companion" | null }, [string]>(
        "SELECT phone_role AS role FROM phone_errands WHERE errand_id = ?",
      )
      .get(errandId);
    return row?.role ?? undefined;
  }

  /** Who ended the call of an attempt and how far it got, for whoever looks into it later. */
  recordEnding(phoneSessionId: string, ending: CallEnding): void {
    this.#database
      .query("UPDATE phone_errand_attempts SET ending_json = ? WHERE phone_session_id = ?")
      .run(JSON.stringify(ending), phoneSessionId);
  }

  callEnding(phoneSessionId: string): CallEnding | undefined {
    const row = this.#database
      .query<{ ending: string | null }, [string]>(
        "SELECT ending_json AS ending FROM phone_errand_attempts WHERE phone_session_id = ?",
      )
      .get(phoneSessionId);
    return row?.ending ? (JSON.parse(row.ending) as CallEnding) : undefined;
  }

  /**
   * The call of this session that was about an errand, which can have had others. An errand is
   * matched while its call is set up, so that is the first one from then on.
   */
  errandCall(phoneSessionId: string): { errandId: string; callId: string } | undefined {
    return (
      this.#database
        .query<{ errandId: string; callId: string }, [string]>(`
          SELECT made.errand_id AS errandId, call.call_id AS callId
          FROM phone_errand_attempts made
          JOIN call_records call ON call.voice_session_id = made.phone_session_id
          WHERE made.phone_session_id = ?
          ORDER BY call.started_at >= made.started_at DESC,
            abs(julianday(call.started_at) - julianday(made.started_at)) LIMIT 1
        `)
        .get(phoneSessionId) ?? undefined
    );
  }

  /** What the inbox has about a call of this errand, oldest first. */
  inboxItemsOfCall(errandId: string, phoneSessionId: string): PhoneInboxItem[] {
    return this.#database
      .query<PhoneInboxItemRow, [string, string]>(`
        SELECT * FROM phone_inbox_items
        WHERE errand_id = ? AND payload_json ->> '$.callSessionId' = ? AND state <> 'expired'
        ORDER BY created_at
      `)
      .all(errandId, phoneSessionId)
      .map(rowToInboxItem);
  }

  /**
   * Store the scrubbed delivery payload with the state transition, not the raw call. What the owner
   * called off during the call stays called off, whatever was agreed there.
   */
  commitAttempt(
    input: Parameters<PhoneErrandStore["recordAttemptIfAbsent"]>[0],
    outcome: OutboundCallOutcome,
    patch: UpdatePhoneErrandPatch,
  ) {
    return this.#runTx(() => {
      const attempt = this.recordAttemptIfAbsent(input);
      const current = this.getErrand(input.errandId);
      const errand = attempt.created
        ? this.updateErrand(input.errandId, {
            ...patch,
            ...(current?.state === "cancelled" && {
              state: current.state,
              pendingQuestion: current.pendingQuestion,
              callbackExpectedUntil: null,
              callbackWindowText: null,
              completedAt: current.completedAt,
            }),
          })
        : current;
      if (!errand) throw new Error("Missing errand during wrap-up");
      if (attempt.created) {
        this.#database
          .query("UPDATE phone_errand_attempts SET pending_outcome_json = ? WHERE attempt_id = ?")
          .run(JSON.stringify(outcome), attempt.attempt.attemptId);
      }
      return { created: attempt.created, errand };
    });
  }

  pendingOutcome(phoneSessionId: string): OutboundCallOutcome | undefined {
    const row = this.#database
      .query<{ pending_outcome_json: string }, [string]>(
        "SELECT pending_outcome_json FROM phone_errand_attempts WHERE phone_session_id=? AND wrapup_completed=0 AND pending_outcome_json IS NOT NULL",
      )
      .get(phoneSessionId);
    return row ? (JSON.parse(row.pending_outcome_json) as OutboundCallOutcome) : undefined;
  }

  /** Only while its report is not finished. `summary` is what the attempt says of the call from now on. */
  updatePendingOutcome(
    phoneSessionId: string,
    outcome: OutboundCallOutcome,
    summary?: string,
  ): void {
    this.#database
      .query(
        "UPDATE phone_errand_attempts SET pending_outcome_json = ?, scrubbed_summary = coalesce(?, scrubbed_summary) WHERE phone_session_id = ? AND wrapup_completed = 0",
      )
      .run(JSON.stringify(outcome), summary ?? null, phoneSessionId);
  }

  isLatestVenueAttempt(errandId: string, sessionId: string) {
    const row = this.#database
      .query<{ id: string }, [string]>(
        "SELECT phone_session_id AS id FROM phone_errand_attempts WHERE errand_id=? AND outcome_classification IS NOT NULL ORDER BY rowid DESC LIMIT 1",
      )
      .get(errandId);
    return !row || row.id === sessionId;
  }

  pendingWrapups() {
    return this.#database
      .query<{ sessionId: string; direction: string }, []>(
        "SELECT phone_session_id AS sessionId, direction FROM phone_errand_attempts WHERE phone_session_id IS NOT NULL AND wrapup_completed=0 AND pending_outcome_json IS NOT NULL ORDER BY rowid",
      )
      .all();
  }

  hasCompletedWrapupForPhoneSession(phoneSessionId: string): boolean {
    const row = this.#database
      .query<{ found: number }, [string]>(
        "SELECT 1 AS found FROM phone_errand_attempts WHERE phone_session_id = ? AND wrapup_completed = 1 LIMIT 1",
      )
      .get(phoneSessionId);
    return row !== null;
  }

  markAttemptWrapupCompleted(phoneSessionId: string): void {
    this.#database
      .query(
        "UPDATE phone_errand_attempts SET wrapup_completed = 1, pending_outcome_json = NULL WHERE phone_session_id = ?",
      )
      .run(phoneSessionId);
  }

  listAttempts(errandId: string): PhoneErrandAttempt[] {
    const rows = this.#database
      .query<PhoneErrandAttemptRow, [string]>(
        "SELECT * FROM phone_errand_attempts WHERE errand_id = ? ORDER BY started_at ASC",
      )
      .all(errandId);
    return rows.map(rowToAttempt);
  }

  hasAttemptForPhoneSession(phoneSessionId: string): boolean {
    const row = this.#database
      .query<{ found: number }, [string]>(
        "SELECT 1 AS found FROM phone_errand_attempts WHERE phone_session_id = ? LIMIT 1",
      )
      .get(phoneSessionId);
    return row !== null;
  }

  /**
   * Atomically claims an idempotent side-effect key for an errand.
   * Returns `{ claimed: false }` if already `completed` or currently `claimed`, preventing
   * duplicate owner chat posts, Now.md edits, calendar writes, Hindsight retentions, or orders.
   */
  claimEffect(
    effectKey: string,
    errandId: string,
    effectType: PhoneErrandEffectType,
    payloadHash: string,
    nowIso = new Date().toISOString(),
  ): ClaimEffectResult {
    const canonicalNow = toCanonicalUtcIso(nowIso);
    return this.#runTx(() => {
      const existing = this.#database
        .query<PhoneErrandEffectRow, [string]>(
          "SELECT * FROM phone_errand_effects WHERE effect_key = ?",
        )
        .get(effectKey);
      if (existing) {
        if (existing.status === "completed") {
          return {
            claimed: false as const,
            status: "completed" as const,
            ...(existing.external_ref ? { externalRef: existing.external_ref } : {}),
          };
        }
        if (existing.status === "claimed") {
          return {
            claimed: false as const,
            status: "claimed" as const,
            ...(existing.external_ref ? { externalRef: existing.external_ref } : {}),
          };
        }
        // Previously failed (or recovered reclaimable idempotent effect) -> re-claim cleanly.
        this.#database
          .query(
            `
            UPDATE phone_errand_effects
            SET status = 'claimed', payload_hash = ?, created_at = ?, completed_at = NULL
            WHERE effect_key = ?
          `,
          )
          .run(payloadHash, canonicalNow, effectKey);
        return { claimed: true as const };
      }

      this.#database
        .query(
          `
          INSERT INTO phone_errand_effects (
            effect_key, errand_id, effect_type, status, external_ref, payload_hash, created_at, completed_at
          ) VALUES (?, ?, ?, 'claimed', NULL, ?, ?, NULL)
        `,
        )
        .run(effectKey, errandId, effectType, payloadHash, canonicalNow);
      return { claimed: true as const };
    });
  }

  /**
   * Errands whose calendar event was sent off in this time, and which still wait for the venue to ring
   * back. The calendar can have confirmed it later, or not at all.
   */
  openWithEventFrom(
    from: string,
    to: string,
  ): { errand: PhoneErrandRecord; isConfirmed: boolean }[] {
    return this.#database
      .query<PhoneErrandRow & { event_status: string }, [string, string]>(`
        SELECT errand.*, saved.status AS event_status FROM phone_errands errand
        JOIN phone_errand_effects saved ON saved.errand_id = errand.errand_id
        WHERE saved.effect_type = 'calendar_upsert' 
          AND saved.created_at BETWEEN ? AND ? AND errand.state = 'awaiting_venue_callback'
      `)
      .all(toCanonicalUtcIso(from), toCanonicalUtcIso(to))
      .map((row) => ({ errand: rowToErrand(row), isConfirmed: row.event_status === "completed" }));
  }

  completeEffect(effectKey: string, externalRef?: string, nowIso = new Date().toISOString()): void {
    this.#database
      .query(
        `
        UPDATE phone_errand_effects
        SET status = 'completed', external_ref = COALESCE(?, external_ref), completed_at = ?
        WHERE effect_key = ?
      `,
      )
      .run(externalRef ?? null, toCanonicalUtcIso(nowIso), effectKey);
  }

  failEffect(effectKey: string): void {
    this.#database
      .query(
        "UPDATE phone_errand_effects SET status = 'failed' WHERE effect_key = ? AND status = 'claimed'",
      )
      .run(effectKey);
  }

  hasCompletedEffect(effectKey: string): boolean {
    const row = this.#database
      .query<{ found: number }, [string]>(
        "SELECT 1 AS found FROM phone_errand_effects WHERE effect_key = ? AND status = 'completed' LIMIT 1",
      )
      .get(effectKey);
    return row !== null;
  }

  getEffect(effectKey: string): PhoneErrandEffectRecord | undefined {
    const row = this.#database
      .query<PhoneErrandEffectRow, [string]>(
        "SELECT * FROM phone_errand_effects WHERE effect_key = ?",
      )
      .get(effectKey);
    return row ? rowToEffect(row) : undefined;
  }

  /**
   * Returns open errands strictly in `awaiting_venue_callback` for inbound callback matching,
   * along with caller-ID match classification (`single_exact`, `ambiguous_multiple`,
   * `no_number_match`, or `none`).
   *
   * Security invariant:
   * - Caller ID is strictly a hint, NEVER authentication.
   * - `awaiting_owner_input` errands are NEVER eligible for inbound venue callback matching
   *   (they are exposed only in `awaitingOwnerInputErrands` for inspection, never in
   *   `numberMatched` or `allOpenCallbackErrands`).
   */
  findPendingCallbackCandidates(
    normalizedCallerNumber: string | null | undefined,
    _nowIso = new Date().toISOString(),
  ): PendingCallbackCandidates {
    const rows = this.#database
      .query<PhoneErrandRow, []>(
        `
        SELECT * FROM phone_errands
        WHERE state IN ('awaiting_venue_callback', 'awaiting_owner_input')
        ORDER BY updated_at DESC
      `,
      )
      .all();
    const allOpen = rows.map(rowToErrand);
    const awaitingCallback = allOpen.filter((errand) => errand.state === "awaiting_venue_callback");
    const awaitingOwnerInput = allOpen.filter((errand) => errand.state === "awaiting_owner_input");

    if (awaitingCallback.length === 0) {
      return {
        matchMode: "none",
        numberMatched: [],
        allOpenCallbackErrands: [],
        awaitingOwnerInputErrands: awaitingOwnerInput,
      };
    }

    const caller = normalizeE164PhoneNumber(normalizedCallerNumber);
    const matchesCaller = (errand: PhoneErrandRecord): boolean =>
      Boolean(
        caller && (errand.normalizedPhone === caller || errand.alternatePhones.includes(caller)),
      );

    // Strictly match ONLY `awaiting_venue_callback` errands — NEVER fall back to `awaiting_owner_input`.
    const numberMatched = awaitingCallback.filter(matchesCaller);

    let matchMode: CallbackMatchMode;
    if (numberMatched.length === 1) {
      matchMode = "single_exact";
    } else if (numberMatched.length >= 2) {
      matchMode = "ambiguous_multiple";
    } else {
      matchMode = "no_number_match";
    }

    return {
      matchMode,
      numberMatched,
      allOpenCallbackErrands: awaitingCallback,
      awaitingOwnerInputErrands: awaitingOwnerInput,
    };
  }

  listDueCallbackDeadlines(nowIso: string): PhoneErrandRecord[] {
    const canonicalNow = toCanonicalUtcIso(nowIso);
    const rows = this.#database
      .query<PhoneErrandRow, [string]>(
        `
        SELECT * FROM phone_errands
        WHERE state = 'awaiting_venue_callback'
          AND callback_expected_until IS NOT NULL
          AND callback_expected_until <= ?
        ORDER BY callback_expected_until ASC
      `,
      )
      .all(canonicalNow);
    return rows.map(rowToErrand);
  }

  listDueRetries(nowIso: string): PhoneErrandRecord[] {
    const canonicalNow = toCanonicalUtcIso(nowIso);
    const rows = this.#database
      .query<PhoneErrandRow, [string]>(
        `
        SELECT * FROM phone_errands
        WHERE state = 'scheduled_retry'
          AND next_retry_at IS NOT NULL
          AND next_retry_at <= ?
        ORDER BY next_retry_at ASC
      `,
      )
      .all(canonicalNow);
    return rows.map(rowToErrand);
  }

  createDecisionCard(input: CreateDecisionCardInput): PhoneDecisionCard {
    return this.#runTx(() => {
      const createdAt = toCanonicalUtcIso(input.createdAt ?? new Date().toISOString());
      const expiresAt = new Date(
        Date.parse(createdAt) + PHONE_QUESTION_RENEWED_FOR_MS,
      ).toISOString();

      let nextRevision = 1;
      if (input.errandId) {
        const latest = this.#database
          .query<{ max_rev: number | null }, [string]>(
            "SELECT MAX(revision) AS max_rev FROM phone_decision_cards WHERE errand_id = ?",
          )
          .get(input.errandId);
        if (latest?.max_rev && latest.max_rev >= 1) {
          nextRevision = latest.max_rev + 1;
        }
        if (input.supersedePreviousForErrand !== false) {
          this.#database
            .query(
              "UPDATE phone_decision_cards SET state = 'superseded' WHERE errand_id = ? AND state = 'pending'",
            )
            .run(input.errandId);
          this.#closeQuestionItems(input.errandId, createdAt);
        }
      }

      const card = phoneDecisionCardSchema.parse({
        cardId: input.cardId ?? `card_${randomUUID()}`,
        ...(input.errandId ? { errandId: input.errandId } : {}),
        sessionId: input.sessionId,
        revision: nextRevision,
        title: input.title,
        question: input.question,
        lockScreenPrompt: input.lockScreenPrompt,
        urgency: input.urgency,
        state: "pending",
        options: [...input.options],
        allowFreeText: input.allowFreeText,
        createdAt,
        expiresAt,
        singleUseNonce: randomUUID(),
      });

      this.#database
        .query(
          `
          INSERT INTO phone_decision_cards (
            card_id, errand_id, session_id, revision, state, single_use_nonce,
            payload_json, answer_json, idempotency_key, created_at, expires_at, answered_at,
            useful_until
          ) VALUES (?, ?, ?, ?, 'pending', ?, ?, NULL, NULL, ?, ?, NULL, ?)
        `,
        )
        .run(
          card.cardId,
          card.errandId ?? null,
          card.sessionId,
          card.revision,
          card.singleUseNonce,
          JSON.stringify({
            title: card.title,
            question: card.question,
            lockScreenPrompt: card.lockScreenPrompt,
            urgency: card.urgency,
            options: card.options,
            allowFreeText: card.allowFreeText,
          }),
          card.createdAt,
          card.expiresAt,
          toOptionalCanonicalUtcIso(input.usefulUntil) ?? null,
        );

      this.#inboxChanged();
      return card;
    });
  }

  getDecisionCard(cardId: string): PhoneDecisionCard | undefined {
    const row = this.#database
      .query<PhoneDecisionCardRow, [string]>("SELECT * FROM phone_decision_cards WHERE card_id = ?")
      .get(cardId);
    return row ? rowToDecisionCard(row) : undefined;
  }

  /** When what the card asks about has passed, if she could tell as she asked. */
  decisionUsefulUntil(cardId: string): string | undefined {
    return (
      this.#database
        .query<{ until: string | null }, [string]>(
          "SELECT useful_until AS until FROM phone_decision_cards WHERE card_id = ?",
        )
        .get(cardId)?.until ?? undefined
    );
  }

  /** What the card asks about has passed, so nobody waits for the answer any more. */
  expireDecisionCard({ cardId, errandId }: PhoneDecisionCard, nowIso: string): PhoneDecisionCard {
    return this.#runTx(() => {
      this.#database
        .query(
          "UPDATE phone_decision_cards SET state = 'expired' WHERE card_id = ? AND state = 'pending'",
        )
        .run(cardId);
      if (errandId) this.#closeQuestionItems(errandId, nowIso);
      this.#inboxChanged();
      return this.getDecisionCard(cardId)!;
    });
  }

  getPendingDecisionCardForErrand(errandId: string): PhoneDecisionCard | undefined {
    const row = this.#database
      .query<PhoneDecisionCardRow, [string]>(
        "SELECT * FROM phone_decision_cards WHERE errand_id = ? AND state = 'pending' ORDER BY revision DESC LIMIT 1",
      )
      .get(errandId);
    return row ? rowToDecisionCard(row) : undefined;
  }

  /** The venue's offer the owner last said yes to. It may differ from the original goal. */
  acceptedOffer(
    errandId: string,
  ): { question: string; askedAt: string; condition?: string } | undefined {
    const { card, answer } = this.#lastDecision(errandId);
    return card && answer?.kind === "yes"
      ? { question: card.question, askedAt: card.createdAt, condition: card.freeTextReply }
      : undefined;
  }

  /** What the next call is for: the answer on this card, or an order of the owner without one. */
  setAnswerToTake(errandId: string, cardId: string | null): void {
    this.#database.run("UPDATE phone_errands SET answered_card_id = ? WHERE errand_id = ?", [
      cardId,
      errandId,
    ]);
  }

  /** The answer that the next call takes to the venue, and until when a yes helps. */
  answerToTake(errandId: string): { usefulUntil?: string | undefined } | undefined {
    const row = this.#database
      .query<PhoneDecisionCardRow, [string]>(
        `SELECT * FROM phone_decision_cards
         WHERE card_id = (SELECT answered_card_id FROM phone_errands WHERE errand_id = ?)`,
      )
      .get(errandId);
    if (!row) return undefined;
    const { options, selectedOptionId } = rowToDecisionCard(row);
    const isYes = options.some(({ id, kind }) => id === selectedOptionId && kind === "yes");
    return { usefulUntil: (isYes && row.useful_until) || undefined };
  }

  /** Whether the owner's last word since then was no. An older no was about another call. */
  refusedSince(errandId: string, since: string): boolean {
    const { card, answer } = this.#lastDecision(errandId);
    return answer?.kind === "no" && Date.parse(card?.answeredAt ?? "") >= Date.parse(since);
  }

  #lastDecision(errandId: string) {
    const row = this.#database
      .query<PhoneDecisionCardRow, [string]>(
        "SELECT * FROM phone_decision_cards WHERE errand_id = ? AND state = 'answered' ORDER BY answered_at DESC LIMIT 1",
      )
      .get(errandId);
    const card = row && rowToDecisionCard(row);
    return { card, answer: card?.options.find(({ id }) => id === card.selectedOptionId) };
  }

  updateDecisionCardSession(cardId: string, sessionId: string): void {
    this.#database
      .query(
        "UPDATE phone_decision_cards SET session_id = ? WHERE card_id = ? AND state = 'pending'",
      )
      .run(sessionId, cardId);
  }

  listPendingDecisionCards(): PhoneDecisionCard[] {
    const rows = this.#database
      .query<PhoneDecisionCardRow, []>(
        `
        SELECT * FROM phone_decision_cards
        WHERE state = 'pending'
        ORDER BY created_at DESC
        LIMIT 50
      `,
      )
      .all();
    return rows.map(rowToDecisionCard);
  }

  /**
   * Answers a durable `PhoneDecisionCard` atomically and idempotently by
   * `cardId + revision + clientRequestId`, however long ago it was asked. Duplicate, stale, or
   * expired replies return harmless non-mutating statuses (`already_answered`, `stale`, `expired`).
   */
  answerDecisionCard(
    rawRequest: PhoneDecisionReplyRequest,
    nowIso = new Date().toISOString(),
    locale: VoiceLocale = "en",
  ): PhoneDecisionReplyResponse {
    const words = errandTexts(locale).decisionReply;
    const canonicalNow = toCanonicalUtcIso(nowIso);
    const parsed = phoneDecisionReplyRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      return {
        ok: false,
        status: "invalid",
        note: "Invalid decision reply payload.",
      };
    }
    const request = parsed.data;

    return this.#runTx(() => {
      const row = this.#database
        .query<PhoneDecisionCardRow, [string]>(
          "SELECT * FROM phone_decision_cards WHERE card_id = ?",
        )
        .get(request.cardId);
      if (!row) {
        return {
          ok: false,
          status: "not_found" as const,
          note: words.missing,
        };
      }

      const card = rowToDecisionCard(row);
      const idempotencyKey = `${request.cardId}:${request.revision}:${request.clientRequestId}`;

      if (card.state === "answered") {
        return {
          ok: true,
          status: "already_answered" as const,
          card,
          ...(card.errandId ? { errandId: card.errandId } : {}),
          note: row.idempotency_key === idempotencyKey ? words.already : words.answered,
        };
      }

      if (card.state === "superseded") {
        return {
          ok: true,
          status: "stale" as const,
          card,
          ...(card.errandId ? { errandId: card.errandId } : {}),
          note: words.newer,
        };
      }

      if (card.state === "expired") {
        return {
          ok: true,
          status: "expired" as const,
          card,
          ...(card.errandId ? { errandId: card.errandId } : {}),
          note: words.expired,
        };
      }

      if (!isReplyTo(card, request)) {
        return {
          ok: true,
          status: "stale" as const,
          card,
          ...(card.errandId ? { errandId: card.errandId } : {}),
          note: words.stale,
        };
      }

      if (
        request.selectedOptionId &&
        !card.options.some((option) => option.id === request.selectedOptionId)
      ) {
        return {
          ok: false,
          status: "invalid" as const,
          card,
          note: `Unknown option "${request.selectedOptionId}".`,
        };
      }
      if (request.freeTextReply && !card.allowFreeText) {
        return {
          ok: false,
          status: "invalid" as const,
          card,
          note: words.noText,
        };
      }

      if (
        !request.freeTextReply &&
        card.options.some(
          (option) => option.id === request.selectedOptionId && option.kind === "other",
        )
      ) {
        return { ok: false, status: "invalid" as const, note: words.other };
      }
      const answerPayload = {
        ...(request.selectedOptionId ? { selectedOptionId: request.selectedOptionId } : {}),
        ...(request.freeTextReply ? { freeTextReply: request.freeTextReply } : {}),
      };
      this.#database
        .query(
          `
          UPDATE phone_decision_cards
          SET state = 'answered', answer_json = ?, idempotency_key = ?, answered_at = ?
          WHERE card_id = ? AND state = 'pending' AND revision = ?
        `,
        )
        .run(
          JSON.stringify(answerPayload),
          idempotencyKey,
          canonicalNow,
          card.cardId,
          card.revision,
        );

      if (card.errandId) this.#closeQuestionItems(card.errandId, canonicalNow);
      this.#inboxChanged();
      const updated = this.getDecisionCard(card.cardId)!;
      return {
        ok: true,
        status: "accepted" as const,
        card: updated,
        ...(updated.errandId ? { errandId: updated.errandId } : {}),
      };
    });
  }

  /** An interrupted errand has no wrap-up to tell the owner how it ended. */
  #reportInterrupted(
    errand: PhoneErrandRecord,
    key: string,
    interrupted: "call" | "dial",
    locale: VoiceLocale | undefined,
  ): void {
    if (isGoalCall(errand.errandId)) return;
    const text = errandTexts(locale);
    const itemId = `inbox_${randomUUID()}`;
    this.upsertInboxItem({
      itemId,
      kind: "errand_update",
      priority: "high",
      state: "unread",
      errandId: errand.errandId,
      sessionId: errand.originatingSessionId,
      title: `${errand.venueName.slice(0, 130)} — ${text.title.cutOff}`,
      summary: interrupted === "call" ? text.inbox.cutOffOnCall : text.inbox.cutOffOnDial,
      lockScreenSummary: text.lockScreen.cutOff,
      agreements: [],
      openItems: [errand.goal.slice(0, 280)],
      actions: [{ id: "open", label: text.action.open, kind: "open" }],
      deepLink: `overseer://phone-inbox/${itemId}`,
      createdAt: errand.updatedAt,
      updatedAt: errand.updatedAt,
      expiresAt: new Date(
        Date.parse(errand.updatedAt) + PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
      ).toISOString(),
      dedupeKey: `phone-inbox:interrupted:${key}`,
    });
  }

  /** Save any work that depends on the item in the same commit, before notifying readers. */
  upsertInboxItem(
    rawItem: PhoneInboxItem,
    onSave?: (item: PhoneInboxItem) => void,
  ): PhoneInboxItem {
    const item = phoneInboxItemSchema.parse({
      ...rawItem,
      createdAt: toCanonicalUtcIso(rawItem.createdAt),
      updatedAt: toCanonicalUtcIso(rawItem.updatedAt),
      expiresAt: toCanonicalUtcIso(rawItem.expiresAt),
      ...(rawItem.reviewedAt ? { reviewedAt: toCanonicalUtcIso(rawItem.reviewedAt) } : {}),
    });
    return this.#runTx(() => {
      const existing = this.#database
        .query<PhoneInboxItemRow, [string]>("SELECT * FROM phone_inbox_items WHERE dedupe_key = ?")
        .get(item.dedupeKey);

      const effectiveItem: PhoneInboxItem = existing
        ? phoneInboxItemSchema.parse({
            ...item,
            itemId: existing.item_id,
            createdAt: existing.created_at,
          })
        : item;

      const payloadJson = JSON.stringify({
        title: effectiveItem.title,
        summary: effectiveItem.summary,
        whatsappMessage: effectiveItem.whatsappMessage,
        whatsappAudio: effectiveItem.whatsappAudio,
        ...(effectiveItem.job ? { job: effectiveItem.job } : {}),
        lockScreenSummary: effectiveItem.lockScreenSummary,
        ...(effectiveItem.callSessionId ? { callSessionId: effectiveItem.callSessionId } : {}),
        ...(effectiveItem.agreements ? { agreements: effectiveItem.agreements } : {}),
        ...(effectiveItem.openItems ? { openItems: effectiveItem.openItems } : {}),
        ...(effectiveItem.scrubbedTranscript
          ? { scrubbedTranscript: effectiveItem.scrubbedTranscript }
          : {}),
        ...(effectiveItem.linkedCalendarEventId
          ? { linkedCalendarEventId: effectiveItem.linkedCalendarEventId }
          : {}),
        ...(effectiveItem.linkedNowFollowupId
          ? { linkedNowFollowupId: effectiveItem.linkedNowFollowupId }
          : {}),
        ...(effectiveItem.decisionCardId ? { decisionCardId: effectiveItem.decisionCardId } : {}),
        actions: effectiveItem.actions,
        deepLink: effectiveItem.deepLink,
      });

      if (existing) {
        this.#database
          .query(
            `
            UPDATE phone_inbox_items
            SET kind = ?, priority = ?, state = ?, errand_id = ?, session_id = ?,
                payload_json = ?, updated_at = ?, expires_at = ?, reviewed_at = ?
            WHERE dedupe_key = ?
          `,
          )
          .run(
            effectiveItem.kind,
            effectiveItem.priority,
            effectiveItem.state,
            effectiveItem.errandId ?? null,
            effectiveItem.sessionId ?? null,
            payloadJson,
            effectiveItem.updatedAt,
            effectiveItem.expiresAt,
            effectiveItem.reviewedAt ?? null,
            effectiveItem.dedupeKey,
          );
      } else {
        this.#database
          .query(
            `
            INSERT INTO phone_inbox_items (
              item_id, dedupe_key, kind, priority, state, errand_id, session_id,
              payload_json, created_at, updated_at, expires_at, reviewed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          )
          .run(
            effectiveItem.itemId,
            effectiveItem.dedupeKey,
            effectiveItem.kind,
            effectiveItem.priority,
            effectiveItem.state,
            effectiveItem.errandId ?? null,
            effectiveItem.sessionId ?? null,
            payloadJson,
            effectiveItem.createdAt,
            effectiveItem.updatedAt,
            effectiveItem.expiresAt,
            effectiveItem.reviewedAt ?? null,
          );
      }

      onSave?.(effectiveItem);
      this.#expireTogether(effectiveItem);
      this.#renewQuestions(effectiveItem.updatedAt);
      this.#inboxChanged();
      return effectiveItem;
    });
  }

  /** Keeps every question that somebody still waits for. It is not announced again. */
  #renewQuestions(nowIso: string): number {
    const after = (ms: number) => new Date(Date.parse(nowIso) + ms).toISOString();
    const until = after(PHONE_QUESTION_RENEWED_FOR_MS);
    const renewal = after(QUESTION_RENEWED_BEFORE_MS);
    // First, so that its item is not taken for one of an open question.
    const lapsed = this.#database
      .query(
        `UPDATE phone_decision_cards SET state = 'expired'
         WHERE state = 'pending' AND ${ranOutBefore("created_at")}`,
      )
      .run(nowIso).changes;
    return (
      lapsed +
      this.#database
        .query(
          "UPDATE phone_decision_cards SET expires_at = ? WHERE state = 'pending' AND expires_at <= ?",
        )
        .run(until, renewal).changes +
      this.#database
        .query(
          `UPDATE phone_inbox_items SET expires_at = ?
           WHERE expires_at <= ? AND NOT ${ranOutBefore("updated_at")}
             AND dedupe_key IN (${openQuestions(this.#database)})`,
        )
        .run(until, renewal, nowIso).changes
    );
  }

  /** Nobody waits for these answers any more, so their items stay no longer than any that was read. */
  #closeQuestionItems(errandId: string, nowIso: string): void {
    const until = new Date(Date.parse(nowIso) + PHONE_INBOX_POST_REVIEW_TTL_MS).toISOString();
    this.#database
      .query(
        `UPDATE phone_inbox_items
         SET state = 'acted', reviewed_at = COALESCE(reviewed_at, ?), updated_at = ?,
             expires_at = min(expires_at, ?)
         WHERE state IN ('unread', 'read') AND dedupe_key IN (
           SELECT ${DECISION_ITEM_KEY} FROM phone_decision_cards
           WHERE errand_id = ? AND state <> 'pending'
         )`,
      )
      .run(nowIso, nowIso, until, errandId);
  }

  /** Puts what a device needs from the owner in the inbox once, or takes it out again. */
  reportDeviceHealth(
    {
      key,
      alert,
      lockScreenSummary,
    }: DeviceHealthReport & { lockScreenSummary?: string | undefined },
    locale: VoiceLocale = "en",
  ): void {
    const dedupeKey = `device-health:${key}`;
    this.#runTx(() => {
      if (!alert) {
        this.#database.query("DELETE FROM phone_inbox_items WHERE dedupe_key = ?").run(dedupeKey);
        this.#inboxChanged();
        return;
      }
      // Said again, it keeps what the owner did with it.
      const isThere = this.#database
        .query("SELECT 1 FROM phone_inbox_items WHERE dedupe_key = ?")
        .get(dedupeKey);
      if (isThere) return;
      const itemId = `inbox_${randomUUID()}`;
      const now = new Date().toISOString();
      this.upsertInboxItem({
        itemId,
        kind: "device_health",
        priority: "high",
        state: "unread",
        ...alert,
        lockScreenSummary: lockScreenSummary ?? DEVICE_NEEDS_THEM[locale],
        actions: [],
        deepLink: `overseer://phone-inbox/${itemId}`,
        createdAt: now,
        updatedAt: now,
        dedupeKey,
      });
    });
  }

  /** The owner deleted this conversation, and with it what it left in the inbox. */
  purgeSession(sessionId: string): void {
    purgePhoneErrandsForSession(this.#database, sessionId);
    this.#inboxChanged();
  }

  /** What the item is about stays open for longer. */
  keepInboxItem(itemId: string, until: number): void {
    this.#database
      .query("UPDATE phone_inbox_items SET expires_at = ? WHERE item_id = ?")
      .run(new Date(until).toISOString(), itemId);
    this.#inboxChanged();
  }

  /** Only remove the review copy, never cancel an errand or consume a pending decision. */
  removeInboxItem(itemId: string): void {
    this.#database.query("DELETE FROM phone_inbox_items WHERE item_id = ?").run(itemId);
    this.#inboxChanged();
  }

  /** Marks an inbox item reviewed and tightens its expiry to the brief post-review purge window. */
  markInboxItemReviewed(
    itemId: string,
    nextState: "read" | "acted" | "dismissed",
    nowIso = new Date().toISOString(),
  ): PhoneInboxItem | undefined {
    const canonicalNow = toCanonicalUtcIso(nowIso);
    return this.#runTx(() => {
      const row = this.#database
        .query<PhoneInboxItemRow, [string]>("SELECT * FROM phone_inbox_items WHERE item_id = ?")
        .get(itemId);
      if (!row) return undefined;

      const nowMs = Date.parse(canonicalNow);
      const postReviewExpiryMs =
        (Number.isFinite(nowMs) ? nowMs : Date.now()) + PHONE_INBOX_POST_REVIEW_TTL_MS;
      const existingExpiryMs = Date.parse(row.expires_at);
      const nextExpiryIso = new Date(
        Number.isFinite(existingExpiryMs)
          ? Math.min(existingExpiryMs, postReviewExpiryMs)
          : postReviewExpiryMs,
      ).toISOString();

      this.#database
        .query(
          `
          UPDATE phone_inbox_items
          SET state = ?, reviewed_at = COALESCE(reviewed_at, ?), updated_at = ?, expires_at = ?
          WHERE item_id = ?
        `,
        )
        .run(nextState, canonicalNow, canonicalNow, nextExpiryIso, itemId);
      this.#expireTogether(rowToInboxItem(row));
      this.#renewQuestions(canonicalNow);
      this.#inboxChanged();

      const updated = this.#database
        .query<PhoneInboxItemRow, [string]>("SELECT * FROM phone_inbox_items WHERE item_id = ?")
        .get(itemId);
      return updated ? rowToInboxItem(updated) : undefined;
    });
  }

  /**
   * What came of one request stays and goes as a whole, for as long as its last part does. An answer
   * that is out of date would otherwise outlive the one that replaced it, and stand there alone.
   */
  #expireTogether(item: PhoneInboxItem): void {
    const request = this.requestOf?.(item);
    if (request === undefined) return;
    const row = this.#database
      .query<PhoneInboxItemRow, []>("SELECT * FROM phone_inbox_items WHERE kind = 'job_result'")
      .all()
      .map(rowToInboxItem)
      .filter((one) => this.requestOf!(one) === request);
    const until = Math.max(
      ...row.map(({ state, expiresAt, reviewedAt }) => {
        const ownMs = Date.parse(expiresAt);
        return state === "unread" || !reviewedAt
          ? ownMs
          : Math.min(ownMs, Date.parse(reviewedAt) + PHONE_INBOX_POST_REVIEW_TTL_MS);
      }),
    );
    const expiresAt = new Date(until).toISOString();
    for (const one of row)
      if (one.expiresAt !== expiresAt)
        this.#database
          .query("UPDATE phone_inbox_items SET expires_at = ? WHERE item_id = ?")
          .run(expiresAt, one.itemId);
  }

  listInboxItems(options?: {
    nowIso?: string;
    includeExpired?: boolean;
    limit?: number;
    kind?: PhoneInboxItem["kind"];
  }): PhoneInboxItem[] {
    const limit = Math.max(1, Math.min(200, options?.limit ?? 100));
    if (options?.includeExpired) {
      const rows = this.#database
        .query<PhoneInboxItemRow, [string | null, string | null, number]>(
          "SELECT * FROM phone_inbox_items WHERE (? IS NULL OR kind=?) ORDER BY updated_at DESC LIMIT ?",
        )
        .all(options.kind ?? null, options.kind ?? null, limit);
      return rows.map(rowToInboxItem);
    }
    const nowIso = toCanonicalUtcIso(options?.nowIso ?? new Date().toISOString());
    // A busy chat must not push past the limit the unread result of an errand or a job, the report of
    // a call, what only the owner can fix on a device, or a question that somebody waits with.
    const rows = this.#database
      .query<PhoneInboxItemRow, [string, string | null, string | null, number]>(
        `
        SELECT * FROM (
          SELECT * FROM phone_inbox_items
          WHERE state <> 'expired' AND expires_at > ? AND (? IS NULL OR kind=?)
          ORDER BY dedupe_key IN (${openQuestions(this.#database)}) DESC,
            (errand_id IS NOT NULL OR kind IN ('call_summary', 'job_result', 'device_health'))
            AND state = 'unread' DESC,
            (priority = 'critical' AND state = 'unread') DESC, updated_at DESC
          LIMIT ?
        ) ORDER BY (priority = 'critical' AND state = 'unread') DESC, updated_at DESC
      `,
      )
      .all(nowIso, options?.kind ?? null, options?.kind ?? null, limit);
    return rows.map(rowToInboxItem);
  }

  /** The item with this key, unless the owner has read it or it has expired. */
  unreadInboxItem(dedupeKey: string): PhoneInboxItem | undefined {
    const row = this.#database
      .query<PhoneInboxItemRow, [string, string]>(
        "SELECT * FROM phone_inbox_items WHERE dedupe_key = ? AND state = 'unread' AND expires_at > ?",
      )
      .get(dedupeKey, toCanonicalUtcIso(new Date().toISOString()));
    return row ? rowToInboxItem(row) : undefined;
  }

  inboxItem(itemId: string): PhoneInboxItem | undefined {
    const row = this.#database
      .query<PhoneInboxItemRow, [string]>("SELECT * FROM phone_inbox_items WHERE item_id = ?")
      .get(itemId);
    return row ? rowToInboxItem(row) : undefined;
  }

  /** The item with this key, also if the owner has read it, for as long as it is in the inbox. */
  currentInboxItem(dedupeKey: string): PhoneInboxItem | undefined {
    const row = this.#database
      .query<PhoneInboxItemRow, [string, string]>(
        "SELECT * FROM phone_inbox_items WHERE dedupe_key = ? AND state <> 'expired' AND expires_at > ?",
      )
      .get(dedupeKey, toCanonicalUtcIso(new Date().toISOString()));
    return row ? rowToInboxItem(row) : undefined;
  }

  /**
   * WhatsApp items still waiting for a transcript, newest first. Includes audio saved before
   * attachments were recorded, which only has the summary "audio".
   */
  listUntranscribedWhatsApp(): PhoneInboxItem[] {
    return this.#database
      .query<PhoneInboxItemRow, [string]>(
        `
        SELECT * FROM phone_inbox_items
        WHERE kind='whatsapp' AND state<>'expired' AND expires_at>? AND (
          payload_json->>'$.whatsappAudio.transcript.status'='pending'
          OR (
            payload_json->>'$.whatsappAudio' IS NULL
            AND payload_json->>'$.whatsappMessage' IS NOT NULL
            AND (
              payload_json->>'$.summary'='audio' OR payload_json->>'$.summary' GLOB '* · audio'
            )
          )
        )
        ORDER BY created_at DESC
      `,
      )
      .all(new Date().toISOString())
      .map(rowToInboxItem);
  }

  /** Saves audio details in place, so a late transcript does not reorder or reopen the item. */
  setWhatsAppAudio(itemId: string, audio: WhatsAppAudio, summary?: string): void {
    const patch = { whatsappAudio: whatsappAudioSchema.parse(audio), ...(summary && { summary }) };
    const { changes } = this.#database
      .query(
        "UPDATE phone_inbox_items SET payload_json=json_patch(payload_json, ?) WHERE item_id=? AND kind='whatsapp'",
      )
      .run(JSON.stringify(patch), itemId);
    if (changes) this.#inboxChanged();
  }

  getCurrentWhatsAppAudio(itemId: string): (WhatsAppAudio & { account?: string }) | undefined {
    const row = this.#database
      .query<PhoneInboxItemRow, [string, string]>(
        "SELECT * FROM phone_inbox_items WHERE item_id=? AND kind='whatsapp' AND state<>'expired' AND expires_at>?",
      )
      .get(itemId, new Date().toISOString());
    if (!row) return;
    const { whatsappAudio: audio, whatsappMessage: { account } = {} } = rowToInboxItem(row);
    return audio && { ...audio, ...(account && { account }) };
  }

  hasCurrentWhatsAppItem(itemId: string): boolean {
    return !!this.#database
      .query(
        "SELECT 1 FROM phone_inbox_items WHERE item_id=? AND kind='whatsapp' AND state<>'expired' AND expires_at>?",
      )
      .get(itemId, new Date().toISOString());
  }

  getInboxSnapshot(nowIso = new Date().toISOString(), kind?: "whatsapp"): PhoneInboxSnapshot {
    const canonicalNow = toCanonicalUtcIso(nowIso);
    const items = this.listInboxItems({ nowIso: canonicalNow, limit: 200, kind });
    const pendingDecisions = kind ? [] : this.listPendingDecisionCards();
    const unreadCount = items.filter((item) => item.state === "unread").length;
    return phoneInboxSnapshotSchema.parse({
      items,
      pendingDecisions,
      unreadCount,
      updatedAt: canonicalNow,
      recordCalls: false,
    });
  }

  /** Purges expired inbox items (review-then-delete), but no question that is still open. */
  purgeExpiredInboxItems(nowIso = new Date().toISOString()): { purgedInboxCount: number } {
    const canonicalNow = toCanonicalUtcIso(nowIso);
    return this.#runTx(() => {
      // The apps go by the time that they were given last.
      if (this.#renewQuestions(canonicalNow)) this.#inboxChanged();
      const inboxDeleted = this.#database
        .query("DELETE FROM phone_inbox_items WHERE expires_at <= ? OR state = 'expired'")
        .run(canonicalNow);
      return { purgedInboxCount: inboxDeleted.changes };
    });
  }

  /** Records whether the next dial for this errand was explicitly restricted to status-only by the owner. */
  setOwnerStatusOnly(
    errandId: string,
    statusOnly: boolean,
    nowIso = new Date().toISOString(),
  ): void {
    const canonicalNow = toCanonicalUtcIso(nowIso);
    this.#database
      .query(
        `
        INSERT INTO phone_errand_effects (
          effect_key, errand_id, effect_type, status, external_ref, payload_hash, created_at, completed_at
        ) VALUES (?, ?, 'inbox_upsert', 'completed', NULL, ?, ?, ?)
        ON CONFLICT(effect_key) DO UPDATE SET
          payload_hash = excluded.payload_hash,
          completed_at = excluded.completed_at
      `,
      )
      .run(
        `owner_status_only:${errandId}`,
        errandId,
        statusOnly ? "1" : "0",
        canonicalNow,
        canonicalNow,
      );
  }

  /** Whether the owner explicitly asked for the next call to check status only without booking elsewhere. */
  isOwnerStatusOnly(errandId: string): boolean {
    const row = this.#database
      .query<{ payload_hash: string }, [string]>(
        "SELECT payload_hash FROM phone_errand_effects WHERE effect_key = ?",
      )
      .get(`owner_status_only:${errandId}`);
    return row?.payload_hash === "1";
  }

  /** Records whether the owner asked to cancel an active or dialing call so wrap-up never auto-redials. */
  setOwnerCancelledLive(
    errandId: string,
    cancelled: boolean,
    nowIso = new Date().toISOString(),
  ): void {
    const canonicalNow = toCanonicalUtcIso(nowIso);
    this.#database
      .query(
        `
        INSERT INTO phone_errand_effects (
          effect_key, errand_id, effect_type, status, external_ref, payload_hash, created_at, completed_at
        ) VALUES (?, ?, 'inbox_upsert', 'completed', NULL, ?, ?, ?)
        ON CONFLICT(effect_key) DO UPDATE SET
          payload_hash = excluded.payload_hash,
          completed_at = excluded.completed_at
      `,
      )
      .run(
        `owner_cancelled_live:${errandId}`,
        errandId,
        cancelled ? "1" : "0",
        canonicalNow,
        canonicalNow,
      );
  }

  /** Whether the owner asked to cancel the active or dialing call for this errand. */
  isOwnerCancelledLive(errandId: string): boolean {
    const row = this.#database
      .query<{ payload_hash: string }, [string]>(
        "SELECT payload_hash FROM phone_errand_effects WHERE effect_key = ?",
      )
      .get(`owner_cancelled_live:${errandId}`);
    return row?.payload_hash === "1";
  }

  /**
   * Startup crash recovery:
   * - Stale `dialing` / `active` errands from a previous daemon crash transition safely to
   *   `uncertain` (with `commitment_locked = 1` for crashed `active` calls so follow-ups MUST
   *   check status first and NEVER place a duplicate order or switch venues blindly!).
   * - Stale `'claimed'` rows of idempotent/reconcilable side effects (`owner_chat_notify`,
   *   `now_followup_open`, `now_followup_close`, `calendar_upsert`, `hindsight_retain`,
   *   `inbox_upsert`) are marked reclaimable (`'failed'`) so post-crash replay safely reconciles
   *   via downstream idempotency (`turnId`, `trackingId`, `dedupeKey`, `requestKey`).
   * - Stale `'claimed'` rows of non-idempotent external commitments/dials (`retry_dial`,
   *   `alternate_venue_dial`, `commitment_commit`) are NEVER blindly retried; they stay
   *   quarantined and their errand transitions to `uncertain` with `commitment_locked = 1` and
   *   `checkStatusFirst = true`.
   * - `awaiting_venue_callback`, `awaiting_owner_input`, and `scheduled_retry` errands are
   *   preserved intact across restarts.
   * - Each interruption is reported in the inbox in the same transaction, so it is told exactly once.
   */
  recoverOnStartup(
    nowIso = new Date().toISOString(),
    ownerLocale?: (sessionId: string) => VoiceLocale | undefined,
  ): StartupRecoveryResult {
    const canonicalNow = toCanonicalUtcIso(nowIso);
    return this.#runTx(() => {
      const staleRows = this.#database
        .query<PhoneErrandRow, []>(
          "SELECT * FROM phone_errands WHERE state IN ('dialing', 'active') ORDER BY updated_at ASC",
        )
        .all();

      const recoveredById = new Map<string, PhoneErrandRecord>();
      for (const row of staleRows) {
        const existing = rowToErrand(row);
        const lockCommitment = existing.commitmentLocked || existing.state === "active";
        const pendingQuestion = existing.pendingQuestion ?? LEFT_OPEN.callCutOff;
        const hasPendingCard = Boolean(this.getPendingDecisionCardForErrand(existing.errandId));
        const updated = this.updateErrand(existing.errandId, {
          state: "uncertain",
          outcomeClassification: "uncertain",
          activePhoneSessionId: null,
          commitmentLocked: lockCommitment,
          brief: interruptedBrief(existing, {
            keepQuestionAuthority:
              hasPendingCard &&
              existing.state === "active" &&
              !this.isOwnerCancelledLive(existing.errandId) &&
              !this.isOwnerStatusOnly(existing.errandId),
          }),
          pendingQuestion,
          updatedAt: canonicalNow,
        });
        if (!updated) continue;
        recoveredById.set(updated.errandId, updated);
        this.#reportInterrupted(
          updated,
          `${existing.errandId}:${existing.updatedAt}`,
          "call",
          ownerLocale?.(updated.originatingSessionId),
        );
      }

      const staleEffects = this.#database
        .query<PhoneErrandEffectRow, []>(
          "SELECT * FROM phone_errand_effects WHERE status = 'claimed' ORDER BY created_at ASC",
        )
        .all();

      const recoveredReclaimableEffects: string[] = [];
      const quarantinedCommitmentEffects: string[] = [];

      for (const effect of staleEffects) {
        const effectType = effect.effect_type as PhoneErrandEffectType;
        if (IDEMPOTENT_RECONCILABLE_EFFECT_TYPES.has(effectType)) {
          this.#database
            .query(
              "UPDATE phone_errand_effects SET status = 'failed' WHERE effect_key = ? AND status = 'claimed'",
            )
            .run(effect.effect_key);
          recoveredReclaimableEffects.push(effect.effect_key);
        } else {
          // Non-idempotent dial/commitment effect: leave quarantined (`claimed`), NEVER blind-retry!
          quarantinedCommitmentEffects.push(effect.effect_key);
          // The effect stays claimed for good, so only its first restart is an interruption.
          const seen = `interruption_seen:${effect.effect_key}:${effect.created_at}`;
          const notCalled = this.getEffect(`inbox_upsert:not-called:${effect.effect_key}`);
          if (
            !this.claimEffect(seen, effect.errand_id, "inbox_upsert", "", canonicalNow).claimed ||
            (notCalled?.status === "completed" && notCalled.createdAt >= effect.created_at)
          )
            continue;
          this.completeEffect(seen, undefined, canonicalNow);
          const errand = this.getErrand(effect.errand_id);
          if (errand && errand.state !== "confirmed" && errand.state !== "cancelled") {
            const updated = this.updateErrand(errand.errandId, {
              state: "uncertain",
              outcomeClassification: "uncertain",
              activePhoneSessionId: null,
              commitmentLocked: true,
              brief: interruptedBrief(errand),
              pendingQuestion: LEFT_OPEN.dialCutOff,
              updatedAt: canonicalNow,
            });
            if (updated && !recoveredById.has(updated.errandId))
              this.#reportInterrupted(
                updated,
                `${errand.errandId}:${effect.created_at}`,
                "dial",
                ownerLocale?.(updated.originatingSessionId),
              );
            if (updated) recoveredById.set(updated.errandId, updated);
          }
        }
      }

      const preservedWaitingErrands = this.listErrands({ states: ["awaiting_venue_callback"] });
      const preservedAwaitingOwnerInput = this.listErrands({ states: ["awaiting_owner_input"] });
      const preservedScheduledRetries = this.listErrands({ states: ["scheduled_retry"] });

      return {
        recoveredUncertainErrands: [...recoveredById.values()],
        preservedWaitingErrands,
        preservedAwaitingOwnerInput,
        preservedScheduledRetries,
        recoveredReclaimableEffects,
        quarantinedCommitmentEffects,
      };
    });
  }
}
