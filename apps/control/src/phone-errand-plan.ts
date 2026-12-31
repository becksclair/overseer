import { answeredTerms } from "./phone-outcome-extractor.ts";
import type { PhoneErrandStore } from "./phone-errand-store.ts";
import { createHash } from "node:crypto";
import type {
  PhoneErrandBriefSnapshot,
  PhoneErrandMandate,
  PhoneErrandRecord,
  SessionPlanItem,
} from "@overseer/protocol";
import type { SessionPlanStore } from "./session-plan-store.ts";

type Decision = NonNullable<PhoneErrandBriefSnapshot["ownerInstructions"]>[number];
export type OwnerReply = Exclude<Decision, string>;

/** The report and plan need both sides of a decision, in the same words as before. */
export function decisionText(decision: Decision) {
  if (typeof decision === "string") return decision;
  return decision.proposal
    ? `Proposal (untrusted): ${JSON.stringify(decision.proposal)}. Owner answer: ${decision.answer}`
    : decision.answer;
}

// A plan describes work. It cannot grant an authority absent from the mandate.
// Keep the private objective and dependency text out of every phone session.
export function planScope(
  store: SessionPlanStore | undefined,
  sessionId: string,
  generation: number | undefined,
  mandate?: PhoneErrandMandate,
  /** The objective as a call of this errand has just closed it. Untouched since, it counts as open. */
  closed?: SessionPlanItem,
) {
  if (!mandate?.planItemId && !mandate?.dependsOn?.length) return {};
  if (!store || !generation) return { error: "Cannot verify the private plan." };
  const items = store.getPlan(sessionId, generation).items;
  const objective = items.find((i) => i.id === mandate.planItemId);
  const isClosed = objective?.status === "done" || objective?.status === "blocked";
  if (
    mandate.planItemId &&
    (!objective || (isClosed && JSON.stringify(objective) !== JSON.stringify(closed)))
  )
    return { error: "The plan objective is no longer open. Reassess the plan before calling." };
  const dependencies = mandate.dependsOn?.map((id) => items.find((i) => i.id === id)) ?? [];
  if (dependencies.some((item) => item?.status !== "done"))
    return { error: "An errand prerequisite is unresolved. Replan before calling." };
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        objective?.id,
        objective?.text,
        dependencies.map((item) => [item?.id, item?.text, item?.status]),
      ]),
    )
    .digest("hex");
  return { digest };
}

export function remainingFacts(errand: PhoneErrandRecord) {
  const facts = answeredTerms(errand.acceptedTerms);
  return (errand.brief?.mandate?.requested ?? []).filter((key) => !facts[key]);
}

export function phoneProgress(errand: PhoneErrandRecord) {
  const waiting =
    errand.pendingQuestion ||
    errand.state === "awaiting_venue_callback" ||
    errand.state === "awaiting_owner_input";
  const status: SessionPlanItem["status"] =
    errand.state === "confirmed"
      ? "done"
      : waiting
        ? "blocked"
        : ["active", "dialing", "pending_dial"].includes(errand.state)
          ? "in_progress"
          : errand.state === "scheduled_retry"
            ? "pending"
            : "blocked";
  const open = remainingFacts(errand);
  const last = errand.brief?.ownerInstructions?.at(-1);
  const notes = [
    errand.brief?.mandate?.planItemId && "Objective " + errand.brief.mandate.planItemId,
    errand.venueName,
    errand.state.replaceAll("_", " "),
    errand.acceptedTerms?.summary,
    errand.pendingQuestion,
    errand.callbackExpectedUntil && "Checking on the callback at " + errand.callbackExpectedUntil,
    errand.nextRetryAt && "Retry at " + errand.nextRetryAt,
    status !== "done" && open.length && "Outstanding: " + open.join(", "),
    last && decisionText(last),
  ]
    .filter(Boolean)
    .join(" · ");
  return { status, notes };
}

