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
  /** A conversation correction or merge can invalidate earlier instructions without granting anything. */
  revisesInstructions?: boolean;
  /** The owner's turn that this answers. */
  turn?: TurnRef;
  /** The host binds a saved owner turn to the unlocked call that carried it. */
  phoneCall?: string;
  /** Turns whose words it was given. What it writes goes with them. */
  read?: readonly TurnRef[];
} & ({ by: "user" | "overseer"; sources?: Sources } | { by: "kate"; sources: Sources });

/** A change that cannot be made, in words for whoever asked for it. */
export class InvalidObjectiveChange extends Error {}

const newId = (kind: string) => `${kind}_${crypto.randomUUID().slice(0, 8)}`;

/** Equal for the same turn. */
export const turnKey = ({ sessionId, id }: TurnRef) => JSON.stringify([sessionId, id]);

/** A long objective has thousands of turns, so each one is looked at once. */
function unique(turns: readonly TurnRef[]): TurnRef[] {
  const known = new Set<string>();
  return turns.filter((turn) => {
    const before = known.size;
    return known.add(turnKey(turn)).size > before;
  });
}

/**
 * An older version stops at a kind that it does not know, and would not start with such an objective.
 * So a memory with a name stands for `outside` in a stamp, and a reserved connector for `shown` and
 * `script`. All are outside text even for that reader. Pointers use the actual labels.
 */
const RESERVED = ["shown", "script"] as const;
const reservedRef = (kind: (typeof RESERVED)[number]) => `overseer:${kind}:`;
const asStored = (sources: Sources): Sources =>
  areNamed(sources)
    ? sources.map((label) =>
        label.kind === "outside"
          ? { name: "someone else", ...label, kind: "memory" }
          : label.kind === "shown" || label.kind === "script"
            ? { ...label, kind: "connector", ref: reservedRef(label.kind) + (label.ref ?? "") }
            : label,
      )
    : sources;
const sourcesOf = ({ sources }: ObjectiveStamp): Sources => {
  const known = fromStored(sources);
  if (!areNamed(known)) return known;
  return known.map((label) => {
    const { ref, ...rest } = label;
    const kind =
      label.kind === "connector" && RESERVED.find((one) => ref?.startsWith(reservedRef(one)));
    if (!kind) return label;
    const id = ref!.slice(reservedRef(kind).length);
    return Object.assign(rest, { kind }, id ? { ref: id } : {});
  });
};
const isKeptOut = ({ sources }: ObjectiveStamp) => sources === "kept-out";

/** What nobody can tell now stays out of memory for good, as in `recordSources`. */
const told = (sources: Sources): ObjectiveStamp["sources"] => {
  const known = asStored(joinSources([sources]));
  return known === "unknown" ? "kept-out" : typeof known === "string" ? known : [...known];
};

export const authorTurns = ({ turn, read = [] }: ObjectiveAuthor): TurnRef[] => [
  ...(turn ? [turn] : []),
  ...read,
];

const EVERYTHING = "*";
/**
 * Stands for every turn that anything in an objective ever came from. The ledger has the list, so
 * whatever rests on this goes as soon as one of them is forgotten.
 */
export const everythingBehind = (objectiveId: string): TurnRef => ({
  sessionId: objectiveId,
  id: EVERYTHING,
});

/** Reads around a permission explain what a run wrote, never what the owner authorized. */
const DIALOGUE = "*dialogue";
export const dialogueBehind = (sessionId: string): TurnRef => ({ sessionId, id: DIALOGUE });

type Behind = { from: readonly TurnRef[]; sources: Sources };
const joined = (all: readonly Behind[]) => ({
  from: unique(all.flatMap(({ from }) => from)),
  sources: told(joinSources(all.map(({ sources }) => sources))),
});

/**
 * Makes the stamp for what an author writes now, resting on this evidence. What was cited there
 * already and is kept out was not shown to them, so nothing that they write can come from it.
 */
