import type {
  AnalysisCompanionControlMessage,
  AnalysisCompanionLiveSnapshot,
  AnalysisPinView,
  AnalysisSelfQueryTiming,
  AnalysisTurnSummary,
} from "@overseer/protocol";
import {
  ChevronDown,
  Database,
  Lock,
  LogOut,
  MessageSquare,
  Mic,
  MicOff,
  MonitorUp,
  PhoneOff,
  Pin,
  PinOff,
  Scan,
  ScanEye,
  Video,
  VideoOff,
  X,
} from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { CompanionControls } from "./analysis-actions.tsx";
import {
  UNKNOWN,
  clampPercent,
  formatDurationMs,
  formatFrameAge,
  formatPercent,
  plainName,
  splitDuration,
  splitFrameAge,
  turnLabel,
  turnOutcome,
} from "./analysis-evidence.tsx";
import { PinItem } from "./analysis-inspector.tsx";

export type AnalysisCallIdentity = {
  personaId: string;
  name: string;
  /** The voice model or connection, as the call already names it. */
  detail?: string;
};

/** What the host knows about the running call. A part left out is not offered in the console. */
export type AnalysisCallState = {
  identity?: AnalysisCallIdentity;
  /** Clock and cost as the call header shows them. The spoken forms are used without these. */
  elapsed?: string;
  cost?: string;
  microphone?: { muted: boolean; disabled?: boolean };
  camera?: { active: boolean; disabled?: boolean };
  screen?: { active: boolean; disabled?: boolean };
  end?: { disabled?: boolean };
  /** Something in the call that needs the owner, such as an approval behind the console. */
  attention?: string;
};
export type AnalysisCallAction = "microphone" | "camera" | "screen" | "end" | "attention";

export type AnalysisLayout = "wide" | "portrait" | "phone";

const STALE_FRAME_MS = 3_000;

/** The caller's portrait or orb inside an instrument ring. */
export function Dial({
  identity,
  epoch,
  bare = false,
}: {
  identity: AnalysisCallIdentity;
  epoch: number;
  bare?: boolean;
}) {
  const path = useId();
  return (
    <span className={bare ? "ac-dial ac-dial--bare" : "ac-dial"} aria-hidden="true">
      <span className="ac-dial__face" data-persona={identity.personaId || undefined} />
      <svg className="ac-dial__ring" viewBox="0 0 124 124">
        <circle cx="62" cy="62" r="59" />
        <circle cx="62" cy="62" r="47" />
        <circle className="ac-dial__ticks" cx="62" cy="62" r="53" />
        <path className="ac-dial__arc" d="M66 3.2A59 59 0 0 1 121 62M61 121A59 59 0 0 1 17 100" />
        <path className="ac-dial__mark" d="M55 0H69L62 10Z" />
        <circle className="ac-dial__dot" cx="121" cy="62" r="2" />
        {!bare && (
          <>
            <path id={path} className="ac-dial__label" d="M11 75A53 53 0 0 1 47 11" />
            <text>
              <textPath href={`#${path}`} startOffset="4%">
                {identity.name.toUpperCase()} / {String(epoch).padStart(2, "0")}
              </textPath>
            </text>
          </>
        )}
      </svg>
    </span>
  );
}

