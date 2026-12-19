import type { AnalysisActionClientMessage, AnalysisTurnRecord } from "@overseer/protocol";
import { useState } from "react";

export type CompanionControls = {
  pending: boolean;
  run: (action: AnalysisActionClientMessage["action"]) => void;
};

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
}: {
  turn: AnalysisTurnRecord;
  controls: CompanionControls;
  pins: boolean;
  simulations: boolean;
}) {
  const [label, setLabel] = useState("");
  const [summary, setSummary] = useState("");
  const [wording, setWording] = useState("");
  const [threshold, setThreshold] = useState("");
  const [selected, setSelected] = useState("");
  const candidates = turn.decisions.filter(
    (d) => d.decisionId && d.provenance === "observed" && typeof d.confidence === "number",
  );
  const decision = selected
    ? candidates.find((d) => d.decisionId === selected)
    : (candidates.find((d) => d.kind === "intent") ?? candidates[0]);
  const decisionId = decision?.decisionId;
  const percent = Number(threshold);
  return (
    <div className="ac-actions">
      {pins && (
        <details className="ac-section">
          <summary>Pin a finding</summary>
          <p>
            Only pinned findings will be available for recall after exit. Exit &amp; forget clears
            them too.
          </p>
          <label>
            Label
            <input
              {...privateInput}
              maxLength={80}
              value={label}
              onChange={(event) => setLabel(event.target.value)}
            />
          </label>
          <label>
            Finding
            <textarea
              {...privateInput}
              maxLength={360}
              value={summary}
              onChange={(event) => setSummary(event.target.value)}
            />
          </label>
          <button
            className="ac-pin-jump"
            type="button"
            disabled={controls.pending || !label.trim() || !summary.trim()}
            onClick={() =>
              controls.run({ kind: "pin", label: label.trim(), summary: summary.trim() })
            }
          >
            Pin to this call
          </button>
        </details>
      )}
      {simulations && (
        <details className="ac-section">
          <summary>Compare decisions</summary>
          {candidates.length === 0 ? (
            <p>No recorded scores for this turn.</p>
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
                className="ac-pin-jump"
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
                    className="ac-pin-jump"
                    type="button"
                    disabled={controls.pending || !decisionId || !wording.trim()}
                    onClick={() =>
                      decisionId &&
                      controls.run({ kind: "replay_decision", decisionId, wording: wording.trim() })
                    }
                  >
                    Get a fresh classifier estimate
                  </button>
                </>
              )}
            </>
          )}
        </details>
      )}
    </div>
  );
}
