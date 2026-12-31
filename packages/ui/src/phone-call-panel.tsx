import { cardTexts } from "./card-texts.ts";
import type {
  VoiceLocale,
  ActivePhoneCallSnapshot,
  PhoneLineHangupResponse,
  PhoneLineTakeOverResponse,
  PhoneLineWhisperResponse,
} from "@overseer/protocol";
import {
  Phone,
  PhoneForwarded,
  PhoneOff,
  Send,
  ShieldAlert,
  ShieldCheck,
  Radio,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Button } from "./button.tsx";

export type PhoneCallPanelApi = {
  getActiveCall(): Promise<ActivePhoneCallSnapshot>;
  whisper(input: { instruction: string; sessionId?: string }): Promise<PhoneLineWhisperResponse>;
  hangup(input?: { reason?: string; sessionId?: string }): Promise<PhoneLineHangupResponse>;
  takeOver?(input?: { reason?: string; sessionId?: string }): Promise<PhoneLineTakeOverResponse>;
};

export type PhoneCallPanelProps = {
  language?: VoiceLocale | undefined;
  snapshot: ActivePhoneCallSnapshot | null;
  onWhisper: (instruction: string) => Promise<PhoneLineWhisperResponse>;
  onHangup: () => Promise<PhoneLineHangupResponse>;
  onTakeOver?: () => Promise<PhoneLineTakeOverResponse>;
  showWhenIdle?: boolean;
};

export type PhoneCallPanelController = {
  setSnapshot(snapshot: ActivePhoneCallSnapshot | null): void;
  refresh(): Promise<void>;
  close(): void;
};

export function describePhoneCallStatus(
  snapshot: ActivePhoneCallSnapshot,
  language?: VoiceLocale,
): {
  label: string;
  tone: "live" | "ringing" | "locked" | "unlocked" | "ending" | "idle";
} {
  const copy = cardTexts(language).calls;
  if (!snapshot.active || snapshot.phase === "idle") {
    return { label: copy.idle, tone: "idle" };
  }
  if (snapshot.phase === "ringing") {
    return { label: copy.ringing, tone: "ringing" };
  }
  if (snapshot.phase === "dialing") {
    return { label: copy.dialing, tone: "ringing" };
  }
  if (snapshot.phase === "ending") {
    return { label: copy.ending, tone: "ending" };
  }
  if (snapshot.authState === "owner_locked") {
    return { label: copy.locked, tone: "locked" };
  }
  if (snapshot.authState === "owner_unlocked") {
    return { label: copy.unlocked, tone: "unlocked" };
  }
  return { label: copy.live, tone: "live" };
}

export function describePhoneLineAudioTransport(
  snapshot: ActivePhoneCallSnapshot,
  language?: VoiceLocale,
): {
  label: string;
  healthy: boolean;
} {
  const copy = cardTexts(language).calls;
  if (snapshot.nativeAudio?.active) {
    if (snapshot.nativeAudio.mode === "priv_app") {
      return { label: copy.root, healthy: true };
    }
    if (snapshot.nativeAudio.mode === "shizuku") {
      return { label: copy.shizuku, healthy: true };
    }
  }
  return describeVocalisHealth(snapshot.vocalis, language);
}

export function describeVocalisHealth(
  vocalis: ActivePhoneCallSnapshot["vocalis"],
  language?: VoiceLocale,
): {
  label: string;
  healthy: boolean;
} {
  const copy = cardTexts(language).calls;
  switch (vocalis.status) {
    case "connected":
      return {
        label: vocalis.usingCachedIp ? copy.fast : copy.connected,
        healthy: true,
      };
    case "connecting":
      return { label: copy.connecting, healthy: false };
    case "reconnecting":
      return { label: copy.reconnecting, healthy: false };
    case "error":
      return { label: copy.error, healthy: false };
    default:
      return { label: copy.offline, healthy: false };
  }
}

