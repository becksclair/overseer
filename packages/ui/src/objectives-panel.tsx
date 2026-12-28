import {
  isObjectiveOpen,
  type ObjectiveDetail,
  type ObjectiveResult,
  type ObjectiveSummary,
} from "@overseer/protocol";
import { ArrowLeft, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ObjectiveView } from "./objective-detail.tsx";
import type { ObjectivesPanelApi } from "./objectives-api.ts";
import { MERGED, nextCheckText, RESULT_CORRECTED, stateText, when } from "./objective-words.ts";

const messageOf = (failure: unknown, otherwise: string) =>
  failure instanceof Error ? failure.message : otherwise;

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
    <section className="objectives__section">
      <h3>{title}</h3>
      <ul className="objectives__list">
        {objectives.map((objective) => {
          const { id, latest, progress, waitingFor, lastCheck, nextWakeAt, endedAt } = objective;
          return (
            <li key={id}>
              <button
                type="button"
                className="objectives__row"
                data-id={id}
                onClick={() => onOpen(id)}
              >
                <span className="objectives__row-head">
                  <strong>{objective.title}</strong>
                  <span
                    className="objectives__state"
                    data-state={objective.isPaused ? "paused" : objective.state}
                    data-needs-you={
                      (waitingFor?.kind === "owner" && !objective.isPaused) || undefined
                    }
                  >
                    {stateText(objective)}
                  </span>
                </span>
                {waitingFor && (
                  <span>
                    {objective.isPaused &&
                      waitingFor.kind !== "owner" &&
                      "Before that it was waiting: "}
                    {waitingFor.text}
                  </span>
                )}
                {objective.isResultCorrected && <span>{RESULT_CORRECTED}</span>}
                {objective.mergedInto && <span>{MERGED}</span>}
                {latest && <span className="objectives__latest">{latest}</span>}
                <span className="objectives__meta">
                  {progress.total > 0 && (
                    <span>
                      {progress.done} of {progress.total} steps
                    </span>
                  )}
                  {lastCheck?.outcome === "failed" && !endedAt && (
                    <span className="objectives__failed">Last check failed</span>
                  )}
                  {nextWakeAt && <span>{nextCheckText(nextWakeAt)}</span>}
                  {endedAt && <span>Ended {when(endedAt)}</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** The lasting work that Kate follows: a list, and one objective with why it exists and what it knows. */
export function ObjectivesPanel({
  api,
  initialObjectives,
  initialDetail,
  initialId,
  onClose,
  showMessage,
}: {
  initialId?: string;
  onClose?: () => void;
  showMessage?: (id: string, eventId?: string) => Promise<"gone" | "unreachable" | (() => void)>;
  api: ObjectivesPanelApi;
  initialObjectives?: readonly ObjectiveSummary[];
  initialDetail?: ObjectiveDetail;
}) {
  const [loaded, setLoaded] = useState<readonly ObjectiveSummary[]>();
  const objectives = initialObjectives ?? loaded;
  const [detail, setDetail] = useState(initialDetail);
  const dialog = useRef<HTMLDialogElement>(null);
  const previousId = useRef<string>(undefined);
  const detailId = detail?.objective.id;
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    node.showModal();
    const back = () =>
      node.dispatchEvent(new Event("cancel", { cancelable: true })) && node.close();
    window.addEventListener("overseer-objectives-back", back);
    return () => {
      window.removeEventListener("overseer-objectives-back", back);
      node.close();
    };
  }, []);
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    const target = detailId
      ? node.querySelector<HTMLElement>("article h2")
      : Array.from(node.querySelectorAll<HTMLButtonElement>(".objectives__row")).find(
          (row) => row.dataset.id === previousId.current,
        );
    if (target) {
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest" });
    }
    previousId.current = detailId;
  }, [detailId]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  /** Days are named from today, and the page can stay open for longer. */
  const [, setMinute] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setMinute((minute) => minute + 1), 60_000);
    return () => clearInterval(timer);
  }, []);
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
    load(api.list(), setLoaded);
  };
  useEffect(() => {
    if (initialId) load(api.read(initialId), setDetail);
    else if (!initialObjectives && !initialDetail) showList();
    return () => {
      shown.current++;
    };
  }, [api]);

  useEffect(() => {
    if (!initialObjectives || !detail) return;
    const latest = initialObjectives.find((item) => item.id === detail.objective.id);
    if (!latest) {
      shown.current++;
      setDetail(undefined);
      setNotice("This objective is no longer available.");
      return;
    }
    // A draft keeps the revision it was written against. A save will report any conflict.
    if (
      latest.updatedAt === detail.objective.updatedAt ||
      busy ||
      dialog.current?.querySelector("form")
    )
      return;
    let active = true;
    const mine = shown.current;
    void api.read(detail.objective.id).then(
      (next) => {
        if (
          active &&
          mine === shown.current &&
          !dialog.current?.querySelector("form") &&
          next.objective.revision > detail.objective.revision
        )
          setDetail(next);
      },
      () => {
        /* The next list refresh tries again. */
      },
    );
    return () => {
      active = false;
    };
  }, [initialObjectives, detail, busy]);

  async function goToMessage() {
    if (!showMessage || !detail) return;
    const mine = shown.current;
    setBusy(true);
    try {
      const result = await showMessage(detail.objective.id, detail.objective.waitingFor?.eventId);
      if (mine !== shown.current) return;
      if (typeof result === "function") {
        dialog.current?.close();
        result();
      } else
        setNotice(
          result === "gone"
            ? "This message is no longer in the conversation."
            : "Could not load the message. Try again when connected.",
        );
    } finally {
      setBusy(false);
    }
  }

  /** Whether it was made and is what the screen shows. */
  async function change(action: () => Promise<ObjectiveResult>): Promise<boolean> {
    const mine = shown.current;
    setBusy(true);
    setNotice("");
    setError("");
    try {
      const result = await action();
      if (mine !== shown.current) return false;
      const objective = result.ok
        ? result.objective
        : "current" in result
          ? result.current
          : undefined;
      if (objective)
        setDetail((before) => ({
          objective,
          origin: objective.origin && (before?.origin ?? null),
        }));
      if (result.ok) return true;
      if (result.reason === "conflict")
        setNotice(
          "This was changed in the meantime. You see it as it is now, so please check and try again.",
        );
      else setError("message" in result ? result.message : "This can no longer be changed.");
    } catch (failure) {
      if (mine === shown.current) setError(messageOf(failure, "Unable to change the objective."));
    } finally {
      setBusy(false);
    }
    return false;
  }

  const all = objectives ?? [];
  const content = (
    <section className="objectives" aria-label="Objectives">
      <div className="objectives__heading">
        {detail ? (
          <button type="button" className="objectives__back" onClick={showList}>
            <ArrowLeft aria-hidden="true" size={18} /> All objectives
          </button>
        ) : (
          <h2>Objectives</h2>
        )}
        {onClose && (
          <button
            type="button"
            className="objectives__close"
            aria-label="Close objectives"
            onClick={() => dialog.current?.close()}
          >
            <X size={20} aria-hidden="true" />
          </button>
        )}
      </div>
      {notice && (
        <p className="plan-checklist__notice objectives__message" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="plan-checklist__notice objectives__message" role="alert">
          {error}
        </p>
      )}
      {detail ? (
        <ObjectiveView
          key={detail.objective.id}
          detail={detail}
          busy={busy}
          api={api}
          onShowMessage={showMessage ? goToMessage : undefined}
          onChange={change}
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
  if (!onClose) return content;
  return (
    <dialog
      ref={dialog}
      className="objectives-dialog"
      aria-label="Objectives"
      onClose={onClose}
      onCancel={(event) => {
        if (detail) {
          event.preventDefault();
          showList();
        }
      }}
    >
      {content}
    </dialog>
  );
}
