import type { ConversationCard, VoiceLocale } from "@overseer/protocol";
import { useId, useRef, useState } from "react";
import { Button } from "./button";
import { cardTexts } from "./card-texts.ts";

/** A question that can be answered wherever it is shown. */
export type WaitingQuestion = {
  /** Changes when it is asked again, so that it can be answered again. */
  key: string;
  question: CardOf<"question">;
  /** Of the persona that asks. */
  language?: VoiceLocale | undefined;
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
export const whyNotSent = (failure: unknown, language?: VoiceLocale) =>
  failure instanceof Error ? failure.message : cardTexts(language).notSent;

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
  language,
}: {
  approval: CardOf<"approval">;
  respond: (decision: "approve" | "deny") => Promise<void>;
  /** What was decided elsewhere. It takes the place of the buttons. */
  decided?: string;
  /** Of the persona that asks. */
  language?: VoiceLocale | undefined;
}) {
  const texts = cardTexts(language);
  const { busy, error, run } = useAnswer(texts.unconfirmed);
  return (
    <section className="action-approval-card" aria-label={texts.approval} aria-live="polite">
      <h2>{texts.approvalNeeded}</h2>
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
            {texts.buttons.deny}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={busy}
            onClick={() => void run(() => respond("approve"))}
          >
            {texts.buttons.approve}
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
  language,
}: Pick<WaitingQuestion, "question" | "answer" | "language"> & {
  /**
   * It is a part of an inbox entry, which has a heading and a frame of its own. The inbox keeps the
   * form, as the entry can go away and come back.
   */
  kept?: { form: QuestionForm; change: (next: Partial<QuestionForm>) => void } | undefined;
  /** What was decided elsewhere. It takes the place of the button. */
  decided?: string | undefined;
}) {
  const [ownForm, setOwnForm] = useState(EMPTY_FORM);
  const texts = cardTexts(language);
  const own = useAnswer(texts.notSent);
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
      aria-label={texts.question}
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
              {multiple && atLeast > 1 && <small>{texts.chooseAtLeast(atLeast)}</small>}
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
                  aria-label={options.length ? texts.otherAnswer : texts.yourAnswer}
                  placeholder={options.length ? texts.otherAnswer : texts.yourAnswer}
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
              {texts.sendAnswer}
            </Button>
          </div>
        )}
      </form>
    </section>
  );
}