export type Stamper = (cited?: readonly string[], already?: readonly string[]) => ObjectiveStamp;
export function stamper(
  author: ObjectiveAuthor,
  now: string,
  evidence: readonly ObjectiveEvidence[] = [],
): Stamper {
  const { by, sources = [] } = author;
  const own = { from: authorTurns(author), sources };
  return (cited = [], already = []) => {
    const facts = cited.flatMap((id) => {
      const fact = evidence.find((known) => known.id === id);
      if (!fact) throw new InvalidObjectiveChange(`There is no evidence ${id}`);
      return by !== "user" && isKeptOut(fact) && already.includes(id) ? [] : fact;
    });
    return { by, at: now, ...joined([own, ...facts]) };
  };
}

/** For a text that still has something of the one before it. */
export const mixedWith = <T extends ObjectiveStamp>(before: ObjectiveStamp, now: T): T => ({
  ...now,
  ...joined([before, now]),
});

/**
 * Whoever writes a text again has the old one before them, so what was behind that stays. Only the
 * owner sees one that is kept out. A run that opened it has it among what it read.
 */
export const addedTo = <T extends ObjectiveStamp>(before: ObjectiveStamp | undefined, now: T): T =>
  before && (now.by === "user" || !isKeptOut(before)) ? mixedWith(before, now) : now;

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
    const written = stamp(kept.evidence, step.evidence);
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

