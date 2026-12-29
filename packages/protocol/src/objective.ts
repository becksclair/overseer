import { z } from "zod";
import { SESSION_PLAN_MAX_ITEMS, sessionPlanItemSchema } from "./session-plan.ts";
import { e164PhoneNumberSchema } from "./phone-line.ts";
import { sourcesSchema } from "./source-labels.ts";

/**
 * Lasting work with a goal, such as following a return until the refund arrives (ADR 0006). An
 * objective is a leg of the main conversation, and its ID is that of its own session.
 */

const id = z.string().min(1).max(128);
const text = z.string().trim().min(1);
const instant = z.iso.datetime({ offset: true }).transform((at) => new Date(at).toISOString());

/** A request or spoken turn, by its task or event ID, in the session where it was said. */
export const turnRefSchema = z.strictObject({ sessionId: id, id: z.string().min(1).max(256) });
export type TurnRef = z.infer<typeof turnRefSchema>;

/** The evidence that a text rests on. A correction or a deletion follows these. */
const evidenceIds = z.array(id);

const writerSchema = z.enum(["user", "kate", "overseer"]);

/**
 * Who wrote a text and what is behind it. Every text of an objective has one. The host makes it, so
 * that whoever writes can neither leave out a turn nor a source.
 */
export const objectiveStampSchema = z.strictObject({
  by: writerSchema,
  /** The turns it was written in, and those behind the evidence it rests on. */
  from: z.array(turnRefSchema),
  /** The outside sources behind those turns. */
  sources: sourcesSchema,
  /** When it was written. For evidence, when it was read or checked. */
  at: z.string(),
});
export type ObjectiveStamp = z.infer<typeof objectiveStampSchema>;

/** What was written from what had been learned by then. */
const learnedSchema = objectiveStampSchema.extend({
  /** Empty once something it rested on was removed. */
  text: z.string(),
  evidence: evidenceIds,
  isRemoved: z.literal(true).optional(),
});
export type ObjectiveLearned = z.infer<typeof learnedSchema>;

export const objectiveEvidenceSchema = objectiveStampSchema.extend({
  id,
  text,
  /** The evidence that replaced it. It stays, to show what was believed. */
  correctedBy: id.optional(),
});
export type ObjectiveEvidence = z.infer<typeof objectiveEvidenceSchema>;

export const objectiveOutputKindSchema = z.enum(["message", "route", "note", "calendar", "other"]);

/** Something a step gave to the owner or left elsewhere. A corrected fact has to reach it. */
export const objectiveOutputSchema = learnedSchema.extend({
  id,
  kind: objectiveOutputKindSchema,
  /** Finds it again, such as the ID of a message or the path of a note. */
  ref: z.string().min(1).optional(),
});
export type ObjectiveOutput = z.infer<typeof objectiveOutputSchema>;

/** An item of a shared checklist that also says what it needs, what it rests on and what it led to. */
export const objectiveStepSchema = z.strictObject({
  ...sessionPlanItemSchema.shape,
  /** Of its text alone. What was done and noted since has its own. */
  ...objectiveStampSchema.shape,
  notes: objectiveStampSchema.extend({ text }).optional(),
  dependsOn: z.array(id),
  evidence: evidenceIds,
  outputs: z.array(objectiveOutputSchema),
  updatedAt: z.string(),
  /** Its notes or some of its evidence were removed with their source. What was done stays done. */
  isRemoved: z.literal(true).optional(),
});
export type ObjectiveStep = z.infer<typeof objectiveStepSchema>;

const limitFields = {
  text,
  spend: z
    .strictObject({ max: z.number().nonnegative(), currency: z.string().regex(/^[A-Z]{3}$/) })
    .optional(),
};
const condition = text
  .optional()
  .describe(
    "What must be true before acting, in the owner's words. Include what has to change, if anything. Lo que tiene que cumplirse para actuar, en palabras de quien te lo pidió. Incluye qué debe cambiar, si procede.",
  );

/** Terms the owner confirmed for a single order. A plain spending limit never grants this. */
export const purchaseTermsSchema = z.strictObject({
  what: text,
  condition,
  quantity: z.int().positive().describe("Exact quantity, or maximum if a minimum was agreed."),
  minimum: z
    .int()
    .positive()
    .optional()
    .describe("Only if the owner accepts fewer. Use 1 for any positive quantity."),
  maxTotal: z.number().nonnegative().describe("Highest total including fees, delivery and tax."),
  currency: z.string().regex(/^[A-Z]{3}$/),
  sellers: z.array(text).min(1).describe("Sellers or kinds of seller the owner accepts."),
  expires: instant.describe(
    "Deadline to place the order. A delivery deadline belongs in condition. Plazo para hacer el pedido. Si hay una fecha de entrega obligatoria, guárdala en condition.",
  ),
});
export type PurchaseTerms = z.infer<typeof purchaseTermsSchema>;

