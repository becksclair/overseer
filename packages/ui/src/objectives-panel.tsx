import {
  areNamed,
  isObjectiveOpen,
  isObjectiveResultCorrected,
  type Objective,
  type ObjectiveDetail,
  type ObjectiveEnd,
  type ObjectiveEvidence,
  type ObjectiveLearned,
  type ObjectiveOutput,
  type ObjectiveResult,
  type ObjectiveStep,
  type ObjectiveSummary,
  type ObjectiveUpdate,
  type SourceKind,
} from "@overseer/protocol";
import { ArrowLeft, CirclePause, CirclePlay, Flag } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { formatPlanConflictNotice } from "./plan-checklist-panel.tsx";
import { PlanItems } from "./plan-items.tsx";

export type ObjectivesPanelApi = {
  list(): Promise<ObjectiveSummary[]>;
  read(id: string): Promise<ObjectiveDetail>;
  update(id: string, request: ObjectiveUpdate): Promise<ObjectiveResult>;
  pause(id: string, request: { expectedRevision: number }): Promise<ObjectiveResult>;
  end(id: string, request: ObjectiveEnd): Promise<ObjectiveResult>;
};

const SOURCE_NAMES: Record<SourceKind, string> = {
  calendar: "Calendar",
  notes: "Notes",
  whatsapp: "WhatsApp",
  mail: "Mail",
  contacts: "Contacts",
  location: "Location",
  web: "Web",
  files: "Files",
  coding: "Coding work",
  memory: "Memory",
  session: "Another conversation",
  phone: "Phone call",
  connector: "Connected service",
};
const OUTPUT_NAMES: Record<ObjectiveOutput["kind"], string> = {
  message: "Message",
  route: "Route",
  note: "Note",
  calendar: "Calendar",
  other: "Result",
};
const WAITS = {
  event: "Waiting for something to happen",
  person: "Waiting for someone",
  owner: "Waiting for you",
};
const REMOVED = "Removed with its source";
const RESULT_CORRECTED = "The result rests on something that was corrected later";

const when = (at: string) =>
  new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const messageOf = (failure: unknown, otherwise: string) =>
  failure instanceof Error ? failure.message : otherwise;

function stateText({ state, isPaused, waitingFor }: ObjectiveSummary | Objective): string {
  if (state === "done") return "Done";
  if (state === "stopped") return "Stopped";
  if (isPaused) return "Paused";
  return waitingFor ? WAITS[waitingFor.kind] : "Active";
}

function sourcesText({ sources }: Pick<ObjectiveEvidence, "sources">): string {
  if (!areNamed(sources)) return "Kept out of memory";
  if (sources.length === 0) return "From your conversation";
  return sources
    .map(({ kind, name }) => (name ? `${SOURCE_NAMES[kind]}: ${name}` : SOURCE_NAMES[kind]))
    .join(", ");
}

const State = ({ of }: { of: ObjectiveSummary | Objective }) => (
  <span className="objectives__state" data-state={of.isPaused ? "paused" : of.state}>
    {stateText(of)}
  </span>
);

const Learned = ({ text: { text, isRemoved } }: { text: ObjectiveLearned }) =>
  isRemoved ? <em className="objectives__removed">{REMOVED}</em> : <>{text}</>;

const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="objectives__section">
    <h3>{title}</h3>
    {children}
  </section>
);