/** A past agreement stays legible, with no live authority or spending limit. */
export function archiveGrant(limit: ObjectiveLimit): ObjectiveLimit {
  if (!limit.grant) return limit;
  const { grant, spend: _, ...stamp } = limit;
  return { ...stamp, previousGrant: grant };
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

type NewIds = Record<"facts" | "steps" | "limits", ReadonlyMap<string, string>>;
/** The same objective under other IDs. */
function withIds(objective: Objective, { facts, steps, limits }: NewIds): Objective {
  const fact = (id: string) => facts.get(id) ?? id;
  const step = (id: string) => steps.get(id) ?? id;
  const cited = <T extends { evidence: string[] }>(text: T): T => ({
    ...text,
    evidence: text.evidence.map(fact),
  });
  const { latest, lastCheck, waitingFor, result } = objective;
  return {
    ...objective,
    limits: objective.limits.map((limit) =>
      Object.assign({}, limit, {
        id: limits.get(limit.id) ?? limit.id,
        ...(limit.purchaseGrantId && {
          purchaseGrantId: limits.get(limit.purchaseGrantId) ?? limit.purchaseGrantId,
        }),
      }),
    ),
    evidence: objective.evidence.map(({ correctedBy, ...rest }) => ({
      ...rest,
      id: fact(rest.id),
      ...(correctedBy && { correctedBy: fact(correctedBy) }),
    })),
    steps: objective.steps.map((known) => ({
      ...cited(known),
      id: step(known.id),
      dependsOn: known.dependsOn.map(step),
      outputs: known.outputs.map(cited),
    })),
    ...(latest && { latest: cited(latest) }),
    ...(lastCheck && { lastCheck: cited(lastCheck) }),
    ...(waitingFor && { waitingFor: cited(waitingFor) }),
    ...(result && { result: cited(result) }),
  };
}

/** Whoever writes can choose an ID, and its words can say what the text does. */
export function withoutTellingIds(objective: Objective, before?: Objective): Objective {
  type Item = ObjectiveStamp & { id: string };
  const renaming = (kind: string, items: readonly Item[], known: readonly Item[] = []) => {
    const old = new Set(known.map(({ id }) => id));
    return new Map(
      items
        .filter((item) => isKeptOut(item) && !old.has(item.id))
        .map(({ id }) => [id, newId(kind)]),
    );
  };
  return withIds(objective, {
    facts: renaming("fact", objective.evidence, before?.evidence),
    steps: renaming("step", objective.steps, before?.steps),
    limits: renaming("limit", objective.limits, before?.limits),
  });
}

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
export function absorb(into: Objective, other: Objective): Objective {
  const from = withIds(other, {
    facts: renamed("fact", into.evidence, other.evidence),
    steps: renamed("step", into.steps, other.steps),
    limits: renamed("limit", into.limits, other.limits),
  });

  // How a paused one would have gone on no longer counts.
  const { waitingFor, nextWakeAt: otherWake } = isHeld(into) || isHeld(from) ? into : from;
  const waits = [into.waitingFor, waitingFor !== into.waitingFor ? waitingFor : undefined].filter(
    (wait) => !!wait,
  );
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
      ...from.limits.filter(
        (limit) =>
          !limit.purchase && (!limit.grant || !into.limits.some((existing) => existing.grant)),
      ),
    ],
    ...(until !== into.until && { plan: mixedWith(from.plan, into.plan) }),
    evidence: [...into.evidence, ...from.evidence],
    steps: [...into.steps, ...from.steps],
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

/** The same objective with every text of it changed. The plan stands for title, goal and end date. */
function mapTexts(
  objective: Objective,
  change: <T extends ObjectiveStamp>(text: T) => T,
): Objective {
  const { latest, lastCheck, waitingFor, result } = objective;
  return {
    ...objective,
    plan: change(objective.plan),
    limits: objective.limits.map(change),
    evidence: objective.evidence.map(change),
    steps: objective.steps.map((step) => {
      const { notes, outputs, ...changed } = change(step);
      return {
        ...changed,
        ...(notes && { notes: change(notes) }),
        outputs: outputs.map(change),
      };
    }),
    ...(latest && { latest: change(latest) }),
    ...(lastCheck && { lastCheck: change(lastCheck) }),
    ...(waitingFor && { waitingFor: change(waitingFor) }),
    ...(result && { result: change(result) }),
  };
}

/** How many turns a text names itself. A check every hour would add thousands in a year. */
export const MAX_TURNS_NAMED = 100;

/**
 * A text with more turns behind it than that names the objective instead, whose own list has them
 * all. So more of it is forgotten than has to be, and never less.
 */
export const withBoundedTurns = (objective: Objective): Objective =>
  mapTexts(objective, (text) =>
    text.from.length > MAX_TURNS_NAMED
      ? {
          ...text,
          from: [everythingBehind(objective.id), ...text.from.filter((t) => t.id === DIALOGUE)],
        }
      : text,
  );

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
 * done. Such a text keeps those that can still be read, such as the list of an objective that lost
 * only one of its turns. Returns the same objective if it has nothing from them.
 */
export function withoutTurns(
  objective: Objective,
  isGone: (turn: TurnRef) => boolean,
  now: string,
  canStillBeRead: (turn: TurnRef) => boolean,
  contextOnly = false,
): Objective {
  if (!objectiveTurns(objective).some(isGone)) return objective;
  const isLost = ({ from }: Pick<ObjectiveStamp, "from">) => from.some(isGone);
  const gone = new Set(objective.evidence.filter(isLost).map(({ id }) => id));
  const kept = <T extends ObjectiveStamp>(text: T): T =>
    isLost(text)
      ? {
          ...text,
          from: text.from.filter((turn) => !isGone(turn) || canStillBeRead(turn)),
          sources: nameless(text),
        }
      : text;
  const cleared = <T extends ObjectiveLearned>(text: T): T =>
    isLost(text)
      ? {
          ...kept(text),
          from: text.from.filter((turn) => !isGone(turn)),
          text: "",
          evidence: text.evidence.filter((id) => !gone.has(id)),
          isRemoved: true,
        }
      : text;

  // A run can draw on the conversation around an approval. Forgetting part of
  // that context clears the step's words, without undoing an intact agreement.
  const withoutLost = (step: ObjectiveStep): ObjectiveStep => {
    const { notes, ...rest } = kept(step);
    const note = notes && !isLost(notes) ? notes : undefined;
    const evidence = step.evidence.filter((id) => !gone.has(id));
    const hasLost = notes !== note || evidence.length < step.evidence.length;
    return {
      ...rest,
      ...(contextOnly && isLost(step) && { text: PART_NOT_SHOWN, isRemoved: true }),
      ...(note && { notes: note }),
      evidence,
      outputs: step.outputs.map((output) => {
        // Where it went can say what it was.
        const { ref, ...said } = cleared(output);
        return ref === undefined || isLost(output) ? said : { ...said, ref };
      }),
      ...(hasLost && { isRemoved: true }),
    };
  };

  const { origin, plan, limits, steps, latest, lastCheck, waitingFor, result } = objective;
  const isStartGone = !contextOnly && !!origin && isGone(origin);
  const isPlanLost = isStartGone || (!contextOnly && [plan, ...limits, ...steps].some(isLost));
  const cleaned = withIds(
    {
      ...objective,
      plan: kept(plan),
      limits: limits.map(kept),
      ...(isStartGone && { origin: null }),
      ...(isPlanLost && { isUnconfirmed: true }),
      evidence: objective.evidence.filter(({ id }) => !gone.has(id)),
      steps: steps.map(withoutLost),
      ...(latest && { latest: cleared(latest) }),
      ...(lastCheck && { lastCheck: cleared(lastCheck) }),
      ...(contextOnly &&
        waitingFor &&
        isLost(waitingFor) && { waitingFor: { ...cleared(waitingFor), text: PART_NOT_SHOWN } }),
      ...(result && { result: cleared(result) }),
    },
    // What a removed fact corrected stays wrong, but its ID can have words of the fact.
    { facts: new Map([...gone].map((id) => [id, "removed"])), steps: new Map(), limits: new Map() },
  );

  const isReasonLost = !contextOnly && !!waitingFor && isLost(waitingFor);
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

/** In place of a text that is kept out, so that a reader can say so and look at its source again. */
export const PART_NOT_SHOWN = "(This part is kept out of memory and not shown here.)";

/** Nothing of the text is left, so nothing is behind what stands there. */
const hideKeptOut = <T extends ObjectiveStamp & { text?: string }>(text: T): T =>
  isKeptOut(text)
    ? {
        ...text,
        // One that was removed has no words any more, and still says so.
        ...(text.text && { text: PART_NOT_SHOWN }),
        ref: undefined,
        spend: undefined,
        purchase: undefined,
        purchaseGrantId: undefined,
        grant: undefined,
        previousGrant: undefined,
        from: [],
        sources: [],
      }
    : text;

/**
 * What anyone but the owner reads of it, by the rule for later models in `docs/source-labels.md`. Of
 * a kept-out text only that there is one. A run needs the goal and the limits of its own objective,
 * which then stand behind all that it writes. While the owner has to confirm it, its texts may repeat
 * what was taken back, so nothing but its state is left.
 */
export function seenByOthers(objective: Objective, { withPlan = false } = {}): Objective {
  if (!objective.isUnconfirmed) {
    // A reply from an old conversation can lack labels. Work derived from it
    // stays local to the same goal, even when other readers must not see it.
    const dialogue = dialogueBehind(objective.id);
    const shown = mapTexts(objective, (text) =>
      withPlan && text.from.some((t) => t.sessionId === dialogue.sessionId && t.id === dialogue.id)
        ? text
        : hideKeptOut(text),
    );
    if (withPlan) return { ...shown, plan: objective.plan, limits: objective.limits };
    if (!isKeptOut(objective.plan)) return shown;
    const { until: _, ...rest } = shown;
    return { ...rest, title: "Objective", goal: PART_NOT_SHOWN };
  }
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
    ...(isPaused && { isPaused, pausedAt: objective.pausedAt }),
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
    ...(waitingFor && {
      waitingFor: {
        kind: waitingFor.kind,
        text: waitingFor.text,
        ...(waitingFor.eventId && { eventId: waitingFor.eventId }),
      },
    }),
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
