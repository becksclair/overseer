import {
  areNamed,
  fromStored,
  isObjectiveOpen,
  isObjectiveResultCorrected,
  joinSources,
  needsOwnerWords,
  type NewObjectiveEvidence,
  type Objective,
  type ObjectiveAffected,
  type ObjectiveEvidence,
  type ObjectiveLearned,
  type ObjectiveLimit,
  type ObjectiveLimitOp,
  type ObjectiveStamp,
  type ObjectiveStep,
  type ObjectiveStepOp,
  type ObjectiveSummary,
  type Sources,
  type TurnRef,
} from "@overseer/protocol";
import { lentSources } from "./source-labels.ts";

/** Who writes, in which turn, and what they had read by then. The host says so, never the model. */
export type ObjectiveAuthor = {
  /** The owner's turn that this answers. */
  turn?: TurnRef;
  /** Turns of other sessions that it read. What it writes goes with them. */
  read?: readonly TurnRef[];
} & ({ by: "user" | "overseer"; sources?: Sources } | { by: "kate"; sources: Sources });

/** A change that cannot be made, in words for whoever asked for it. */
export class InvalidObjectiveChange extends Error {}

const newId = (kind: string) => `${kind}_${crypto.randomUUID().slice(0, 8)}`;

/** A long objective has thousands of turns, so each one is looked at once. */
function unique(turns: readonly TurnRef[]): TurnRef[] {
  const known = new Set<string>();
  return turns.filter(({ sessionId, id }) => {
    const before = known.size;
    return known.add(JSON.stringify([sessionId, id])).size > before;
  });
}

/**
 * An older version stops at a kind that it does not know, and would not start with such an objective.
 * So a memory with a name stands for `outside` in a stamp, and a reserved connector for `shown`.
 * Both are outside text even for that reader. Pointers use the actual labels.
 */
const SHOWN_CONNECTOR = "overseer:shown:";
const asStored = (sources: Sources): Sources =>
  areNamed(sources)
    ? sources.map((label) =>
        label.kind === "outside"
          ? { name: "someone else", ...label, kind: "memory" }
          : label.kind === "shown"
            ? { ...label, kind: "connector", ref: SHOWN_CONNECTOR + (label.ref ?? "") }
            : label,
      )
    : sources;
const sourcesOf = ({ sources }: ObjectiveStamp): Sources => {
  const known = fromStored(sources);
  if (!areNamed(known)) return known;
  return known.map((label) => {
    if (label.kind !== "connector" || !label.ref?.startsWith(SHOWN_CONNECTOR)) return label;
    const { ref, ...rest } = label;
    const id = ref.slice(SHOWN_CONNECTOR.length);
    return Object.assign(rest, { kind: "shown" as const }, id ? { ref: id } : {});
  });
};

/** What nobody can tell now stays out of memory for good, as in `recordSources`. */
const told = (sources: Sources): ObjectiveStamp["sources"] => {
  const known = asStored(joinSources([sources]));
  return known === "unknown" ? "kept-out" : typeof known === "string" ? known : [...known];
};

export const authorTurns = ({ turn, read = [] }: ObjectiveAuthor): TurnRef[] => [
  ...(turn ? [turn] : []),
  ...read,
];

type Behind = { from: readonly TurnRef[]; sources: Sources };
const joined = (all: readonly Behind[]) => ({
  from: unique(all.flatMap(({ from }) => from)),
  sources: told(joinSources(all.map(({ sources }) => sources))),
});

/** Makes the stamp for what an author writes now, resting on this evidence. */
export type Stamper = (cited?: readonly string[]) => ObjectiveStamp;
export function stamper(
  author: ObjectiveAuthor,
  now: string,
  evidence: readonly ObjectiveEvidence[] = [],
): Stamper {
  const { by, sources = [] } = author;
  const own = { from: authorTurns(author), sources };
  return (cited = []) => {
    const facts = cited.map((id) => {
      const fact = evidence.find((known) => known.id === id);
      if (!fact) throw new InvalidObjectiveChange(`There is no evidence ${id}`);
      return fact;
    });
    return { by, at: now, ...joined([own, ...facts]) };
  };
}

/** Whoever writes a text again has the old one before them, so what was behind that stays. */
export const addedTo = <T extends ObjectiveStamp>(before: ObjectiveStamp | undefined, now: T): T =>
  before ? { ...now, ...joined([before, now]) } : now;

