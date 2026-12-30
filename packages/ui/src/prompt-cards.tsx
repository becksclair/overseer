import type { ConversationCard } from "@overseer/protocol";
import { useId, useRef, useState } from "react";
import { Button } from "./button";

/** A question that can be answered wherever it is shown. */
export type WaitingQuestion = {
  /** Changes when it is asked again, so that it can be answered again. */
  key: string;
  question: CardOf<"question">;
  /** Why it cannot be answered right now. */
  notice?: string | undefined;
  answer: (answers: string[][]) => Promise<void>;
};
/** What the owner has entered in a question, and how sending it goes. */
export type QuestionForm = {
  picked: readonly (readonly string[])[];
  typed: readonly string[];
  isBusy: boolean;
  error: string;
};
export const EMPTY_FORM: QuestionForm = { picked: [], typed: [], isBusy: false, error: "" };
/** The same question may be on the screen twice. */
export const ON_ITS_WAY = "An answer to this is on its way already.";
const NOT_SENT = "The answer could not be sent.";
export const whyNotSent = (failure: unknown) =>
  failure instanceof Error ? failure.message : NOT_SENT;

type CardOf<K extends ConversationCard["kind"]> = Extract<ConversationCard, { kind: K }>["card"];

/** Sends one answer at a time. The card closes with the daemon's next message, not with this. */
function useAnswer(failed: string) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);

  async function run(answer: () => Promise<void>) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await answer();
    } catch (failure) {
      submitting.current = false;
      setBusy(false);
      setError(failure instanceof Error ? failure.message : failed);
    }
  }
  return { busy, error, run };
}

/** Work that asks whether it may go on. */
export function PromptApprovalCard({
  approval,
  respond,
  decided,
}: {
  approval: CardOf<"approval">;
  respond: (decision: "approve" | "deny") => Promise<void>;
  /** What was decided elsewhere. It takes the place of the buttons. */
  decided?: string;
}) {
  const { busy, error, run } = useAnswer("The decision could not be confirmed.");
  return (
    <section className="action-approval-card" aria-label="Approval" aria-live="polite">
      <h2>Approval needed</h2>
      <p className="action-approval-card__verbatim" dir="auto">
        {approval.prompt}
      </p>
      {error && !decided && <p role="alert">{error}</p>}
      {decided ? (
        <p role="status">{decided}</p>
      ) : (
        <div className="action-approval-card__actions">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => void run(() => respond("deny"))}
          >
            Deny
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={busy}
            onClick={() => void run(() => respond("approve"))}
          >
            Allow once
          </Button>
        </div>
      )}
    </section>
  );
}

/** Work that waits for an answer in the owner's own words or from a list. */
export function QuestionCard({
  question: { prompt, questions },
  answer,
  decided,
  kept,
}: Pick<WaitingQuestion, "question" | "answer"> & {
  /**
   * It is a part of an inbox entry, which has a heading and a frame of its own. The inbox keeps the
   * form, as the entry can go away and come back.
   */
  kept?: { form: QuestionForm; change: (next: Partial<QuestionForm>) => void } | undefined;
  /** What was decided elsewhere. It takes the place of the button. */
  decided?: string | undefined;
}) {
  const [ownForm, setOwnForm] = useState(EMPTY_FORM);
  const own = useAnswer(NOT_SENT);
  const inEntry = kept !== undefined;
  const { picked, typed } = kept?.form ?? ownForm;
  const { isBusy: busy, error } = kept?.form ?? { isBusy: own.busy, error: own.error };
  const change =
    kept?.change ??
    ((next: Partial<QuestionForm>) => setOwnForm((before) => ({ ...before, ...next })));
  const Heading = inEntry ? "h4" : "h2";
  const name = useId();

  const answers = questions.map((_, index) => {
    const words = typed[index]?.trim();
    return [...new Set([...(picked[index] ?? []), ...(words ? [words] : [])])];
  });
  const isComplete = answers.every(
    (given, index) => given.length >= (questions[index]!.atLeast ?? 1),
  );
  const replace = <T,>(all: readonly T[], index: number, value: T) =>
    questions.map((_, other) => (other === index ? value : all[other]!));

  return (
    <section
      className={inEntry ? "question-card" : "action-approval-card question-card"}
      aria-label="Question"
      aria-live="polite"
    >
      <Heading dir="auto">{prompt}</Heading>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!isComplete) return;
          if (kept) void answer(answers);
          else void own.run(() => answer(answers));
        }}
      >
        {questions.map(({ header, question, options, multiple, atLeast = 1, custom }, index) => {
          const chosen = picked[index] ?? [];
          return (
            <fieldset key={index} aria-label={question} disabled={busy || decided !== undefined}>
              {/* A single question often is the prompt. */}
              {question !== prompt && <legend dir="auto">{question}</legend>}
              {header && header !== question && header !== prompt && (
                <small dir="auto">{header}</small>
              )}
              {multiple && atLeast > 1 && <small>Choose at least {atLeast}.</small>}
              {options.map(({ label, description }) => (
                <label key={label}>
                  <input
                    type={multiple ? "checkbox" : "radio"}
                    name={`${name}-${index}`}
                    checked={chosen.includes(label)}
                    onChange={({ target }) => {
                      const others = multiple ? chosen.filter((other) => other !== label) : [];
                      change({
                        picked: replace(
                          picked,
                          index,
                          target.checked ? [...others, label] : others,
                        ),
                        // One answer is wanted, so an option takes the place of the words.
                        ...(!multiple && { typed: replace(typed, index, "") }),
                      });
                    }}
                  />
                  <span dir="auto">
                    <strong>{label}</strong>
                    {description && <small>{description}</small>}
                  </span>
                </label>
              ))}
              {(custom !== false || !options.length) && (
                <input
                  type="text"
                  dir="auto"
                  autoComplete="off"
                  aria-label={options.length ? "Other answer" : "Your answer"}
                  placeholder={options.length ? "Other answer" : "Your answer"}
                  value={typed[index] ?? ""}
                  onChange={({ target }) => {
                    change({
                      typed: replace(typed, index, target.value),
                      ...(!multiple && target.value && { picked: replace(picked, index, []) }),
                    });
                  }}
                />
              )}
            </fieldset>
          );
        })}
        {error && !decided && <p role="alert">{error}</p>}
        {decided ? (
          <p role="status">{decided}</p>
        ) : (
          <div className="action-approval-card__actions">
            <Button type="submit" disabled={busy || !isComplete}>
              Send answer
            </Button>
          </div>
        )}
      </form>
    </section>
  );
}