export function PhoneCallPanel({
  language,
  snapshot,
  onWhisper,
  onHangup,
  onTakeOver,
  showWhenIdle = false,
}: PhoneCallPanelProps) {
  const copy = cardTexts(language).calls;
  const [whisperText, setWhisperText] = useState("");
  const [whisperBusy, setWhisperBusy] = useState(false);
  const [hangupBusy, setHangupBusy] = useState(false);
  const [takeOverBusy, setTakeOverBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; isError: boolean } | null>(null);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const whisperInFlightRef = useRef(false);
  const hangupInFlightRef = useRef(false);
  const takeOverInFlightRef = useRef(false);
  const inputId = useId();

  const snapshotSessionId = snapshot?.sessionId ?? null;
  const snapshotActive = snapshot?.active === true;
  useEffect(() => {
    setWhisperText("");
    setFeedback(null);
  }, [snapshotSessionId, snapshotActive]);

  const transcriptCount = snapshot?.transcript.length ?? 0;
  const lastTranscriptId = snapshot?.transcript.at(-1)?.id ?? "";
  useEffect(() => {
    const el = transcriptRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [transcriptCount, lastTranscriptId]);

  if (!snapshot || (!snapshot.active && snapshot.phase === "idle" && !showWhenIdle)) {
    return null;
  }

  const status = describePhoneCallStatus(snapshot, language);
  const vocalis = describePhoneLineAudioTransport(snapshot, language);
  const personaLabel = snapshot.personaDisplayName ?? "Marta Serrano";
  const callerLabel = snapshot.callerNumber?.trim() || copy.unknown;
  const directionLabel =
    snapshot.callDirection === "outbound"
      ? copy.outbound
      : snapshot.callDirection === "inbound"
        ? copy.inbound
        : null;
  const controlsDisabled =
    !snapshot.active || snapshot.phase === "ending" || snapshot.phase === "idle";
  const showTakeOver = Boolean(onTakeOver && snapshot.nativeAudio?.active);

  const handleWhisperSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = whisperText.trim();
    if (
      !trimmed ||
      whisperBusy ||
      hangupBusy ||
      takeOverBusy ||
      whisperInFlightRef.current ||
      hangupInFlightRef.current ||
      takeOverInFlightRef.current ||
      controlsDisabled
    ) {
      return;
    }
    whisperInFlightRef.current = true;
    setWhisperBusy(true);
    setFeedback(null);
    try {
      const result = await onWhisper(trimmed);
      if (result.ok) {
        setWhisperText("");
        setFeedback({ text: copy.sent, isError: false });
      } else {
        setFeedback({
          text: result.reason ?? copy.failed,
          isError: true,
        });
      }
    } catch (error) {
      setFeedback({
        text: error instanceof Error ? error.message : copy.failed,
        isError: true,
      });
    } finally {
      whisperInFlightRef.current = false;
      setWhisperBusy(false);
    }
  };

  const handleHangupClick = async () => {
    if (
      hangupBusy ||
      takeOverBusy ||
      hangupInFlightRef.current ||
      takeOverInFlightRef.current ||
      controlsDisabled
    )
      return;
    hangupInFlightRef.current = true;
    setHangupBusy(true);
    setFeedback(null);
    try {
      const result = await onHangup();
      if (result.ok) {
        setFeedback({ text: copy.ended, isError: false });
      } else {
        setFeedback({
          text: result.reason ?? copy.hangupFailed,
          isError: true,
        });
      }
    } catch (error) {
      setFeedback({
        text: error instanceof Error ? error.message : copy.hangupFailed,
        isError: true,
      });
    } finally {
      hangupInFlightRef.current = false;
      setHangupBusy(false);
    }
  };

  const handleTakeOverClick = async () => {
    if (
      !onTakeOver ||
      takeOverBusy ||
      hangupBusy ||
      takeOverInFlightRef.current ||
      hangupInFlightRef.current ||
      controlsDisabled
    ) {
      return;
    }
    takeOverInFlightRef.current = true;
    setTakeOverBusy(true);
    setFeedback(null);
    try {
      const result = await onTakeOver();
      if (result.ok) {
        setFeedback({ text: copy.handed, isError: false });
      } else {
        setFeedback({
          text: result.reason ?? copy.takeFailed,
          isError: true,
        });
      }
    } catch (error) {
      setFeedback({
        text: error instanceof Error ? error.message : copy.takeFailed,
        isError: true,
      });
    } finally {
      takeOverInFlightRef.current = false;
      setTakeOverBusy(false);
    }
  };

  return (
    <section
      className="phone-call-panel"
      role="region"
      aria-label={copy.monitor}
      data-phase={snapshot.phase}
      data-tone={status.tone}
      data-auth-state={snapshot.authState ?? "none"}
    >
      <header className="phone-call-panel__header">
        <div className="phone-call-panel__title-group">
          <span className="phone-call-panel__status-badge" data-tone={status.tone}>
            {status.tone === "locked" ? (
              <ShieldAlert size={14} aria-hidden="true" />
            ) : status.tone === "unlocked" ? (
              <ShieldCheck size={14} aria-hidden="true" />
            ) : (
              <Phone size={14} aria-hidden="true" />
            )}
            <span>{status.label}</span>
          </span>
          <span className="phone-call-panel__vocalis" data-healthy={String(vocalis.healthy)}>
            <Radio size={13} aria-hidden="true" />
            <span>{vocalis.label}</span>
          </span>
        </div>

        <div className="phone-call-panel__actions">
          {showTakeOver && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="phone-call-panel__take-over"
              disabled={takeOverBusy || hangupBusy || controlsDisabled}
              onClick={() => void handleTakeOverClick()}
            >
              <PhoneForwarded size={14} aria-hidden="true" />
              <span>{takeOverBusy ? copy.handingOff : copy.takeOver}</span>
            </Button>
          )}
          <Button
            type="button"
            variant="destructive"
            size="sm"
            className="phone-call-panel__hangup"
            disabled={hangupBusy || takeOverBusy || controlsDisabled}
            onClick={() => void handleHangupClick()}
          >
            <PhoneOff size={14} aria-hidden="true" />
            <span>{hangupBusy ? copy.hangingUp : copy.hangUp}</span>
          </Button>
        </div>
      </header>

      <div className="phone-call-panel__meta">
        <div className="phone-call-panel__caller">
          <strong className="phone-call-panel__caller-id">{callerLabel}</strong>
          {directionLabel && <span className="phone-call-panel__pill">{directionLabel}</span>}
        </div>
        <div className="phone-call-panel__persona">
          <span className="phone-call-panel__persona-label">{copy.persona}</span>
          <strong>{personaLabel}</strong>
        </div>
      </div>

      <div
        ref={transcriptRef}
        className="phone-call-panel__transcript"
        role="log"
        aria-live="polite"
        aria-label={copy.transcript}
      >
        {snapshot.transcript.length === 0 ? (
          <p className="phone-call-panel__empty">{copy.waiting}</p>
        ) : (
          snapshot.transcript.map((entry) => (
            <div key={entry.id} className="phone-call-panel__turn" data-role={entry.role}>
              <span className="phone-call-panel__turn-role">
                {entry.role === "caller"
                  ? copy.caller
                  : entry.role === "assistant"
                    ? personaLabel
                    : entry.role === "whisper"
                      ? copy.whisper
                      : copy.system}
              </span>
              <span className="phone-call-panel__turn-text" dir="auto">
                {entry.text}
              </span>
            </div>
          ))
        )}
      </div>

      <form
        className="phone-call-panel__whisper-form"
        onSubmit={(e) => void handleWhisperSubmit(e)}
      >
        <label htmlFor={inputId} className="phone-call-panel__sr-only">
          {copy.instruction} {personaLabel}
        </label>
        <input
          id={inputId}
          type="text"
          className="phone-call-panel__whisper-input"
          value={whisperText}
          onChange={(event) => setWhisperText(event.target.value)}
          placeholder={`${copy.placeholder} ${personaLabel}…`}
          maxLength={1000}
          disabled={whisperBusy || hangupBusy || takeOverBusy || controlsDisabled}
          autoComplete="off"
        />
        <Button
          type="submit"
          variant="default"
          size="sm"
          className="phone-call-panel__whisper-send"
          disabled={
            whisperBusy ||
            hangupBusy ||
            takeOverBusy ||
            controlsDisabled ||
            whisperText.trim().length === 0
          }
        >
          <Send size={14} aria-hidden="true" />
          <span>{whisperBusy ? copy.sending : copy.whisper}</span>
        </Button>
      </form>

      <div className="phone-call-panel__footer">
        <span className="phone-call-panel__hint">{copy.hint}</span>
        {feedback && (
          <span
            className="phone-call-panel__feedback"
            role={feedback.isError ? "alert" : "status"}
            data-error={String(feedback.isError)}
          >
            {feedback.text}
          </span>
        )}
      </div>
    </section>
  );
}

