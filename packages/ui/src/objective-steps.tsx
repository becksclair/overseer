import type { Objective, ObjectiveStep, ObjectiveStepOp } from "@overseer/protocol";
import { Ban, Circle, CircleCheck, CircleDot, Pencil, Trash2 } from "lucide-react";
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { counted, OUTPUT_NAMES, STEP_STATES, when } from "./objective-words.ts";
import { Learned } from "./objective-learned.tsx";
import { SelectField } from "./select-field.tsx";

const STATE_ICONS = {
  pending: Circle,
  in_progress: CircleDot,
  blocked: Ban,
  done: CircleCheck,
};

const isCorrected = (objective: Objective, step: ObjectiveStep) =>
  objective.evidence.some(({ id, correctedBy }) => correctedBy && step.evidence.includes(id));

/** What helps to understand a step now, and the rest of what is known about it. */
function stepDetails(step: ObjectiveStep, objective: Objective) {
  const shown: ReactNode[] = [];
  const more: ReactNode[] = [];

  for (const other of objective.steps)
    if (step.dependsOn.includes(other.id))
      (step.status !== "done" && other.status !== "done" ? shown : more).push(
        <p key={other.id}>After: {other.text}</p>,
      );
  if (step.notes)
    (step.status === "blocked" ? shown : more).push(
      <p key="notes" className="objectives__notes">
        {step.notes.text}
      </p>,
    );

  const facts = objective.evidence.filter(({ id }) => step.evidence.includes(id));
  // One that turned out wrong matters more than the latest.
  const lead = facts.find(({ correctedBy }) => correctedBy) ?? facts.at(-1);
  for (const fact of facts)
    (fact === lead ? shown : more).push(
      <p key={fact.id} data-wrong={!!fact.correctedBy || undefined}>
        Because: {fact.text}
        {fact.correctedBy && " (corrected since)"}
      </p>,
    );
  for (const output of step.outputs)
    (output === step.outputs.at(-1) ? shown : more).push(
      <p key={output.id}>
        {OUTPUT_NAMES[output.kind]}, {when(output.at)}: <Learned text={output} />
      </p>,
    );
  if (step.isRemoved)
    more.push(
      <p key="removed" className="objectives__removed">
        Part of this was removed
      </p>,
    );
  // Folding a single line away would take as much room as the line.
  return more.length > 1 ? { shown, more } : { shown: [...shown, ...more], more: [] };
}

export type SaveSteps = (ops: ObjectiveStepOp[]) => Promise<boolean>;

/** A newer revision can remove the thing the owner was editing. Keep their words for copying. */
export function UnsavedWords({ text, onDismiss }: { text: string; onDismiss: () => void }) {
  return (
    <div className="objectives__edit">
      <label>
        Your unsaved text
        <textarea readOnly rows={3} value={text} />
      </label>
      <div className="objectives__actions">
        <button type="button" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </div>
  );
}

type StepDraft = Pick<ObjectiveStep, "id" | "text"> & { status?: ObjectiveStep["status"] };

function StepForm({
  step,
  draft,
  onEdit,
  busy,
  onSave,
  onClose,
}: {
  step: ObjectiveStep;
  draft: StepDraft;
  onEdit: (draft: StepDraft) => void;
  busy: boolean;
  onSave: SaveSteps;
  onClose: (isGone?: boolean) => void;
}) {
  const { text, status = step.status } = draft;
  const field = useRef<HTMLTextAreaElement>(null);
  const isFocused = useRef(false);
  const changed = {
    ...(text.trim() !== step.text && { text: text.trim() }),
    ...(status !== step.status && { status }),
  };

  async function send(op: ObjectiveStepOp) {
    if (await onSave([op])) onClose(op.op === "remove");
    // What was typed is still there, to try again.
    else field.current?.focus();
  }

  return (
    <form
      className="objectives__edit"
      aria-label={`Edit step: ${step.text}`}
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        if (busy || !text.trim()) return;
        if (Object.keys(changed).length === 0) onClose();
        else void send({ op: "update", id: step.id, ...changed });
      }}
      onKeyDown={(event) => {
        // The open menu of states takes Escape for itself. It is not inside the form.
        if (event.key === "Escape" && event.currentTarget.contains(event.target as Node)) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <label>
        Step
        <textarea
          ref={(node) => {
            field.current = node;
            if (node && !isFocused.current) node.focus();
            isFocused.current = true;
          }}
          rows={2}
          value={text}
          readOnly={busy}
          onChange={(event) => onEdit({ ...draft, text: event.target.value })}
        />
      </label>
      <div className="objectives__edit-state">
        <span aria-hidden="true">State</span>
        <SelectField
          kind="list"
          value={status}
          disabled={busy}
          label="State"
          options={Object.entries(STEP_STATES).map(([value, label]) => ({
            value,
            label,
            disabled: false,
          }))}
          onSelect={(next) => onEdit({ ...draft, status: next as ObjectiveStep["status"] })}
        />
      </div>
      <div className="objectives__actions">
        <button type="submit" data-primary disabled={busy || !text.trim()}>
          Save
        </button>
        <button type="button" disabled={busy} onClick={() => onClose()}>
          Cancel
        </button>
        <button
          type="button"
          data-danger
          disabled={busy}
          onClick={() => void send({ op: "remove", id: step.id })}
        >
          <Trash2 aria-hidden="true" size={18} /> Delete step
        </button>
      </div>
    </form>
  );
}

