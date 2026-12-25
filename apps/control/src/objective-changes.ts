import {
  areNamed,
  isObjectiveOpen,
  isObjectiveResultCorrected,
  joinSources,
  type NewObjectiveEvidence,
  type Objective,
  type ObjectiveAffected,
  type ObjectiveEvidence,
  type ObjectiveLearned,
  type ObjectiveLimit,
  type ObjectiveLimitOp,
  type ObjectiveStep,
  type ObjectiveStepOp,
  type ObjectiveSummary,
  type Sources,
  type TurnRef,
} from "@overseer/protocol";
import { lentSources } from "./source-labels.ts";

/** Who writes, in which turn, and what they had read by then. */
export type ObjectiveAuthor = {
  by: "user" | "kate";
  /** The owner's turn that this answers. The host names it, never the model. */
  turn?: TurnRef;
  sources?: Sources;
};

/** A change that cannot be made, in words for whoever asked for it. */
export class InvalidObjectiveChange extends Error {}

const newId = (kind: string) => `${kind}_${crypto.randomUUID().slice(0, 8)}`;
const sameTurn = (a: TurnRef, b: TurnRef) => a.sessionId === b.sessionId && a.id === b.id;

const addTurn = (turns: readonly TurnRef[], turn?: TurnRef): TurnRef[] =>
  turn && !turns.some((known) => sameTurn(known, turn)) ? [...turns, turn] : [...turns];

/** What nobody can tell now stays out of memory for good, as in `recordSources`. */
export const told = (sources: Sources): Objective["sources"] => {
  const known = joinSources([sources]);
  return known === "unknown" ? "kept-out" : typeof known === "string" ? known : [...known];
};
export const authorSources = (author: ObjectiveAuthor) => told(author.sources ?? []);

export const learned = (
  { text, evidence = [] }: { text: string; evidence?: string[] },
  author: ObjectiveAuthor,
  now: string,
): ObjectiveLearned => ({
  text,
  evidence,
  from: addTurn([], author.turn),
  sources: authorSources(author),
  at: now,
});

export const newEvidence = (
  { id = newId("fact"), text, sources, at }: NewObjectiveEvidence,
  author: ObjectiveAuthor,
  now: string,
): ObjectiveEvidence => ({
  id,
  text,
  sources: told(sources),
  from: addTurn([], author.turn),
  at: at ?? now,
});