export function TopBar({
  phone,
  voiceSynced,
  epoch,
  revision,
  headingId,
  attention,
  onAttention,
  onReview,
  onCollapse,
}: {
  phone: boolean;
  voiceSynced: boolean;
  epoch: number;
  revision: number;
  headingId: string;
  attention?: string;
  onAttention: () => void;
  onReview?: () => void;
  onCollapse: () => void;
}) {
  const exit = onReview && (
    <button type="button" className="ac-exit" aria-label="Review &amp; exit" onClick={onReview}>
      <span>{phone ? "Exit" : "Review & exit"}</span>
      <LogOut size={20} strokeWidth={1.75} aria-hidden="true" />
    </button>
  );
  return (
    <header className="ac-bar">
      <div className="ac-bar__side">
        {phone ? (
          exit
        ) : (
          <span className="ac-brand">
            <ScanEye size={24} strokeWidth={1.75} aria-hidden="true" />
            Overseer
          </span>
        )}
      </div>
      <h2 id={headingId} className="ac-bar__title" title={`Session ${epoch}, update ${revision}`}>
        <Scan size={phone ? 21 : 17} strokeWidth={1.9} aria-hidden="true" />
        Analysis{!phone && " mode"}
      </h2>
      <div className="ac-bar__side ac-bar__side--end">
        {voiceSynced && !phone && <span className="ac-eyebrow">Voice synced</span>}
        {attention && (
          <button type="button" className="ac-button ac-attention" onClick={onAttention}>
            {attention}
          </button>
        )}
        {!phone && exit}
        <button
          type="button"
          className="ac-icon-button"
          aria-label="Collapse diagnostic console"
          title="Back to the call (Esc)"
          onClick={onCollapse}
        >
          <ChevronDown size={22} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}

function StageBar({ timing }: { timing: AnalysisSelfQueryTiming }) {
  return (
    <span className="ac-stages" aria-hidden="true">
      {timing.stages.map((stage, index) => (
        <span
          key={`${stage.stage}-${index}`}
          data-stage={index % 4}
          style={{ flexGrow: Math.max(1, stage.durationMs) }}
        />
      ))}
    </span>
  );
}

function Metric({
  id,
  label,
  value,
  unit,
  words = false,
  tone,
  children,
}: {
  id: string;
  label: string;
  value: string;
  unit?: string;
  /** A phrase rather than a figure, which needs a size that fits it. */
  words?: boolean;
  tone?: "warn";
  children: ReactNode;
}) {
  return (
    <div className="ac-metric" data-metric={id} data-tone={tone}>
      <dt className="ac-eyebrow">{label}</dt>
      <dd>
        <span className="ac-metric__value" data-words={words || undefined}>
          {value}
          {unit && <small>{unit}</small>}
        </span>
        <span className="ac-metric__note">{children}</span>
      </dd>
    </div>
  );
}

const DESKTOP_ACCESS: Record<string, string> = {
  on: "Full access",
  read: "Read only",
  off: "Off",
};
const desktopAccess = (mode: string) => DESKTOP_ACCESS[mode] ?? plainName(mode);

const frameIsStale = (live: AnalysisCompanionLiveSnapshot) =>
  live.latestFrameAgeMs !== null && live.latestFrameAgeMs > STALE_FRAME_MS;

export function Telemetry({
  live,
  identity,
  epoch,
  call,
}: {
  live: AnalysisCompanionLiveSnapshot;
  identity: AnalysisCallIdentity;
  epoch: number;
  call: AnalysisCallState;
}) {
  const elapsed = call.elapsed ?? live.callDurationFormatted ?? UNKNOWN;
  const cost = call.cost ?? live.callCostFormatted;
  const state = live.standby ? "Standby" : "Live";
  const frame = splitFrameAge(live.latestFrameAgeMs);
  const stale = frameIsStale(live);
  const query = splitDuration(live.latestQueryTiming?.totalMs);
  const usage = live.liveContextUsageRatio;
  return (
    <div className="ac-stats">
      <div className="ac-identity" data-standby={live.standby || undefined}>
        <Dial identity={identity} epoch={epoch} />
        <div className="ac-identity__text">
          <p className="ac-identity__name">{identity.name}</p>
          {identity.detail && <p className="ac-identity__detail">{identity.detail}</p>}
          <p className="ac-identity__register ac-eyebrow">
            {live.standby ? "Standby" : (live.register ?? "Live")}
          </p>
        </div>
      </div>
      <dl className="ac-metrics" aria-label="Call telemetry">
        <Metric id="call" label="Call time" value={elapsed} words={!call.elapsed}>
          {cost ? (
            <span className="ac-call-note" title={`${cost} · ${state}`}>
              <span>{cost}</span>
              <span> · {state}</span>
            </span>
          ) : (
            state
          )}
        </Metric>
        <Metric
          id="context"
          label="Context"
          value={usage === null ? UNKNOWN : formatPercent(usage).slice(0, -1)}
          words={usage === null}
          unit={usage === null ? undefined : "%"}
          tone={usage !== null && usage >= 0.7 ? "warn" : undefined}
        >
          {usage === null ? (
            "Not measured"
          ) : (
            <span className="ac-ticks" aria-hidden="true">
              <span style={{ width: `${clampPercent(usage)}%` }} />
            </span>
          )}
        </Metric>
        <Metric id="desktop" label="Desktop" value={desktopAccess(live.desktopAccessMode)} words>
          {live.boundToolCount} {live.boundToolCount === 1 ? "tool" : "tools"}
          {live.activeTaskCount > 0 &&
            ` · ${live.activeTaskCount} ${live.activeTaskCount === 1 ? "task" : "tasks"}`}
        </Metric>
        <Metric
          id="visual"
          label={live.videoSource === "none" ? "Visual input" : plainName(live.videoSource)}
          value={frame?.[0] ?? (live.videoSource === "none" ? "Off" : "No frame")}
          words={!frame}
          unit={frame?.[1]}
          tone={stale ? "warn" : undefined}
        >
          {frame ? (stale ? "Stale frame" : "Latest frame") : "No video"}
        </Metric>
        <Metric
          id="query"
          label="Analysis query"
          value={query?.[0] ?? "None yet"}
          words={!query}
          unit={query?.[1]}
        >
          {live.latestQueryTiming?.stages.length ? (
            <StageBar timing={live.latestQueryTiming} />
          ) : query ? (
            "Stages not recorded"
          ) : (
            "Ask about a turn"
          )}
        </Metric>
      </dl>
    </div>
  );
}

function turnState(turn: AnalysisTurnSummary) {
  const outcome = turnOutcome(turn);
  if (turn.hasDeniedTool) return { ...turnOutcome({ status: "failed" }), label: "Gate denied" };
  if (outcome.tone !== "ok" || turn.status === "in_progress") return outcome;
  return {
    ...outcome,
    label: turn.route ? plainName(turn.route) : outcome.label,
    icon: turn.route === "memory_lookup" ? Database : MessageSquare,
    tone: "skip" as const,
  };
}

export function TurnList({
  turns,
  selectedTurnId,
  selectionSource,
  detailed = false,
  onSelect,
}: {
  turns: readonly AnalysisTurnSummary[];
  selectedTurnId: string | null;
  selectionSource?: AnalysisCompanionControlMessage["selectionSource"];
  detailed?: boolean;
  onSelect: (turnId: string) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = list.current;
    const option = box?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!box || !option) return;
    // Only this list may scroll. scrollIntoView would move the console around it as well.
    const outer = box.getBoundingClientRect();
    const inner = option.getBoundingClientRect();
    if (inner.left < outer.left) box.scrollLeft += inner.left - outer.left - 14;
    else if (inner.right > outer.right) box.scrollLeft += inner.right - outer.right + 14;
    if (inner.top < outer.top) box.scrollTop += inner.top - outer.top;
    else if (inner.bottom > outer.bottom) box.scrollTop += inner.bottom - outer.bottom;
    if (box.contains(document.activeElement)) option.focus({ preventScroll: true });
  }, [selectedTurnId, turns.length]);

  if (!turns.length)
    return (
      <div className="ac-empty">
        <p className="ac-empty__title">No recorded turns yet</p>
        <p>Turns appear here as the conversation is captured.</p>
      </div>
    );
  const focusable = turns.some(({ turnId }) => turnId === selectedTurnId)
    ? selectedTurnId
    : turns[0]!.turnId;
  return (
    <div
      ref={list}
      className="ac-turns"
      role="listbox"
      aria-label="Session turns"
      data-detailed={detailed || undefined}
    >
      {turns.map((turn) => {
        const selected = turn.turnId === selectedTurnId;
        const highlighted = selected && selectionSource === "assistant";
        const state = turnState(turn);
        const Icon = state.icon;
        const tools = turn.toolCount ?? 0;
        const score =
          typeof turn.decisionConfidence === "number"
            ? formatPercent(turn.decisionConfidence)
            : null;
        const more = [
          score ? `${score} confidence` : "No score",
          typeof turn.durationMs === "number" && formatDurationMs(turn.durationMs),
          tools > 0 && `${tools} ${tools === 1 ? "tool" : "tools"}`,
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <button
            key={turn.turnId}
            type="button"
            role="option"
            aria-selected={selected}
            tabIndex={turn.turnId === focusable ? 0 : -1}
            className="ac-turn"
            data-assistant-highlighted={highlighted || undefined}
            title={`${turn.heardExcerpt}\n${more}`}
            onClick={() => onSelect(turn.turnId)}
          >
            <span className="ac-split ac-mono ac-turn__when">
              <span>{turnLabel(turn.turnSeq)}</span>
              <time>{turn.localTime}</time>
            </span>
            <span className="ac-turn__words" dir="auto">
              {turn.heardExcerpt || "No transcript"}
            </span>
            <span className="ac-turn__state" data-tone={state.tone}>
              <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
              {state.label}
              {score && (
                <span className="ac-mono ac-turn__score" aria-hidden="true">
                  {score}
                </span>
              )}
            </span>
            <span className="ac-turn__more ac-mono">{more}</span>
            {highlighted && <span className="ac-turn__voice">Highlighted by voice</span>}
          </button>
        );
      })}
    </div>
  );
}

