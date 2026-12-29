import {
  isObjectiveOpen,
  isObjectiveResultCorrected,
  needsOwnerWords,
  type Objective,
  type ObjectiveDetail,
  type ObjectiveEvidence,
  type ObjectiveOrigin,
  type ObjectiveResult,
  type ObjectiveUpdate,
} from "@overseer/protocol";
import { CirclePause, CirclePlay, Flag, Hand, TriangleAlert } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { Learned } from "./objective-learned.tsx";
import { ObjectiveSteps, UnsavedWords } from "./objective-steps.tsx";
import {
  amountText,
  counted,
  everyText,
  MERGED,
  nextCheckText,
  RESULT_CORRECTED,
  sourcesText,
  stateText,
  when,
} from "./objective-words.ts";
import type { ObjectivesPanelApi } from "./objectives-api.ts";

/** From this many steps and facts on, what is finished or in the background starts folded away. */
const LONG_PAGE = 9;

const Section = ({ title, children }: { title: ReactNode; children: ReactNode }) => (
  <section className="objectives__section">
    <h3>{title}</h3>
    {children}
  </section>
);

/** What only the owner can settle, so it comes before everything else. */
function NeedsYou({
  objective,
  busy,
  onGoOn,
  onShowMessage,
}: {
  objective: Objective;
  busy: boolean;
  onShowMessage?: () => void;
  /** Without it, going on is no answer. */
  onGoOn?: () => void;
}) {
  const { isPaused, isUnconfirmed, waitingFor } = objective;
  const answer = needsOwnerWords(objective) && "It still needs your answer: ";
  return (
    <section className="objectives__needs-you" data-paused={isPaused}>
      <h3>
        {isPaused ? (
          <CirclePause aria-hidden="true" size={20} />
        ) : (
          <Hand aria-hidden="true" size={20} />
        )}
        {isPaused ? "Paused" : "Needs you"}
      </h3>
      {isPaused && <p>Nothing happens until you let it go on.</p>}
      {isUnconfirmed && answer && <p>Something behind this plan was removed. Should it go on?</p>}
      {waitingFor && (
        <p>
          {isPaused && waitingFor.kind !== "owner" && "Before that it was waiting: "}
          {(isPaused || isUnconfirmed) && answer}
          <Learned text={waitingFor} />
        </p>
      )}
      {onGoOn ? (
        <div className="objectives__actions">
          <button type="button" data-primary disabled={busy} onClick={onGoOn}>
            <CirclePlay aria-hidden="true" size={18} /> Go on
          </button>
        </div>
      ) : onShowMessage ? (
        <div className="objectives__actions">
          <button type="button" disabled={busy} onClick={onShowMessage}>
            Show in chat
          </button>
        </div>
      ) : (
        <p>Please answer in the chat.</p>
      )}
    </section>
  );
}

/** The last check comes first if it failed, so that nobody takes it for a "no". */
function Next({ objective }: { objective: Objective }) {
  const { isPaused, waitingFor, nextWakeAt, every, until, lastCheck, failedChecks = 0 } = objective;
  const isFailed = lastCheck?.outcome === "failed";
  const plan = [every && everyText(every), until && `Ends ${when(until)}`].filter(Boolean);
  return (
    <Section title="What happens next">
      {lastCheck && isFailed && (
        <p className="objectives__failed">
          <TriangleAlert aria-hidden="true" size={18} />
          <span>
            Last check failed {when(lastCheck.at)}: <Learned text={lastCheck} />
            {failedChecks > 1 && ` (${failedChecks} times in a row)`}
          </span>
        </p>
      )}
      {waitingFor && waitingFor.kind !== "owner" && !isPaused && (
        <p>
          {stateText(objective)}: <Learned text={waitingFor} />
        </p>
      )}
      {nextWakeAt ? (
        <p>
          <strong>{nextCheckText(nextWakeAt)}</strong>
        </p>
      ) : (
        <p>
          {isPaused
            ? "No check until you let it go on"
            : waitingFor?.kind === "owner"
              ? "No check until this is settled"
              : "No check is planned"}
        </p>
      )}
      {plan.length > 0 && <p className="objectives__quiet">{plan.join(" · ")}</p>}
      {lastCheck && !isFailed && (
        <p className="objectives__quiet">
          Last check {when(lastCheck.at)}: <Learned text={lastCheck} />
        </p>
      )}
    </Section>
  );
}

const Origin = ({ origin }: { origin: ObjectiveOrigin | null }) => (
  <Section title="How it started">
    {origin ? (
      <blockquote className="objectives__origin">
        <p>{origin.text}</p>
        <footer>
          You {origin.isSpoken ? "said" : "wrote"} this · {when(origin.at)}
        </footer>
      </blockquote>
    ) : (
      <p className="objectives__removed">What started this was removed</p>
    )}
  </Section>
);

function BasedOn({
  evidence,
  isLong,
}: {
  evidence: readonly ObjectiveEvidence[];
  isLong: boolean;
}) {
  const corrected = evidence.filter(({ correctedBy }) => correctedBy).length;
  const list = (
    <ul className="objectives__evidence">
      {evidence.map((fact) => {
        const right = evidence.find(({ id }) => id === fact.correctedBy);
        return (
          <li key={fact.id} data-wrong={!!fact.correctedBy || undefined}>
            <span className="objectives__fact">{fact.text}</span>
            {fact.correctedBy && (
              <span>{right ? `Corrected: ${right.text}` : "This turned out wrong"}</span>
            )}
            <span className="objectives__quiet">
              {sourcesText(fact)} · <time dateTime={fact.at}>{when(fact.at)}</time>
            </span>
          </li>
        );
      })}
    </ul>
  );
  return (
    <Section title="Based on">
      {isLong ? (
        <details>
          <summary>
            {counted(evidence.length, "fact")}
            {corrected > 0 && `, ${corrected} corrected since`}
          </summary>
          {list}
        </details>
      ) : (
        list
      )}
    </Section>
  );
}