export const objectiveDestinationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("whatsapp"), chatId: text }),
  z.strictObject({ kind: z.literal("phone"), number: e164PhoneNumberSchema }),
  z.strictObject({
    kind: z.literal("site"),
    origin: z.httpUrl().transform((url) => new URL(url).origin),
  }),
]);
export type ObjectiveDestination = z.output<typeof objectiveDestinationSchema>;

/** A role names whom the owner leaves to Kate to choose, such as the restaurant for dinner. */
export const objectiveGrantSchema = z.strictObject({
  what: text,
  condition,
  actions: z.array(z.enum(["message", "call", "book", "calendar"])).min(1),
  contacts: z.array(
    z.union([
      z.strictObject({ name: text, destination: objectiveDestinationSchema }),
      z.strictObject({ role: text }),
    ]),
  ),
  sharing: text.optional().describe("Only a restriction the owner put on what may be shared."),
  spend: limitFields.spend,
  expires: instant.optional(),
});
export type ObjectiveGrant = z.output<typeof objectiveGrantSchema>;

/** What the owner allows or asks for, in one sentence, with the amount if there is one. */
export const objectiveLimitSchema = objectiveStampSchema.extend({
  id,
  ...limitFields,
  purchase: purchaseTermsSchema.optional(),
  /** If this order was confirmed as part of arranging the goal. */
  purchaseGrantId: id.optional(),
  grant: objectiveGrantSchema.optional(),
  previousGrant: objectiveGrantSchema.optional(),
});
export type ObjectiveLimit = z.infer<typeof objectiveLimitSchema>;

export const objectiveWaitKindSchema = z.enum(["event", "person", "owner"]);
const waitingForSchema = learnedSchema.extend({
  kind: objectiveWaitKindSchema,
  /** The conversation event that asked the owner. Later updates can mention the same objective. */
  eventId: z.string().min(1).optional(),
  /** Only a receipt for this payment can answer this question on its own. */
  paymentAttempt: id.optional(),
});

const cronSchema = z.strictObject({ cron: text, timezone: text });
/** How often the owner asked for a look: every so many minutes from an instant, or by the calendar. */
export const objectiveIntervalSchema = z.union([
  z.strictObject({ minutes: z.number().int().positive(), from: z.string() }),
  cronSchema,
]);
export type ObjectiveInterval = z.infer<typeof objectiveIntervalSchema>;

/** The last look: what it saw, or why it failed. A failed one says nothing about what it looked for. */
export const objectiveCheckSchema = learnedSchema.extend({
  runId: id,
  outcome: z.enum(["completed", "failed"]),
});
export type ObjectiveCheck = z.infer<typeof objectiveCheckSchema>;

export const objectiveStateSchema = z.enum(["active", "waiting", "done", "stopped"]);
export type ObjectiveState = z.infer<typeof objectiveStateSchema>;
export const isObjectiveOpen = ({ state }: { state: ObjectiveState }) =>
  state === "active" || state === "waiting";

function checkSteps(
  { steps, evidence }: { steps: ObjectiveStep[]; evidence: ObjectiveEvidence[] },
  fail: (message: string) => void,
) {
  const known = new Set(evidence.map((fact) => fact.id));
  const byId = new Map(steps.map((step) => [step.id, step]));
  if (known.size < evidence.length) fail("Two pieces of evidence have the same ID");
  if (byId.size < steps.length) fail("Two steps have the same ID");

  const cites = (what: string, ids: readonly string[]) => {
    for (const cited of ids) if (!known.has(cited)) fail(`${what} cites unknown evidence ${cited}`);
  };
  for (const step of steps) {
    cites(`Step ${step.id}`, step.evidence);
    for (const output of step.outputs) cites(`An output of step ${step.id}`, output.evidence);
    for (const needed of step.dependsOn)
      if (!byId.has(needed)) fail(`Step ${step.id} depends on unknown step ${needed}`);
  }

  // A step is settled once everything it needs is. What is left over waits for itself.
  const settled = new Set<string>();
  for (let before = -1; before < settled.size;) {
    before = settled.size;
    for (const step of steps)
      if (step.dependsOn.every((needed) => settled.has(needed) || !byId.has(needed)))
        settled.add(step.id);
  }
  if (settled.size < byId.size) fail("Steps depend on each other in a circle");
}