export const learned = (
  { text, evidence = [] }: { text: string; evidence?: string[] },
  stamp: Stamper,
): ObjectiveLearned => ({ text, evidence, ...stamp(evidence) });

/** The daemon's own question. Only the owner can say so, and to go on is the whole answer. */
export const askToGoOn = (text: string, at: string): NonNullable<Objective["waitingFor"]> => ({
  kind: "owner",
  text,
  evidence: [],
  by: "overseer",
  from: [],
  sources: [],
  at,
});

export function newEvidence(
  { id = newId("fact"), text, sources, at }: NewObjectiveEvidence,
  stamp: Stamper,
): ObjectiveEvidence {
  const read = stamp();
  return {
    id,
    text,
    ...read,
    // The name that goes with a source is the one given here.
    ...joined([{ from: [], sources }, read]),
    ...(at && { at }),
  };
}

export function applyStepOps(
  steps: readonly ObjectiveStep[],
  ops: readonly ObjectiveStepOp[],
  stamp: Stamper,
): ObjectiveStep[] {
  const result = [...steps];
  const find = (id: string) => {
    const index = result.findIndex((step) => step.id === id);
    if (index < 0) throw new InvalidObjectiveChange(`There is no step ${id}`);
    return index;
  };
  for (const op of ops) {
    if (op.op === "add") {
      const { id = newId("step"), text, status = "pending", notes, dependsOn = [] } = op;
      const { evidence = [] } = op;
      // Under the ID of one that goes in the same change, it is that one with other words.
      const before = steps.find((known) => known.id === id);
      const written = addedTo(before?.notes, addedTo(before, stamp(evidence)));
      result.push({
        id,
        text,
        ...written,
        status,
        ...(notes && { notes: { text: notes, ...written } }),
        dependsOn,
        evidence,
        outputs: [],
        updatedAt: written.at,
      });
      continue;
    }
    const index = find(op.id);
    const step = result[index]!;
    if (op.op === "remove") {
      // A correction could no longer find what went out.
      if (step.outputs.length > 0)
        throw new InvalidObjectiveChange(`Step ${step.id} has results that went out, so it stays`);
      const needing = result.find((other) => other.dependsOn.includes(step.id));
      if (needing)
        throw new InvalidObjectiveChange(`Step ${needing.id} depends on step ${step.id}`);
      result.splice(index, 1);
      continue;
    }
    if (op.op === "output") {
      const { kind, ref } = op;
      const output = { ...learned(op, stamp), id: newId("output"), kind };
      result[index] = {
        ...step,
        outputs: [...step.outputs, { ...output, ...(ref !== undefined && { ref }) }],
        updatedAt: output.at,
      };
      continue;
    }
    const { op: _, id: __, text, notes, ...fields } = op;
    const { notes: noted, ...kept } = { ...step, ...fields };
    const written = stamp(kept.evidence);
    const note = notes === undefined ? noted : notes && { text: notes, ...addedTo(noted, written) };
    result[index] = {
      ...kept,
      ...(text !== undefined && { text, ...addedTo(step, written) }),
      ...(note && { notes: note }),
      updatedAt: written.at,
    };
  }
  return result;
}

export function applyLimitOps(
  limits: readonly ObjectiveLimit[],
  ops: readonly ObjectiveLimitOp[],
  stamp: Stamper,
): ObjectiveLimit[] {
  const result = new Map(limits.map((limit) => [limit.id, limit]));
  for (const { op, id = newId("limit"), ...limit } of ops) {
    if (result.has(id) === (op === "add"))
      throw new InvalidObjectiveChange(`There is ${op === "add" ? "already a" : "no"} limit ${id}`);
    // Under the ID of one that goes in the same change, it is that one with other words.
    const before = limits.find((known) => known.id === id);
    if ("text" in limit) result.set(id, { id, ...limit, ...addedTo(before, stamp()) });
    else result.delete(id);
  }
  return [...result.values()];
}

/**
 * Everything that rests on this evidence or on what it corrected before, also through a step that
 * another one needs.
 */