function EndForm({
  isOpen,
  busy,
  onEnd,
  onCancel,
}: {
  busy: boolean;
  isOpen: boolean;
  onEnd: (state: "done" | "stopped", text: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState("");
  if (!isOpen) return <UnsavedWords text={text} onDismiss={onCancel} />;
  const result = text.trim();
  return (
    <form
      className="objectives__edit"
      aria-label="End this objective"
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
        <button type="submit" data-primary disabled={busy || !result}>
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

/** One objective: what it is, how far it is, what happens next and what it needs from the owner. */
export function ObjectiveView({
  detail: { objective, origin },
  busy,
  api,
  onChange,
  onShowMessage,
}: {
  onShowMessage?: () => void;
  detail: ObjectiveDetail;
  busy: boolean;
  api: ObjectivesPanelApi;
  /** Whether the change was made. */
  onChange: (action: () => Promise<ObjectiveResult>) => Promise<boolean>;
}) {
  const [isEnding, setIsEnding] = useState(false);
  const { id, revision: expectedRevision, waitingFor, limits, steps, evidence } = objective;
  const { latest, result, endedAt } = objective;
  const isOpen = isObjectiveOpen(objective);
  const needsOwner = isOpen && (objective.isPaused || waitingFor?.kind === "owner");
  /** A question waits for the owner's words. A pause or a plan to confirm on top of it does not. */
  const isHeld = objective.isPaused || objective.isUnconfirmed;
  const canGoOn = needsOwner && (isHeld || !needsOwnerWords(objective));
  const isLong = steps.length + evidence.length >= LONG_PAGE;
  const done = steps.filter(({ status }) => status === "done").length;
  const update = (changes: Omit<ObjectiveUpdate, "expectedRevision">) =>
    onChange(() => api.update(id, { expectedRevision, ...changes }));

  return (
    <article className="objectives__detail">
      <header>
        <h2 tabIndex={-1}>{objective.title}</h2>
        <p className="objectives__goal">{objective.goal}</p>
        <p
          className="objectives__state"
          data-state={objective.isPaused ? "paused" : objective.state}
        >
          {stateText(objective)}
          {steps.length > 0 && ` · ${done} of ${counted(steps.length, "step")} done`}
          {endedAt && ` · Ended ${when(endedAt)}`}
        </p>
      </header>

      {needsOwner && (
        <NeedsYou
          objective={objective}
          busy={busy}
          onShowMessage={onShowMessage}
          onGoOn={canGoOn ? () => void update({ next: { kind: "wake" } }) : undefined}
        />
      )}
      {isOpen && <Next objective={objective} />}
      {result && (
        <Section title="Result">
          <p>
            <Learned text={result} />
          </p>
          {isObjectiveResultCorrected(objective) && (
            <p className="objectives__quiet">{RESULT_CORRECTED}</p>
          )}
        </Section>
      )}
      {objective.mergedInto && (
        <Section title="Result">
          <p>{MERGED}</p>
        </Section>
      )}
      {latest && (
        <Section title={`Latest · ${when(latest.at)}`}>
          <p>
            <Learned text={latest} />
          </p>
        </Section>
      )}
      <ObjectiveSteps
        objective={objective}
        isLong={isLong}
        busy={busy}
        onSave={isOpen ? (ops) => update({ steps: ops }) : undefined}
      />
      {limits.length > 0 && (
        <Section title="Your limits">
          <ul className="objectives__limits">
            {limits.map((limit) => {
              const terms = limit.grant ?? limit.previousGrant;
              const spend = limit.spend ?? terms?.spend;
              const condition = terms?.condition ?? limit.purchase?.condition;
              return (
                <li key={limit.id}>
                  {limit.text}
                  {condition && <div className="objectives__quiet">{condition}</div>}
                  {terms && (
                    <div className="objectives__quiet">
                      {limit.previousGrant && <strong>Past agreement · </strong>}
                      {terms.actions.join(", ")}
                      {terms.contacts.map((contact, index) => {
                        if ("role" in contact) return <div key={index}>{contact.role}</div>;
                        const target = contact.destination;
                        const address =
                          target.kind === "phone"
                            ? target.number
                            : target.kind === "whatsapp"
                              ? target.chatId
                              : target.origin;
                        return (
                          <div key={index}>
                            {contact.name} · {address}
                          </div>
                        );
                      })}
                      {terms.sharing && <div>Sharing · {terms.sharing}</div>}
                      {terms.expires && <div>Until {new Date(terms.expires).toLocaleString()}</div>}
                    </div>
                  )}
                  {spend && (
                    <span className="objectives__quiet">
                      {" "}
                      · {limit.previousGrant ? "Limit was" : "Spends at most"} {amountText(spend)}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </Section>
      )}
      <Origin origin={origin} />
      {evidence.length > 0 && <BasedOn evidence={evidence} isLong={isLong} />}

      {isEnding && (
        <EndForm
          isOpen={isOpen}
          busy={busy}
          onCancel={() => setIsEnding(false)}
          onEnd={async (state, text) => {
            if (await onChange(() => api.end(id, { expectedRevision, state, result: { text } })))
              setIsEnding(false);
          }}
        />
      )}
      {isOpen && !isEnding && (
        <div className="objectives__actions">
          {!canGoOn && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void onChange(() => api.pause(id, { expectedRevision }))}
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