export const objectiveSchema = z
  .strictObject({
    id,
    revision: z.number().int().positive(),
    state: objectiveStateSchema,
    title: text.max(200),
    goal: text,
    /** Behind the title, the goal and the end date. */
    plan: objectiveStampSchema,
    limits: z.array(objectiveLimitSchema),
    /** After this the work has no point. It is looked at once more then. */
    until: z.string().optional(),
    /** The turn that started it. Null once that is gone. */
    origin: turnRefSchema.nullable(),
    /**
     * A turn behind its plan or its start is gone. Until the owner says that it goes on, nothing
     * wakes it and only they see what it says.
     */
    isUnconfirmed: z.literal(true).optional(),
    steps: z.array(objectiveStepSchema).max(SESSION_PLAN_MAX_ITEMS),
    evidence: z.array(objectiveEvidenceSchema),
    latest: learnedSchema.optional(),
    waitingFor: waitingForSchema.optional(),
    isPaused: z.literal(true).optional(),
    pausedAt: z.string().optional(),
    nextWakeAt: z.string().optional(),
    /** One promised look after a decline, in addition to the owner's interval. */
    revisitAt: z.string().optional(),
    every: objectiveIntervalSchema.optional(),
    lastCheck: objectiveCheckSchema.optional(),
    /** How many looks failed since the last one that worked. */
    failedChecks: z.number().int().positive().optional(),
    /** The owner already heard about this outage, through chat or the service alert. */
    failureReported: z.literal(true).optional(),
    /** The last stretch saved lookups but did not settle the check. */
    unfinished: z
      .strictObject({
        stretches: z.number().int().positive(),
        bound: z.enum(["time", "tools"]),
      })
      .optional(),
    result: learnedSchema.optional(),
    /** The objective that has its work now. It stands for a result. */
    mergedInto: id.optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
    updatedBy: writerSchema,
    endedAt: z.string().optional(),
  })
  .superRefine((objective, context) => {
    const fail = (message: string) => context.addIssue({ code: "custom", message });
    checkSteps(objective, fail);
    const { state, waitingFor, nextWakeAt, result, mergedInto } = objective;
    // Otherwise it would silently never continue.
    if (state === "active" && !nextWakeAt)
      fail("An open objective needs a next wake or a reason for waiting");
    if ((state === "waiting") !== (waitingFor !== undefined))
      fail("An objective is waiting exactly when it says what for");
    if (!isObjectiveOpen(objective) && (!(result || mergedInto) || nextWakeAt))
      fail("A finished objective has a result and no next wake");
  });
export type Objective = z.infer<typeof objectiveSchema>;

/**
 * Whether it waits for an answer that only the owner's words can give. The daemon itself only asks
 * whether it should go on.
 */
export const needsOwnerWords = ({ waitingFor }: Pick<Objective, "waitingFor">) =>
  waitingFor?.kind === "owner" && waitingFor.by !== "overseer";

/** What came of it was believed then. Nobody changes a result, so readers have to be told. */
export const isObjectiveResultCorrected = ({ result, evidence }: Objective) =>
  evidence.some((fact) => fact.correctedBy && result?.evidence.includes(fact.id));

/** Older apps read summaries from newer daemons. Ignore fields they do not know. */
export const objectiveSummarySchema = z.object({
  id,
  state: objectiveStateSchema,
  title: z.string(),
  /** The newest thing to say about it: its result once it has one. */
  latest: z.string().optional(),
  waitingFor: waitingForSchema.pick({ kind: true, text: true, eventId: true }).strip().optional(),
  isPaused: z.literal(true).optional(),
  mergedInto: id.optional(),
  /** Its result rests on a fact that was corrected later. */
  isResultCorrected: z.literal(true).optional(),
  nextWakeAt: z.string().optional(),
  lastCheck: objectiveCheckSchema.pick({ at: true, outcome: true }).strip().optional(),
  progress: z.object({ done: z.number().int(), total: z.number().int() }),
  updatedAt: z.string(),
  endedAt: z.string().optional(),
});
export type ObjectiveSummary = z.infer<typeof objectiveSummarySchema>;

/** The words that started it, read from the conversation. Null once they are gone. */
export const objectiveOriginSchema = z.strictObject({
  text: z.string(),
  at: z.string(),
  isSpoken: z.boolean(),
});
export type ObjectiveOrigin = z.infer<typeof objectiveOriginSchema>;

const writtenSchema = z.strictObject({ text, evidence: evidenceIds.optional() });

/** New evidence can name its ID, so that a step of the same change can cite it. */
const newEvidenceSchema = z.strictObject({
  id: id.optional(),
  text,
  /** The outside sources that say so. Whatever else the turn has read joins them. */
  sources: sourcesSchema,
  at: instant.optional(),
});
export type NewObjectiveEvidence = z.infer<typeof newEvidenceSchema>;