function ObjectiveRows({
  title,
  objectives,
  onOpen,
}: {
  title: string;
  objectives: readonly ObjectiveSummary[];
  onOpen: (id: string) => void;
}) {
  if (objectives.length === 0) return null;
  return (
    <Section title={title}>
      <ul className="objectives__list">
        {objectives.map((objective) => {
          const { id, latest, progress, waitingFor, nextWakeAt, endedAt } = objective;
          return (
            <li key={id}>
              <button type="button" className="objectives__row" onClick={() => onOpen(id)}>
                <span className="objectives__row-head">
                  <strong>{objective.title}</strong>
                  <State of={objective} />
                </span>
                {waitingFor && (
                  <span>
                    {objective.isPaused && "Waited for: "}
                    {waitingFor.text}
                  </span>
                )}
                {objective.mergedInto && <span>Another objective has its work now</span>}
                {objective.isResultCorrected && <span>{RESULT_CORRECTED}</span>}
                {latest && <span className="objectives__latest">{latest}</span>}
                <span className="objectives__meta">
                  {progress.total > 0 && (
                    <span>
                      {progress.done} of {progress.total} steps
                    </span>
                  )}
                  {nextWakeAt && <span>Next look {when(nextWakeAt)}</span>}
                  {endedAt && <span>Ended {when(endedAt)}</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

/** What a step needs, what it rests on and what it led to. */
function StepDetails({ step, objective }: { step: ObjectiveStep; objective: Objective }) {
  const needs = step.dependsOn.flatMap(
    (id) => objective.steps.find((other) => other.id === id)?.text ?? [],
  );
  const facts = objective.evidence.filter(({ id }) => step.evidence.includes(id));
  return (
    <>
      {needs.length > 0 && <p>After: {needs.join(", ")}</p>}
      {step.notes && <p>{step.notes}</p>}
      {facts.map((fact) => (
        <p key={fact.id} data-wrong={!!fact.correctedBy || undefined}>
          Because: {fact.text}
          {fact.correctedBy && " (corrected since)"}
        </p>
      ))}
      {step.outputs.map((output) => (
        <p key={output.id}>
          {OUTPUT_NAMES[output.kind]}, {when(output.at)}: <Learned text={output} />
        </p>
      ))}
      {step.isRemoved && <p className="objectives__removed">Part of this was removed</p>}
    </>
  );
}

function Evidence({ evidence }: { evidence: readonly ObjectiveEvidence[] }) {
  return (
    <ul className="objectives__evidence">
      {evidence.map((fact) => {
        const right = evidence.find(({ id }) => id === fact.correctedBy);
        return (
          <li key={fact.id} data-wrong={!!fact.correctedBy || undefined}>
            <span className="objectives__fact">{fact.text}</span>
            {fact.correctedBy && (
              <span>{right ? `Corrected: ${right.text}` : "This turned out wrong"}</span>
            )}
            <span className="objectives__meta">
              <span>{sourcesText(fact)}</span>
              <time dateTime={fact.at}>{when(fact.at)}</time>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function EndForm({
  busy,
  onEnd,
  onCancel,
}: {
  busy: boolean;
  onEnd: (state: "done" | "stopped", text: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState("");
  const result = text.trim();
  return (
    <form
      className="objectives__end"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        if (result) onEnd("done", result);
      }}
    >
      <label>
        What came of it?
        <textarea
          rows={2}
          value={text}
          disabled={busy}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      <div className="objectives__actions">
        <button type="submit" disabled={busy || !result}>
          It is done
        </button>
        <button type="button" disabled={busy || !result} onClick={() => onEnd("stopped", result)}>
          Stop without it
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function ObjectiveView({
  detail: { objective, origin },
  busy,
  api,
  onChange,
}: {
  detail: ObjectiveDetail;
  busy: boolean;
  api: ObjectivesPanelApi;
  onChange: (action: () => Promise<ObjectiveResult>) => void;
}) {
  const [isEnding, setIsEnding] = useState(false);
  const { id, revision: expectedRevision, waitingFor, limits, steps, evidence } = objective;
  const isOpen = isObjectiveOpen(objective);
  const isHeld = objective.isPaused || objective.origin === "removed";
  const update = (changes: Omit<ObjectiveUpdate, "expectedRevision">) =>
    onChange(() => api.update(id, { expectedRevision, ...changes }));

  return (
    <article className="objectives__detail">
      <header>
        <h2>{objective.title}</h2>
        <State of={objective} />
      </header>
      <p>{objective.goal}</p>
      {origin ? (
        <blockquote className="objectives__origin">
          <p>{origin.text}</p>
          <footer>
            You {origin.isSpoken ? "said" : "wrote"} this on {when(origin.at)}
          </footer>
        </blockquote>
      ) : (
        <p className="objectives__removed">What started this was removed</p>
      )}

      {objective.result && (
        <Section title="Result">
          <p>
            <Learned text={objective.result} />
          </p>
          {isObjectiveResultCorrected(objective) && <p>{RESULT_CORRECTED}</p>}
        </Section>
      )}
      {(waitingFor || objective.nextWakeAt || objective.until) && isOpen && (
        <Section title="How it goes on">
          {waitingFor && (
            <p>
              {WAITS[waitingFor.kind]}: {waitingFor.text}
            </p>
          )}
          {objective.nextWakeAt && <p>Next look {when(objective.nextWakeAt)}</p>}
          {objective.until && <p>Until {when(objective.until)}</p>}
        </Section>
      )}
      {objective.latest && (
        <Section title="Latest">
          <p>
            <Learned text={objective.latest} />
          </p>
        </Section>
      )}
      {limits.length > 0 && (
        <Section title="Your limits">
          <ul className="objectives__limits">
            {limits.map((limit) => (
              <li key={limit.id}>{limit.text}</li>
            ))}
          </ul>
        </Section>
      )}
      {steps.length > 0 && (
        <Section title="Steps">
          <PlanItems
            items={steps}
            busy={busy || !isOpen}
            onPatch={(stepId, patch) =>
              update({
                steps: [
                  "delete" in patch
                    ? { op: "remove", id: stepId }
                    : { op: "update", id: stepId, ...patch },
                ],
              })
            }
            renderDetails={(step) => <StepDetails step={step} objective={objective} />}
          />
        </Section>
      )}
      {evidence.length > 0 && (
        <Section title="What it rests on">
          <Evidence evidence={evidence} />
        </Section>
      )}

      {isOpen && isEnding && (
        <EndForm
          busy={busy}
          onCancel={() => setIsEnding(false)}
          onEnd={(state, text) =>
            onChange(() => api.end(id, { expectedRevision, state, result: { text } }))
          }
        />
      )}
      {isOpen && !isEnding && (
        <div className="objectives__actions">
          {isHeld ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => update({ next: { kind: "wake" } })}
            >
              <CirclePlay aria-hidden="true" size={18} /> Go on
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => onChange(() => api.pause(id, { expectedRevision }))}
            >
              <CirclePause aria-hidden="true" size={18} /> Pause
            </button>
          )}
          <button type="button" disabled={busy} onClick={() => setIsEnding(true)}>
            <Flag aria-hidden="true" size={18} /> End
          </button>
        </div>
      )}
    </article>
  );
}

/** The lasting work that Kate follows: a list, and one objective with why it exists and what it knows. */
export function ObjectivesPanel({
  api,
  initialObjectives,
  initialDetail,
}: {
  api: ObjectivesPanelApi;
  initialObjectives?: readonly ObjectiveSummary[];
  initialDetail?: ObjectiveDetail;
}) {
  const [objectives, setObjectives] = useState(initialObjectives);
  const [detail, setDetail] = useState(initialDetail);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  /** What is on the screen now. An answer for something else came too late. */
  const shown = useRef(0);

  function load<T>(request: Promise<T>, show: (value: T) => void) {
    const mine = ++shown.current;
    setNotice("");
    setError("");
    request.then(
      (value) => mine === shown.current && show(value),
      (failure) =>
        mine === shown.current && setError(messageOf(failure, "Unable to load the objectives.")),
    );
  }
  const showList = () => {
    setDetail(undefined);
    load(api.list(), setObjectives);
  };
  useEffect(() => {
    if (!initialObjectives && !initialDetail) showList();
  }, [api]);

  async function change(action: () => Promise<ObjectiveResult>) {
    const mine = shown.current;
    setBusy(true);
    setNotice("");
    setError("");
    try {
      const result = await action();
      if (mine !== shown.current) return;
      const objective = result.ok
        ? result.objective
        : "current" in result
          ? result.current
          : undefined;
      if (objective)
        setDetail((before) => ({
          objective,
          origin: typeof objective.origin === "string" ? null : (before?.origin ?? null),
        }));
      if (result.ok) return;
      if (result.reason === "conflict")
        setNotice(formatPlanConflictNotice(result.current.revision));
      else setError("message" in result ? result.message : "This can no longer be changed.");
    } catch (failure) {
      if (mine === shown.current) setError(messageOf(failure, "Unable to change the objective."));
    } finally {
      setBusy(false);
    }
  }

  const all = objectives ?? [];
  return (
    <section className="objectives" aria-label="Objectives">
      {detail && (
        <button type="button" className="objectives__back" onClick={showList}>
          <ArrowLeft aria-hidden="true" size={18} /> All objectives
        </button>
      )}
      {notice && (
        <p className="plan-checklist__notice" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="plan-checklist__error" role="alert">
          {error}
        </p>
      )}
      {detail ? (
        <ObjectiveView
          key={detail.objective.id}
          detail={detail}
          busy={busy}
          api={api}
          onChange={(action) => void change(action)}
        />
      ) : (
        <>
          <ObjectiveRows
            title="Open"
            objectives={all.filter(isObjectiveOpen)}
            onOpen={(id) => load(api.read(id), setDetail)}
          />
          <ObjectiveRows
            title="Finished"
            objectives={all.filter((objective) => !isObjectiveOpen(objective))}
            onOpen={(id) => load(api.read(id), setDetail)}
          />
          {all.length === 0 && !error && (
            <p className="plan-checklist__empty">
              {objectives ? "Nothing is being followed." : "Loading…"}
            </p>
          )}
        </>
      )}
    </section>
  );
}