export function affectedBy(objective: Objective, evidenceId: string): ObjectiveAffected {
  const wrong = new Set([evidenceId]);
  for (const id of wrong)
    for (const fact of objective.evidence) if (fact.correctedBy === id) wrong.add(fact.id);
  const rests = ({ evidence }: { evidence: readonly string[] }) =>
    evidence.some((id) => wrong.has(id));
  const through = new Map<string, "evidence" | "dependency">();
  for (const step of objective.steps)
    if (rests(step) || step.outputs.some(rests)) through.set(step.id, "evidence");
  for (let before = -1; before < through.size;) {
    before = through.size;
    for (const { id, dependsOn } of objective.steps)
      if (!through.has(id) && dependsOn.some((needed) => through.has(needed)))
        through.set(id, "dependency");
  }
  const steps = objective.steps.filter(({ id }) => through.has(id));
  return {
    steps: steps.map(({ id, text }) => ({ id, text, through: through.get(id)! })),
    outputs: steps.flatMap((step) =>
      step.outputs.map(({ id, kind, text, ref }) => ({
        stepId: step.id,
        id,
        kind,
        text,
        ...(ref !== undefined && { ref }),
      })),
    ),
    latest: !!objective.latest && rests(objective.latest),
    lastCheck: !!objective.lastCheck && rests(objective.lastCheck),
    waitingFor: !!objective.waitingFor && rests(objective.waitingFor),
    result: !!objective.result && rests(objective.result),
  };
}

/** Only the owner lets it go on: it was paused, or they took back something behind its plan. */
export const isHeld = ({ isPaused, isUnconfirmed }: Objective) => !!(isPaused || isUnconfirmed);

const renamed = (
  kind: string,
  own: readonly { id: string }[],
  other: readonly { id: string }[],
) => {
  const taken = new Set(own.map(({ id }) => id));
  return new Map(other.map(({ id }) => [id, taken.has(id) ? newId(kind) : id]));
};
const earliest = (a?: string, b?: string) => [a, b].filter((at) => !!at).toSorted()[0];

/** Adds the steps, evidence and limits of another objective, under new IDs where they collide. */
export function absorb(into: Objective, from: Objective): Objective {
  const facts = renamed("fact", into.evidence, from.evidence);
  const steps = renamed("step", into.steps, from.steps);
  const limits = renamed("limit", into.limits, from.limits);
  const cited = <T extends { evidence: string[] }>(text: T): T => ({
    ...text,
    evidence: text.evidence.map((id) => facts.get(id)!),
  });

  // How a paused one would have gone on no longer counts.
  const { waitingFor, nextWakeAt: otherWake } = isHeld(into) || isHeld(from) ? into : from;
  const waits = [
    into.waitingFor,
    waitingFor && waitingFor !== into.waitingFor ? cited(waitingFor) : undefined,
  ].filter((wait) => !!wait);
  // A question to the owner must not pass for something that happens by itself.
  const first =
    waits.find((wait) => needsOwnerWords({ waitingFor: wait })) ??
    waits.find(({ kind }) => kind === "owner") ??
    waits[0];
  const until = earliest(into.until, from.until);
  const nextWakeAt = earliest(into.nextWakeAt, otherWake);
  return {
    ...into,
    state: first ? "waiting" : "active",
    limits: [
      ...into.limits,
      ...from.limits.map((limit) => ({ ...limit, id: limits.get(limit.id)! })),
    ],
    ...(until !== into.until && { plan: addedTo(from.plan, into.plan) }),
    evidence: [
      ...into.evidence,
      ...from.evidence.map(({ correctedBy, ...fact }) => ({
        ...fact,
        id: facts.get(fact.id)!,
        ...(correctedBy && { correctedBy: facts.get(correctedBy) ?? correctedBy }),
      })),
    ],
    steps: [
      ...into.steps,
      ...from.steps.map((step) => ({
        ...cited(step),
        id: steps.get(step.id)!,
        dependsOn: step.dependsOn.map((id) => steps.get(id)!),
        outputs: step.outputs.map(cited),
      })),
    ],
    ...(until && { until }),
    ...(from.every && !into.every && { every: from.every }),
    ...(nextWakeAt && { nextWakeAt }),
    ...(first && {
      waitingFor: {
        ...first,
        text: waits.map(({ text }) => text).join("; "),
        evidence: waits.flatMap(({ evidence }) => evidence),
        ...joined(waits),
      },
    }),
  };
}

/** A label outlives what it stands for, and that source can take back whose chat it was. */
const nameless = (stamp: ObjectiveStamp) => told(lentSources(sourcesOf(stamp)));

const stampsOf = ({ plan, limits, evidence, steps, ...objective }: Objective): ObjectiveStamp[] =>
  [
    plan,
    ...limits,
    ...evidence,
    ...steps.flatMap((step) => [step, step.notes, ...step.outputs]),
    objective.latest,
    objective.lastCheck,
    objective.waitingFor,
    objective.result,
  ].filter((text) => !!text);

