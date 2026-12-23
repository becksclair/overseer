import type { AnalysisActionClientMessage, AnalysisTurnRecord } from "@overseer/protocol";
import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export type CompanionControls = {
  pending: boolean;
  run: (action: AnalysisActionClientMessage["action"]) => void;
};

/** A finding started from the evidence on screen. The owner edits it before anything is sent. */
export type PinDraft = { turnId: string; label: string; summary: string };

const LABEL_LIMIT = 80;
const SUMMARY_LIMIT = 360;
const fit = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;

const privateInput = {
  autoComplete: "off",
  spellCheck: false,
  autoCorrect: "off",
  autoCapitalize: "off",
} as const;

export function TurnActions({
  turn,
  controls,
  pins,
  simulations,
  pinnedHere = 0,
  draft,
}: {
  turn: AnalysisTurnRecord;
  controls: CompanionControls;
  pins: boolean;
  simulations: boolean;
  pinnedHere?: number;
  draft?: PinDraft | null;
}) {
  const form = useRef<HTMLDetailsElement>(null);
  const labelInput = useRef<HTMLInputElement>(null);
  const sent = useRef<{ label: string; summary: string; pinned: number } | null>(null);
  const [label, setLabel] = useState("");
  const [summary, setSummary] = useState("");
  const [wording, setWording] = useState("");
  const [threshold, setThreshold] = useState("");
  const [selected, setSelected] = useState("");

  useEffect(() => {
    if (!draft || !form.current) return;
    setLabel((current) => current || fit(draft.label, LABEL_LIMIT));
    setSummary((current) => current || fit(draft.summary, SUMMARY_LIMIT));
    form.current.open = true;
    labelInput.current?.focus();
  }, [draft]);

  // Clear the form only when its own finding arrives, and only if nothing was typed since.
  useEffect(() => {
    const pin = sent.current;
    if (!pin || pinnedHere <= pin.pinned) return;
    sent.current = null;
    if (label.trim() !== pin.label || summary.trim() !== pin.summary) return;
    setLabel("");
    setSummary("");
    if (form.current) form.current.open = false;
  }, [pinnedHere, label, summary]);

  const candidates = turn.decisions.filter(
    (d) =>
      d.kind === "intent" &&
      d.decisionId &&
      d.provenance === "observed" &&
      typeof d.confidence === "number",
  );
  const decision = selected ? candidates.find((d) => d.decisionId === selected) : candidates[0];
  const decisionId = decision?.decisionId;
  const percent = Number(threshold);
  return (
    <div className="ac-actions">
      {pins && (
        <details ref={form} className="ac-section">
          <summary>
            <span>Pin a finding</span>
            <ChevronDown size={17} aria-hidden="true" />
          </summary>
          <div className="ac-section__body">
            <p>
              Only pinned findings will be available for recall after exit. Exit &amp; forget clears
              them too.
            </p>
            <label>
              Label
              <input
                ref={labelInput}
                {...privateInput}
                maxLength={LABEL_LIMIT}
                value={label}
                onChange={(event) => setLabel(event.target.value)}
              />
            </label>
            <label>
              Finding
              <textarea
                {...privateInput}
                maxLength={SUMMARY_LIMIT}
                value={summary}
                onChange={(event) => setSummary(event.target.value)}
              />
            </label>
            <button
              className="ac-button"
              type="button"
              disabled={controls.pending || !label.trim() || !summary.trim()}
              onClick={() => {
                const finding = { label: label.trim(), summary: summary.trim() };
                sent.current = { ...finding, pinned: pinnedHere };
                controls.run({ kind: "pin", ...finding });
              }}
            >
              Pin to this call
            </button>
          </div>
        </details>
      )}
      {simulations && (
        <details className="ac-section">
          <summary>
            <span>Compare decisions</span>
            <ChevronDown size={17} aria-hidden="true" />
          </summary>
          <div className="ac-section__body">
            {candidates.length === 0 ? (
              <p>No recorded intent scores for this turn.</p>
            ) : (
              <>
                <p>Read-only. Nothing is executed or changed.</p>
                <label>
                  Recorded decision
                  <select
                    value={decisionId ?? ""}
                    onChange={(event) => setSelected(event.target.value)}
                  >
                    {!decisionId && (
                      <option value="" disabled>
                        Select a recorded decision
                      </option>
                    )}
                    {candidates.map((d) => (
                      <option key={d.decisionId} value={d.decisionId}>
                        {d.kind} · {d.chosen} ({Math.round(d.confidence! * 100)}%)
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Hypothetical threshold (%)
                  <input
                    type="number"
                    min={0}
                    max={100}
                    step="any"
                    inputMode="decimal"
                    autoComplete="off"
                    value={threshold}
                    onChange={(event) => setThreshold(event.target.value)}
                  />
                </label>
                <button
                  className="ac-button"
                  type="button"
                  disabled={
                    controls.pending ||
                    !decisionId ||
                    !threshold ||
                    !Number.isFinite(percent) ||
                    percent < 0 ||
                    percent > 100
                  }
                  onClick={() =>
                    decisionId &&
                    controls.run({ kind: "simulate_policy", decisionId, threshold: percent / 100 })
                  }
                >
                  Simulate with recorded score
                </button>
                {decision?.kind === "intent" && (
                  <>
                    <label>
                      Alternative wording
                      <textarea
                        {...privateInput}
                        value={wording}
                        maxLength={2000}
                        onChange={(event) => setWording(event.target.value)}
                      />
                    </label>
                    <button
                      className="ac-button"
                      type="button"
                      disabled={controls.pending || !decisionId || !wording.trim()}
                      onClick={() =>
                        decisionId &&
                        controls.run({
                          kind: "replay_decision",
                          decisionId,
                          wording: wording.trim(),
                        })
                      }
                    >
                      Get a fresh classifier estimate
                    </button>
                  </>
                )}
              </>
            )}
          </div>
        </details>
      )}
    </div>
  );
}