/** The steps, to be read. One at a time opens for editing. */
export function ObjectiveSteps({
  objective,
  isLong,
  busy,
  onSave,
}: {
  objective: Objective;
  /** Finished steps start folded away. */
  isLong: boolean;
  busy: boolean;
  /** Without it, the steps cannot be changed. */
  onSave?: SaveSteps;
}) {
  const [draft, setDraft] = useState<StepDraft>();
  const heading = useRef<HTMLHeadingElement>(null);
  const returnTo = useRef<string>(undefined);
  const { steps } = objective;
  if (!steps.length && !draft) return null;
  const lostDraft = draft && (!onSave || !steps.some(({ id }) => id === draft.id));
  const finished = isLong
    ? steps.filter(({ id, status }) => status === "done" && id !== draft?.id)
    : [];
  const corrected = finished.filter((step) => isCorrected(objective, step)).length;

  const rows = (some: readonly ObjectiveStep[]) => (
    <ul className="objectives__steps">
      {some.map((step) => {
        const { id, text, status } = step;
        if (onSave && id === draft?.id)
          return (
            <li key={id}>
              <StepForm
                step={step}
                draft={draft}
                onEdit={setDraft}
                busy={busy}
                onSave={onSave}
                onClose={(isGone) => {
                  if (isGone) heading.current?.focus();
                  else returnTo.current = id;
                  setDraft(undefined);
                }}
              />
            </li>
          );
        const Icon = STATE_ICONS[status];
        const { shown, more } = stepDetails(step, objective);
        return (
          <li key={id} className="objectives__step" data-status={status}>
            <span className="objectives__step-icon" role="img" aria-label={STEP_STATES[status]}>
              <Icon aria-hidden="true" size={20} />
            </span>
            <div className="objectives__step-body">
              <p className="objectives__step-text">
                {text}
                {(status === "in_progress" || status === "blocked") && (
                  <span className="objectives__state" aria-hidden="true">
                    {STEP_STATES[status]}
                  </span>
                )}
              </p>
              {shown}
              {more.length > 0 && (
                <details>
                  <summary aria-label={`${more.length} more details about: ${text}`}>
                    {more.length} more details
                  </summary>
                  {more}
                </details>
              )}
            </div>
            {onSave && !draft && (
              <button
                ref={(node) => {
                  if (!node || returnTo.current !== id) return;
                  returnTo.current = undefined;
                  node.focus();
                  // It may have moved to the finished steps, which are folded away.
                  if (document.activeElement !== node) heading.current?.focus();
                }}
                type="button"
                className="objectives__step-edit"
                aria-label={`Edit step: ${text}`}
                title="Edit step"
                disabled={busy}
                onClick={() => setDraft({ id, text })}
              >
                <Pencil aria-hidden="true" size={16} />
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );

  const others = steps.filter((step) => !finished.includes(step));
  return (
    <section className="objectives__section">
      <h3 ref={heading} tabIndex={-1}>
        Steps
      </h3>
      {lostDraft && <UnsavedWords text={draft.text} onDismiss={() => setDraft(undefined)} />}
      {finished.length > 0 && (
        <details>
          <summary>
            {counted(finished.length, "finished step")}
            {corrected > 0 && `, ${corrected} based on something corrected since`}
          </summary>
          {rows(finished)}
        </details>
      )}
      {others.length > 0 && rows(others)}
    </section>
  );
}