/**
 * Imperative mount helper matching `mountBtwDrawer` / `mountPlanChecklistPanel` so both Desktop
 * (`desktop-app.ts`) and Android (`main.ts`) can host the shared live phone-call banner/panel.
 */
export function mountPhoneCallPanel(
  container: HTMLElement,
  api: PhoneCallPanelApi,
  language?: () => VoiceLocale | undefined,
): PhoneCallPanelController {
  let root: Root | null = createRoot(container);
  let snapshot: ActivePhoneCallSnapshot | null = null;
  let closed = false;

  const render = () => {
    if (closed || !root) return;
    root.render(
      <PhoneCallPanel
        language={snapshot ? language?.() : undefined}
        snapshot={snapshot}
        onWhisper={async (instruction) => {
          const result = await api.whisper({
            instruction,
            ...(snapshot?.sessionId ? { sessionId: snapshot.sessionId } : {}),
          });
          if (result.ok) {
            void refresh();
          }
          return result;
        }}
        onHangup={async () => {
          const result = await api.hangup(
            snapshot?.sessionId ? { sessionId: snapshot.sessionId } : undefined,
          );
          void refresh();
          return result;
        }}
        {...(api.takeOver
          ? {
              onTakeOver: async () => {
                const result = await api.takeOver!(
                  snapshot?.sessionId ? { sessionId: snapshot.sessionId } : undefined,
                );
                void refresh();
                return result;
              },
            }
          : {})}
      />,
    );
  };

  const refresh = async () => {
    if (closed) return;
    try {
      const next = await api.getActiveCall();
      if (closed) return;
      snapshot = next;
      render();
    } catch {
      // Transient polling failures keep the previous snapshot visible until next tick.
    }
  };

  render();

  return {
    setSnapshot(next) {
      if (closed) return;
      snapshot = next;
      render();
    },
    refresh,
    close() {
      if (closed) return;
      closed = true;
      root?.unmount();
      root = null;
    },
  };
}
