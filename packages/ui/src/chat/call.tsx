import { useEffect, useRef, useState } from "react";
import type { SessionCall } from "@overseer/protocol";
import { ArrowLeft, ChevronRight, Phone, PhoneCall } from "lucide-react";
import { formatCallTime } from "../call-cost.ts";

function useNow(ticking: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

/** When the call began and how long it lasted. A running time is not read out every second. */
function CallTimes({ call, day }: { call: SessionCall; day?: boolean }) {
  const live = call.endedAt === null;
  const now = useNow(live);
  const started = new Date(call.startedAt);
  const lasted = formatCallTime((live ? now : Date.parse(call.endedAt!)) - started.getTime());
  return (
    <span className="chat-call-times">
      <time dateTime={call.startedAt}>
        {started.toLocaleString(undefined, {
          ...(day ? { weekday: "short", month: "short", day: "numeric" } : {}),
          hour: "numeric",
          minute: "2-digit",
        })}
      </time>
      <span aria-hidden={live || undefined}> · {lasted}</span>
    </span>
  );
}

const callTitle = (call: SessionCall) => (call.endedAt === null ? "On call" : "Voice call");

/** One voice call in the chat: how long it took, and a brief in place of its transcript. */
export function CallCard({
  call,
  entering,
  onOpen,
  onRetry,
}: {
  call: SessionCall;
  entering?: boolean;
  onOpen: (callId: string) => void;
  onRetry?: (callId: string) => Promise<void>;
}) {
  const live = call.endedAt === null;
  const [asking, setAsking] = useState(false);
  const [failed, setFailed] = useState(false);
  // Every answer from the daemon is a new call object, also when the brief failed again.
  useEffect(() => setAsking(false), [call]);

  async function retry() {
    setAsking(true);
    setFailed(false);
    try {
      await onRetry?.(call.callId);
    } catch {
      setAsking(false);
      setFailed(true);
    }
  }

  return (
    <article
      className="chat-call"
      aria-label={callTitle(call)}
      data-call-id={call.callId}
      data-live={live || undefined}
      data-entering={entering || undefined}
    >
      <button type="button" className="chat-call-open" onClick={() => onOpen(call.callId)}>
        <span className="chat-call-icon" aria-hidden="true">
          {live ? <PhoneCall /> : <Phone />}
        </span>
        <span className="chat-call-heading">
          <strong>{callTitle(call)}</strong> <CallTimes call={call} />
        </span>
        <span className="chat-call-more">
          Transcript
          <ChevronRight aria-hidden="true" />
        </span>
      </button>
      {!live && call.brief.state === "ready" && (
        <p className="chat-call-brief" dir="auto">
          {call.brief.text}
        </p>
      )}
      {!live && call.brief.state === "writing" && (
        <p className="chat-call-note">Writing the brief…</p>
      )}
      {!live && call.brief.state === "missing" && (
        <div className="chat-call-note">
          <span>{failed ? "Could not ask for the brief." : "No brief was written."}</span>
          {onRetry && (
            <button
              type="button"
              className="chat-call-retry"
              disabled={asking}
              onClick={() => void retry()}
            >
              Try again
            </button>
          )}
        </div>
      )}
    </article>
  );
}

/** Names the call whose transcript covers the chat, and leads back. */
export function CallBar({ call, onBack }: { call: SessionCall; onBack: () => void }) {
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => back.current?.focus({ preventScroll: true }), []);
  return (
    <>
      <button type="button" ref={back} aria-label="Back to the chat" onClick={onBack}>
        <ArrowLeft aria-hidden="true" />
      </button>
      <span className="chat-call-heading">
        <strong>{callTitle(call)}</strong> <CallTimes call={call} day />
      </span>
    </>
  );
}