/** All that it says draws on. */
export const objectiveSources = (objective: Objective): Sources =>
  joinSources(stampsOf(objective).map(sourcesOf));

/** The turns that anything in it came from. */
export const objectiveTurns = (objective: Objective): TurnRef[] =>
  unique([
    ...(objective.origin ? [objective.origin] : []),
    ...stampsOf(objective).flatMap(({ from }) => from),
  ]);

/**
 * Takes out the evidence and every other text that has one of these turns behind it. The plan stays
 * for its owner, who has to say whether it goes on: title, goal, limits, and the steps with what was
 * done. Returns the same objective if it has nothing from them.
 */
export function withoutTurns(
  objective: Objective,
  isGone: (turn: TurnRef) => boolean,
  now: string,
): Objective {
  if (!objectiveTurns(objective).some(isGone)) return objective;
  const isLost = ({ from }: Pick<ObjectiveStamp, "from">) => from.some(isGone);
  const gone = new Set(objective.evidence.filter(isLost).map(({ id }) => id));
  const kept = <T extends ObjectiveStamp>(text: T): T =>
    isLost(text)
      ? {
          ...text,
          from: text.from.filter((turn) => !isGone(turn)),
          sources: nameless(text),
        }
      : text;
  const cleared = <T extends ObjectiveLearned>(text: T): T =>
    isLost(text)
      ? {
          ...kept(text),
          text: "",
          evidence: text.evidence.filter((id) => !gone.has(id)),
          isRemoved: true,
        }
      : text;

  const withoutLost = (step: ObjectiveStep): ObjectiveStep => {
    const { notes, ...rest } = kept(step);
    const note = notes && !isLost(notes) ? notes : undefined;
    const evidence = step.evidence.filter((id) => !gone.has(id));
    const hasLost = notes !== note || evidence.length < step.evidence.length;
    return {
      ...rest,
      ...(note && { notes: note }),
      evidence,
      outputs: step.outputs.map(cleared),
      ...(hasLost && { isRemoved: true }),
    };
  };

  const { origin, plan, limits, steps, latest, lastCheck, waitingFor, result } = objective;
  const isStartGone = !!origin && isGone(origin);
  const isPlanLost = isStartGone || [plan, ...limits, ...steps].some(isLost);
  const cleaned: Objective = {
    ...objective,
    plan: kept(plan),
    limits: limits.map(kept),
    ...(isStartGone && { origin: null }),
    ...(isPlanLost && { isUnconfirmed: true }),
    evidence: objective.evidence.filter(({ id }) => !gone.has(id)),
    steps: steps.map(withoutLost),
    ...(latest && { latest: cleared(latest) }),
    ...(lastCheck && { lastCheck: cleared(lastCheck) }),
    ...(result && { result: cleared(result) }),
  };

  const isReasonLost = !!waitingFor && isLost(waitingFor);
  if (!isObjectiveOpen(cleaned) || !(isPlanLost || isReasonLost)) return cleaned;
  // Only the owner can say whether it still matters.
  const { nextWakeAt: _, ...asking } = cleaned;
  // That is asked besides a question of its own, which going on does not answer.
  if (needsOwnerWords(cleaned) && !isReasonLost) return asking;
  const removed = isStartGone
    ? "What started this"
    : isPlanLost
      ? "Something behind this plan"
      : "What this was waiting for";
  return {
    ...asking,
    state: "waiting",
    waitingFor: askToGoOn(`${removed} was removed. Should it go on?`, now),
  };
}

const restsOn = ({ evidence }: { evidence: string[] }) =>
  evidence.length > 0 ? ` (rests on ${evidence.join(", ")})` : "";
const said = (text: ObjectiveLearned) => `${text.text || "(removed)"}${restsOn(text)}`;
const kindsOf = (fact: ObjectiveEvidence) => {
  const sources = sourcesOf(fact);
  if (!areNamed(sources)) return sources;
  return sources.map(({ kind }) => (kind === "outside" ? "someone else's words" : kind)).join(", ");
};
const listed = (heading: string, lines: string[]) =>
  lines.length > 0 ? [`${heading}:`, ...lines.map((line) => `- ${line}`)] : [];

/** Undefined while the last check worked. A failed one says nothing about what it looked for. */
export function failedText({ lastCheck, failedChecks = 1 }: Objective): string | undefined {
  if (lastCheck?.outcome !== "failed") return undefined;
  const times = failedChecks > 1 ? `, ${failedChecks} times in a row` : "";
  return `The last check, ${lastCheck.at}, failed${times}: ${said(lastCheck)}`;
}