function Gauge({ label, tag, children }: { label: string; tag?: string; children: ReactNode }) {
  return (
    <section className="ac-gauge" aria-label={label}>
      <div className="ac-split ac-eyebrow">
        <h3>{label}</h3>
        {tag && <span>{tag}</span>}
      </div>
      {children}
    </section>
  );
}

export function LiveView({ live }: { live: AnalysisCompanionLiveSnapshot }) {
  const usage = clampPercent(live.liveContextUsageRatio);
  const timing = live.latestQueryTiming;
  const stale = frameIsStale(live);
  return (
    <div className="ac-live" data-view="live">
      <Gauge label="Voice state" tag={live.standby ? "Standby" : "Live"}>
        <p className="ac-gauge__value">{live.register ?? "Unset"}</p>
        <p className="ac-quiet">Current register</p>
      </Gauge>
      <Gauge label="Context usage">
        <p className="ac-gauge__value">{formatPercent(live.liveContextUsageRatio)}</p>
        <div
          className="ac-ticks"
          role="progressbar"
          aria-label="Live context usage"
          aria-valuemin={0}
          aria-valuemax={100}
          {...(live.liveContextUsageRatio === null
            ? { "aria-valuetext": UNKNOWN }
            : { "aria-valuenow": Math.round(usage) })}
          data-tone={usage >= 85 ? "stop" : usage >= 70 ? "warn" : undefined}
        >
          <span style={{ width: `${usage}%` }} />
        </div>
      </Gauge>
      <Gauge label="Desktop access" tag={live.desktopAccessMode}>
        <p className="ac-gauge__value">{desktopAccess(live.desktopAccessMode)}</p>
        <p className="ac-quiet">
          {live.boundToolCount} tools · {live.activeTaskCount} active{" "}
          {live.activeTaskCount === 1 ? "task" : "tasks"}
        </p>
      </Gauge>
      <Gauge label="Visual input" tag={live.videoSource}>
        <p className="ac-gauge__value" data-tone={stale ? "warn" : undefined}>
          {formatFrameAge(live.latestFrameAgeMs)}
        </p>
        <p className="ac-quiet">
          Camera {live.cameraActive ? "active" : "off"}
          {stale && " · stale frame"}
        </p>
      </Gauge>
      <Gauge label="Call metering" tag="Session">
        <p className="ac-gauge__value">{live.callCostFormatted ?? UNKNOWN}</p>
        <p className="ac-quiet">{live.callDurationFormatted ?? "Duration unavailable"}</p>
      </Gauge>
      <Gauge label="Analysis self-timing" tag={timing ? `Q${timing.querySeq}` : "Idle"}>
        {timing ? (
          <>
            <p className="ac-gauge__value">{formatDurationMs(timing.totalMs)}</p>
            {timing.stages.length > 0 && <StageBar timing={timing} />}
            <dl className="ac-facts">
              {timing.stages.map((stage, index) => (
                <div key={`${stage.stage}-${index}`}>
                  <dt data-stage={index % 4}>{stage.stage}</dt>
                  <dd>{formatDurationMs(stage.durationMs)}</dd>
                </div>
              ))}
            </dl>
          </>
        ) : (
          <p className="ac-quiet">No question about this call has been timed yet.</p>
        )}
      </Gauge>
    </div>
  );
}