const stepFields = {
  status: sessionPlanItemSchema.shape.status.optional(),
  notes: sessionPlanItemSchema.shape.notes,
  dependsOn: z.array(id).optional(),
  evidence: evidenceIds.optional(),
};
export const objectiveStepOpSchema = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("add"),
    id: id.optional(),
    text: sessionPlanItemSchema.shape.text,
    ...stepFields,
  }),
  z.strictObject({
    op: z.literal("update"),
    id,
    text: sessionPlanItemSchema.shape.text.optional(),
    ...stepFields,
  }),
  z.strictObject({ op: z.literal("remove"), id }),
  /** Records what the step gave to the owner or left elsewhere. */
  writtenSchema.extend({
    op: z.literal("output"),
    id,
    kind: objectiveOutputKindSchema,
    ref: z.string().min(1).optional(),
  }),
]);
export type ObjectiveStepOp = z.infer<typeof objectiveStepOpSchema>;

/** How it goes on: at a time, right away without one, or once something happens. */
const nextSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("wake"), at: instant.optional() }),
  writtenSchema.extend({
    kind: z.literal("waiting"),
    for: objectiveWaitKindSchema,
    /** Looks again then, even if nothing has happened. */
    at: instant.optional(),
  }),
]);

const limitOpSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("add"), id: id.optional(), ...limitFields }),
  z.strictObject({ op: z.literal("remove"), id }),
]);
export type ObjectiveLimitOp = z.infer<typeof limitOpSchema>;

/** The first look is the next wake. The others follow from there. */
const everySchema = z.union([
  z.strictObject({ minutes: z.number().int().positive().max(525_600) }),
  cronSchema,
]);
export type ObjectiveEvery = z.infer<typeof everySchema>;

const expectedRevision = z.number().int().positive();
const changes = {
  limits: z.array(limitOpSchema).optional(),
  steps: z.array(objectiveStepOpSchema).optional(),
  evidence: z.array(newEvidenceSchema).optional(),
  latest: writtenSchema.optional(),
};
export const objectiveCreateSchema = z.strictObject({
  title: text.max(200),
  goal: text,
  until: instant.optional(),
  every: everySchema.optional(),
  next: nextSchema,
  /** The open objectives that were looked at first. Another one may already cover this. */
  seenOpen: z.array(id),
  ...changes,
});
export type ObjectiveCreate = z.input<typeof objectiveCreateSchema>;

export const objectiveUpdateSchema = z.strictObject({
  expectedRevision,
  title: text.max(200).optional(),
  goal: text.optional(),
  until: instant.nullable().optional(),
  every: everySchema.nullable().optional(),
  next: nextSchema.optional(),
  ...changes,
});
export type ObjectiveUpdate = z.input<typeof objectiveUpdateSchema>;

export const objectiveCorrectSchema = z.strictObject({
  expectedRevision,
  evidenceId: id,
  evidence: newEvidenceSchema,
});
export type ObjectiveCorrect = z.input<typeof objectiveCorrectSchema>;

export const objectivePauseSchema = z.strictObject({ expectedRevision });
export const objectiveEndSchema = z.strictObject({
  expectedRevision,
  state: z.enum(["done", "stopped"]),
  result: writtenSchema,
});
export type ObjectiveEnd = z.input<typeof objectiveEndSchema>;

export const objectiveMergeSchema = z.strictObject({
  differentPurchases: z
    .boolean()
    .optional()
    .describe(
      "True when an order on one objective is separate from the purchase on the other. Merge into the objective whose permission should remain active.",
    ),
  from: z.strictObject({ id, expectedRevision }),
  into: z.strictObject({ id, expectedRevision }),
});
export type ObjectiveMerge = z.input<typeof objectiveMergeSchema>;

/** Everything that was built on a fact that turned out wrong. */
export type ObjectiveAffected = {
  /** `dependency` for a step that only needs one of the others. */
  steps: { id: string; text: string; through: "evidence" | "dependency" }[];
  outputs: (Pick<ObjectiveOutput, "id" | "kind" | "text" | "ref"> & { stepId: string })[];
  latest: boolean;
  lastCheck: boolean;
  waitingFor: boolean;
  result: boolean;
};

export type ObjectiveRefusal =
  /** Someone else changed it. Nothing was written. */
  | { ok: false; reason: "conflict"; current: Objective }
  | { ok: false; reason: "ended"; current: Objective }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "invalid"; message: string }
  /** What it draws on was removed or is kept out of memory. */
  | { ok: false; reason: "source_unavailable" }
  /** Only the owner sets this, so it needs their own turn. */
  | { ok: false; reason: "needs_owner"; message: string }
  /** There are open objectives that were not looked at. */
  | { ok: false; reason: "unseen"; open: ObjectiveSummary[] };
export type ObjectiveResult<T = object> =
  | ({ ok: true; objective: Objective } & T)
  | ObjectiveRefusal;

export type ObjectiveListResponse = { objectives: ObjectiveSummary[] };
export type ObjectiveDetail = { objective: Objective; origin: ObjectiveOrigin | null };