/** Above a result that nobody changes any more. */
export const RESULT_CORRECTED = "The result rests on a fact that was corrected later.";

/**
 * What anyone but the owner reads of it. While they have to confirm it, its texts may repeat what was
 * taken back, so nothing but its state is left.
 */
export function seenByOthers(objective: Objective): Objective {
  if (!objective.isUnconfirmed) return objective;
  const { id, revision, state, isPaused, createdAt, updatedAt, updatedBy, endedAt } = objective;
  const waitingFor = askToGoOn("The owner has to say whether it goes on", updatedAt);
  const { by, from, sources, at } = waitingFor;
  return {
    id,
    revision,
    state,
    title: "Objective",
    goal: "Something behind it was removed",
    plan: { by, from, sources, at },
    limits: [],
    origin: null,
    isUnconfirmed: true,
    steps: [],
    evidence: [],
    ...(state === "waiting" && { waitingFor }),
    ...(isPaused && { isPaused }),
    createdAt,
    updatedAt,
    updatedBy,
    ...(endedAt && { endedAt }),
  };
}

/** All of it in words. */
export function objectiveText(objective: Objective): string {
  const { goal, state, until, nextWakeAt, every, waitingFor, latest, result, limits } = objective;
  const { mergedInto, lastCheck } = objective;
  const failed = failedText(objective);
  return [
    `Goal: ${goal}`,
    `State: ${state}${waitingFor ? `, for ${waitingFor.kind}: ${said(waitingFor)}` : ""}`,
    ...(nextWakeAt ? [`Goes on: ${nextWakeAt}`] : []),
    ...(every
      ? [
          `Every: ${"cron" in every ? `${every.cron} (${every.timezone})` : `${every.minutes} minutes`}`,
        ]
      : []),
    ...(lastCheck?.outcome === "completed"
      ? [`Last check, ${lastCheck.at}: ${said(lastCheck)}`]
      : []),
    ...(failed ? [failed] : []),
    ...(until ? [`Until: ${until}`] : []),
    ...(mergedInto ? [`Goes on in objective ${mergedInto}`] : []),
    ...(result ? [`Result: ${said(result)}`] : []),
    ...(isObjectiveResultCorrected(objective) ? [RESULT_CORRECTED] : []),
    ...(latest ? [`Latest, ${latest.at}: ${said(latest)}`] : []),
    ...listed(
      "Limits",
      limits.map(({ text, spend }) => `${text}${spend ? ` (${spend.max} ${spend.currency})` : ""}`),
    ),
    ...listed(
      "Steps",
      objective.steps.flatMap((step) => [
        [
          `${step.id} [${step.status}] ${step.text}${restsOn(step)}`,
          step.dependsOn.length > 0 && `needs ${step.dependsOn.join(", ")}`,
          step.notes?.text,
        ]
          .filter(Boolean)
          .join("; "),
        ...step.outputs.map(
          (output) =>
            `${step.id} led to ${output.kind} ${output.ref ?? output.id}, ${output.at}: ${said(output)}`,
        ),
      ]),
    ),
    ...listed(
      "Evidence",
      objective.evidence.map((fact) =>
        [
          `${fact.id}, ${[fact.at, kindsOf(fact)].filter(Boolean).join(", ")}: ${fact.text}`,
          fact.correctedBy && `(wrong, see ${fact.correctedBy})`,
        ]
          .filter(Boolean)
          .join(" "),
      ),
    ),
  ].join("\n");
}

export function summarize(objective: Objective): ObjectiveSummary {
  const { id, state, title, isPaused, nextWakeAt, updatedAt, endedAt, steps } = objective;
  const latest = objective.result?.text || objective.latest?.text;
  const { waitingFor, lastCheck, mergedInto } = objective;
  return {
    id,
    state,
    title,
    ...(latest && { latest }),
    ...(waitingFor && { waitingFor: { kind: waitingFor.kind, text: waitingFor.text } }),
    ...(isPaused && { isPaused }),
    ...(mergedInto && { mergedInto }),
    ...(isObjectiveResultCorrected(objective) && { isResultCorrected: true }),
    ...(nextWakeAt && { nextWakeAt }),
    ...(lastCheck && { lastCheck: { at: lastCheck.at, outcome: lastCheck.outcome } }),
    progress: { done: steps.filter(({ status }) => status === "done").length, total: steps.length },
    updatedAt,
    ...(endedAt && { endedAt }),
  };
}