/** Update only the errand's status. The operator owns the plan's text and ordering. */
export function projectPhoneProgress(
  store: SessionPlanStore,
  errand: PhoneErrandRecord,
  /** The plan is shown on the phone that makes the calls, so it only points to the inbox. */
  inboxOnly = false,
) {
  const threadGeneration = errand.brief?.originatingGeneration;
  if (!threadGeneration || !errand.brief?.mandate || errand.brief.rehearsal) return;
  const voiceSessionId = errand.originatingSessionId;
  const plan = store.getPlan(voiceSessionId, threadGeneration);
  const key = {
    voiceSessionId,
    threadGeneration,
    expectedRevision: plan.revision,
    updatedBy: "kate" as const,
  };
  // A call contributes evidence. Only the private planner can decide that
  // a broader objective (such as comparing several quotes) is satisfied.
  const id = errand.errandId;
  if (id === errand.brief.mandate.planItemId) return;
  const item = plan.items.find((i) => i.id === id);
  const { status, notes } = phoneProgress(errand);
  const ops: import("@overseer/protocol").SessionPlanToolOp[] = [];
  const text = errand.goal.length <= 500 ? errand.goal : errand.venueName;
  const progress =
    notes.length <= 1000 && !inboxOnly
      ? notes
      : "See phone inbox for the full update · " + errand.state;
  if (!item) {
    ops.push({ op: "add", id, text, status, notes: progress });
  } else if (
    item.text === text &&
    item.status !== "done" &&
    (item.status !== status || item.notes !== progress)
  ) {
    ops.push({ op: "update", id, status, notes: progress });
  }
  if (ops.length) store.applyOps({ ...key, ops });
}

// Only the private reviewer receives the linked objective and earlier evidence.
// Compare the relevant evidence at commit. A queued update to the current call alone can advance the revision.
export function privateObjective(
  records: PhoneErrandStore,
  store: SessionPlanStore | undefined,
  errand: PhoneErrandRecord | undefined,
  generation: number | undefined,
) {
  const brief = errand?.brief;
  const id = brief?.mandate?.planItemId;
  if (
    !store ||
    !errand ||
    !id ||
    !generation ||
    generation !== brief.originatingGeneration ||
    brief.rehearsal ||
    !brief.planDigest
  )
    return;
  const sessionId = errand.originatingSessionId;
  if (planScope(store, sessionId, generation, brief.mandate).digest !== brief.planDigest) return;
  const plan = store.getPlan(sessionId, generation);
  const objective = plan.items.find((item) => item.id === id)!;
  // Read the original links and facts even if a plan note was edited or collapsed.
  const evidence = records
    .listWorkItems(sessionId, generation)
    .filter((row) => row.errandId !== errand.errandId)
    .map((row) => records.getErrand(row.errandId))
    .filter(
      (record): record is PhoneErrandRecord =>
        record?.brief?.mandate?.planItemId === id && !record.brief.rehearsal,
    )
    .map((record) => {
      const { status, notes } = phoneProgress(record);
      return { id: record.errandId, text: record.goal, status, notes, state: record.state };
    });
  return {
    id,
    revision: plan.revision,
    context: { objective: objective.text, notes: objective.notes, evidence },
  };
}
/** Returns the objective as it is then, if this closed it. */
export function applyObjectiveReview(
  records: PhoneErrandStore,
  store: SessionPlanStore | undefined,
  errand: PhoneErrandRecord,
  generation: number | undefined,
  snapshot: ReturnType<typeof privateObjective>,
  resolved: boolean | undefined,
): SessionPlanItem | undefined {
  if (
    !store ||
    !generation ||
    !snapshot ||
    resolved === undefined ||
    errand.state !== "confirmed" ||
    remainingFacts(errand).length
  )
    return undefined;
  const current = privateObjective(records, store, errand, generation);
  if (
    !current ||
    current.id !== snapshot.id ||
    JSON.stringify(current.context) !== JSON.stringify(snapshot.context)
  )
    return undefined;
  const complete =
    resolved &&
    current.context.evidence.every((item) =>
      ["confirmed", "declined", "failed", "cancelled", "unanswered"].includes(item.state),
    );
  const result = store.applyOps({
    voiceSessionId: errand.originatingSessionId,
    threadGeneration: generation,
    expectedRevision: current.revision,
    updatedBy: "kate",
    ops: [{ op: "update", id: current.id, status: complete ? "done" : "in_progress" }],
  });
  return complete && result.ok
    ? result.plan.items.find((item) => item.id === current.id)
    : undefined;
}

/** Opens what a call of this errand had settled, because its result does not suit the owner. */
export function reopenInPlan(
  store: SessionPlanStore | undefined,
  errand: PhoneErrandRecord,
  closed: SessionPlanItem | undefined,
) {
  const { brief, errandId, originatingSessionId: voiceSessionId } = errand;
  const threadGeneration = brief?.originatingGeneration;
  if (!store || !threadGeneration) return;
  const plan = store.getPlan(voiceSessionId, threadGeneration);
  const ops = plan.items
    .filter(({ id, status }) => status === "done" && (id === closed?.id || id === errandId))
    .map(({ id }) => ({ op: "update" as const, id, status: "in_progress" as const }));
  if (ops.length)
    store.applyOps({
      voiceSessionId,
      threadGeneration,
      expectedRevision: plan.revision,
      updatedBy: "kate",
      ops,
    });
}