export function applyStepOps(
  steps: readonly ObjectiveStep[],
  ops: readonly ObjectiveStepOp[],
  author: ObjectiveAuthor,
  now: string,
): ObjectiveStep[] {
  const result = [...steps];
  const find = (id: string) => {
    const index = result.findIndex((step) => step.id === id);
    if (index < 0) throw new InvalidObjectiveChange(`There is no step ${id}`);
    return index;
  };
  for (const op of ops) {
    if (op.op === "add") {
      const { op: _, id = newId("step"), status = "pending", ...fields } = op;
      result.push({
        dependsOn: [],
        evidence: [],
        ...fields,
        id,
        status,
        outputs: [],
        from: addTurn([], author.turn),
        sources: authorSources(author),
        updatedAt: now,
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
    const changed = {
      ...step,
      from: addTurn(step.from, author.turn),
      sources: told(joinSources([step.sources, authorSources(author)])),
      updatedAt: now,
    };
    if (op.op === "output") {
      const { kind, ref, ...text } = op;
      const output = { ...learned(text, author, now), id: newId("output"), kind };
      result[index] = {
        ...changed,
        outputs: [...step.outputs, { ...output, ...(ref !== undefined && { ref }) }],
      };
      continue;
    }
    const { op: _, id: __, notes = step.notes, ...fields } = op;
    const { notes: ___, ...kept } = { ...changed, ...fields };
    result[index] = { ...kept, ...(notes && { notes }) };
  }
  return result;
}

export function applyLimitOps(
  limits: readonly ObjectiveLimit[],
  ops: readonly ObjectiveLimitOp[],
): ObjectiveLimit[] {
  const result = new Map(limits.map((limit) => [limit.id, limit]));
  for (const { op, id = newId("limit"), ...limit } of ops) {
    if (result.has(id) === (op === "add"))
      throw new InvalidObjectiveChange(`There is ${op === "add" ? "already a" : "no"} limit ${id}`);
    if ("text" in limit) result.set(id, { id, ...limit });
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
    waitingFor: !!objective.waitingFor && rests(objective.waitingFor),
    result: !!objective.result && rests(objective.result),
  };
}

/** Only the owner lets it go on: they paused it, or took back what started it. */
export const isHeld = ({ isPaused, origin }: Objective) => !!isPaused || origin === "removed";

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

  // How a held one would have gone on no longer counts.
  const { waitingFor, nextWakeAt: otherWake } = isHeld(into) || isHeld(from) ? into : from;
  const waits = [
    into.waitingFor,
    waitingFor && waitingFor !== into.waitingFor ? cited(waitingFor) : undefined,
  ].filter((wait) => !!wait);
  const [first] = waits;
  const until = earliest(into.until, from.until);
  const nextWakeAt = earliest(into.nextWakeAt, otherWake);
  return {
    ...into,
    state: first ? "waiting" : "active",
    limits: [
      ...into.limits,
      ...from.limits.map((limit) => ({ ...limit, id: limits.get(limit.id)! })),
    ],
    sources: told(joinSources([into.sources, from.sources])),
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
    ...(nextWakeAt && { nextWakeAt }),
    ...(first && {
      waitingFor: {
        ...first,
        text: waits.map(({ text }) => text).join("; "),
        evidence: waits.flatMap(({ evidence }) => evidence),
        from: waits.flatMap(({ from: turns }) => turns),
        sources: told(joinSources(waits.map(({ sources }) => sources))),
      },
    }),
  };
}

/** A label outlives what it stands for, and that source can take back whose chat it was. */
const nameless = (sources: Sources) => told(lentSources(sources));

/**
 * Takes out what came from these turns: the evidence, and every text that rests on it or was written
 * in one of them. The plan stays: title, goal, limits, and the steps with what was done. Returns the
 * same objective if it has nothing from them.
 */
export function withoutTurns(
  objective: Objective,
  isGone: (turn: TurnRef) => boolean,
  now: string,
): Objective {
  const gone = new Set(
    objective.evidence.filter(({ from }) => from.some(isGone)).map(({ id }) => id),
  );
  const isStartGone = typeof objective.origin !== "string" && isGone(objective.origin);
  const rests = ({ evidence, from }: { evidence: string[]; from: TurnRef[] }) =>
    evidence.some((id) => gone.has(id)) || from.some(isGone);
  let hasChanged = gone.size > 0 || isStartGone;

  const kept = <T extends { evidence: string[]; from: TurnRef[]; sources: Sources }>(value: T) => {
    hasChanged = true;
    return {
      ...value,
      evidence: value.evidence.filter((id) => !gone.has(id)),
      from: value.from.filter((turn) => !isGone(turn)),
      sources: nameless(value.sources),
      isRemoved: true as const,
    };
  };
  const cleared = <T extends ObjectiveLearned>(value: T): T =>
    rests(value) ? { ...kept(value), text: "" } : value;

  const { latest, waitingFor, result } = objective;
  const cleaned: Objective = {
    ...objective,
    evidence: objective.evidence.filter(({ id }) => !gone.has(id)),
    steps: objective.steps.map((step) => {
      const outputs = step.outputs.map(cleared);
      if (!rests(step)) return { ...step, outputs };
      const { notes, isRemoved, ...rest } = kept(step);
      const hasLost = !!notes || rest.evidence.length < step.evidence.length || step.isRemoved;
      return { ...rest, outputs, ...(hasLost && { isRemoved }) };
    }),
    ...(latest && { latest: cleared(latest) }),
    ...(waitingFor && { waitingFor: cleared(waitingFor) }),
    ...(result && { result: cleared(result) }),
  };
  if (!hasChanged) return objective;
  if (isStartGone) {
    cleaned.origin = "removed";
    cleaned.sources = nameless(cleaned.sources);
  }

  const lostReason = cleaned.waitingFor?.isRemoved && !waitingFor?.isRemoved;
  if (!isObjectiveOpen(cleaned) || !(isStartGone || lostReason)) return cleaned;
  // What it was asked for or waited for is gone. Only the owner can say whether it still matters.
  const { nextWakeAt: _, ...asking } = cleaned;
  return {
    ...asking,
    state: "waiting",
    waitingFor: {
      kind: "owner",
      text: isStartGone
        ? "What started this was removed. Should it go on?"
        : "What this was waiting for was removed. Should it go on?",
      evidence: [],
      from: [],
      sources: [],
      at: now,
    },
  };
}

/** All that it says draws on. */
export const objectiveSources = (objective: Objective): Sources =>
  joinSources([
    objective.sources,
    ...objective.evidence.map(({ sources }) => sources),
    ...objective.steps.flatMap((step) => [
      step.sources,
      ...step.outputs.map(({ sources }) => sources),
    ]),
    ...[objective.latest, objective.waitingFor, objective.result].flatMap((text) =>
      text ? [text.sources] : [],
    ),
  ]);

/** The turns that anything in it came from. */
export const objectiveTurns = (objective: Objective): TurnRef[] =>
  [
    ...(typeof objective.origin === "string" ? [] : [objective.origin]),
    ...objective.evidence.flatMap(({ from }) => from),
    ...objective.steps.flatMap((step) => [
      ...step.from,
      ...step.outputs.flatMap(({ from }) => from),
    ]),
    ...[objective.latest, objective.waitingFor, objective.result].flatMap(
      (text) => text?.from ?? [],
    ),
  ].reduce<TurnRef[]>(addTurn, []);

const restsOn = ({ evidence }: { evidence: string[] }) =>
  evidence.length > 0 ? ` (rests on ${evidence.join(", ")})` : "";
const said = (text: ObjectiveLearned) => `${text.text || "(removed)"}${restsOn(text)}`;
const kindsOf = (sources: Sources) =>
  areNamed(sources) ? sources.map(({ kind }) => kind).join(", ") : sources;
const listed = (heading: string, lines: string[]) =>
  lines.length > 0 ? [`${heading}:`, ...lines.map((line) => `- ${line}`)] : [];

/** Above a result that nobody changes any more. */
export const RESULT_CORRECTED = "The result rests on a fact that was corrected later.";

/** All of it in words. */
export function objectiveText(objective: Objective): string {
  const { goal, state, until, nextWakeAt, waitingFor, latest, result, limits } = objective;
  return [
    `Goal: ${goal}`,
    `State: ${state}${waitingFor ? `, for ${waitingFor.kind}: ${said(waitingFor)}` : ""}`,
    ...(nextWakeAt ? [`Goes on: ${nextWakeAt}`] : []),
    ...(until ? [`Until: ${until}`] : []),
    ...(objective.mergedInto ? [`Goes on in objective ${objective.mergedInto}`] : []),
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
          step.notes,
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
      objective.evidence.map(({ id, at, text, sources, correctedBy }) =>
        [
          `${id}, ${[at, kindsOf(sources)].filter(Boolean).join(", ")}: ${text}`,
          correctedBy && `(wrong, see ${correctedBy})`,
        ]
          .filter(Boolean)
          .join(" "),
      ),
    ),
  ].join("\n");
}

export function summarize(objective: Objective): ObjectiveSummary {
  const { id, state, title, isPaused, nextWakeAt, updatedAt, endedAt, steps } = objective;
  const { mergedInto } = objective;
  const latest = objective.result?.text || objective.latest?.text;
  const { waitingFor } = objective;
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
    progress: { done: steps.filter(({ status }) => status === "done").length, total: steps.length },
    updatedAt,
    ...(endedAt && { endedAt }),
  };
}