function CallKeys({
  call,
  onAction,
}: {
  call: AnalysisCallState;
  onAction: (action: AnalysisCallAction) => void;
}) {
  const { microphone, camera, screen, end } = call;
  return (
    <div className="ac-keys" role="group" aria-label="Call controls">
      {microphone && (
        <button
          type="button"
          className="ac-key"
          data-tone={microphone.muted ? "warn" : undefined}
          aria-pressed={microphone.muted}
          aria-label="Mute microphone"
          disabled={microphone.disabled}
          onClick={() => onAction("microphone")}
        >
          {microphone.muted ? (
            <MicOff size={22} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <Mic size={22} strokeWidth={1.75} aria-hidden="true" />
          )}
        </button>
      )}
      {camera && (
        <button
          type="button"
          className="ac-key"
          data-tone={camera.active ? "on" : undefined}
          aria-pressed={camera.active}
          aria-label="Share camera"
          disabled={camera.disabled}
          onClick={() => onAction("camera")}
        >
          {camera.active ? (
            <Video size={22} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <VideoOff size={22} strokeWidth={1.75} aria-hidden="true" />
          )}
        </button>
      )}
      {screen && (
        <button
          type="button"
          className="ac-key"
          data-tone={screen.active ? "on" : undefined}
          aria-pressed={screen.active}
          aria-label="Share screen"
          disabled={screen.disabled}
          onClick={() => onAction("screen")}
        >
          <MonitorUp size={22} strokeWidth={1.75} aria-hidden="true" />
        </button>
      )}
      {end && (
        <button
          type="button"
          className="ac-key"
          data-tone="stop"
          aria-label="End call"
          disabled={end.disabled}
          onClick={() => onAction("end")}
        >
          <PhoneOff size={22} strokeWidth={1.75} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

export function Dock({
  pins,
  turnName,
  pinnedHere,
  pending,
  call,
  onCallAction,
  onReview,
  onPin,
}: {
  pins?: readonly AnalysisPinView[];
  /** The turn on screen, once its record has loaded. */
  turnName?: string;
  pinnedHere: number;
  pending: boolean;
  call: AnalysisCallState;
  onCallAction?: (action: AnalysisCallAction) => void;
  onReview: () => void;
  onPin?: () => void;
}) {
  const PinIcon = pinnedHere ? PinOff : Pin;
  return (
    <footer className="ac-dock">
      <div className="ac-dock__side">
        {pins && (
          <button type="button" className="ac-dock__pins" onClick={onReview}>
            <Pin size={20} strokeWidth={1.75} aria-hidden="true" />
            {pins.length} pinned
          </button>
        )}
        <span
          className="ac-dock__scope"
          title="Kept in memory for this call. Exit and forget clears it."
        >
          <Lock size={20} strokeWidth={1.6} aria-hidden="true" />
          Call only
        </span>
      </div>
      {onCallAction && <CallKeys call={call} onAction={onCallAction} />}
      <div className="ac-dock__side ac-dock__side--end">
        {pins && turnName && onPin && (
          <button type="button" className="ac-dock__pin" disabled={pending} onClick={onPin}>
            <PinIcon size={20} strokeWidth={1.75} aria-hidden="true" />
            {pinnedHere ? "Unpin" : "Pin"} {turnName}
          </button>
        )}
      </div>
    </footer>
  );
}

/** Shows exactly what leaves with the owner before the private record is dropped. */
export function ReviewDialog({
  name,
  pins,
  controls,
  turnName,
  onJump,
  onExit,
  error,
  onClose,
}: {
  name: string;
  pins: readonly AnalysisPinView[];
  controls?: CompanionControls;
  turnName: (turnId: string | undefined) => string | undefined;
  onJump: (turnId: string) => void;
  onExit?: (options: { forget: boolean }) => void | Promise<void>;
  error?: string | null;
  onClose: () => void;
}) {
  const heading = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const [leaving, setLeaving] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const before = document.activeElement;
    dialog.current?.focus({ preventScroll: true });
    return () => {
      if (before instanceof HTMLElement && before.isConnected)
        queueMicrotask(() => before.focus({ preventScroll: true }));
    };
  }, []);

  const leave = async (forget: boolean) => {
    setLeaving(true);
    setFailed(false);
    try {
      await onExit?.({ forget });
    } catch {
      setFailed(true);
    } finally {
      setLeaving(false);
    }
  };
  return (
    <div
      className="ac-review"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialog}
        className="ac-review__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={heading}
        tabIndex={-1}
      >
        <div className="ac-split">
          <h3 id={heading}>What goes back to {name}?</h3>
          <button
            type="button"
            className="ac-icon-button"
            aria-label="Close review"
            onClick={onClose}
          >
            <X size={20} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
        <p className="ac-review__scope">
          {pins.length
            ? `Exit returns ${pins.length === 1 ? "this pinned finding" : `these ${pins.length} pinned findings`} to the call. The rest of the analysis is cleared.`
            : "Nothing is pinned. Exit returns a short summary of your recent analysis questions, if you asked any. The rest of the analysis is cleared."}{" "}
          Exit &amp; forget returns nothing.
        </p>
        {pins.length > 0 && (
          <ul className="ac-review__pins">
            {pins.map((pin) => (
              <PinItem
                key={pin.findingId}
                pin={pin}
                turnName={turnName(pin.turnId)}
                onJump={onJump}
                controls={controls}
              />
            ))}
          </ul>
        )}
        {(failed || error) && (
          <p className="ac-caution" role="alert">
            {failed ? "Analysis is still open. The exit did not go through." : error}
          </p>
        )}
        {onExit && (
          <div className="ac-review__exits">
            <button
              type="button"
              className="ac-button ac-button--stop"
              disabled={leaving}
              onClick={() => void leave(true)}
            >
              Exit &amp; forget
            </button>
            <button
              type="button"
              className="ac-button ac-button--primary"
              disabled={leaving}
              onClick={() => void leave(false)}
            >
              Exit to call
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
