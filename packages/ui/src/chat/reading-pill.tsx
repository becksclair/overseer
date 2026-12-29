import {
  LoaderCircle,
  Pause,
  Play,
  RotateCcw,
  Square,
  TriangleAlert,
  Volume2,
  X,
} from "lucide-react";
import { useSyncExternalStore } from "react";
import type { MessageReader, ReadingState } from "./read-aloud.ts";

const LOOK = {
  loading: { Icon: LoaderCircle, label: "Preparing the voice…" },
  playing: { Icon: Volume2, label: "Reading aloud" },
  paused: { Icon: Pause, label: "Reading paused" },
  failed: { Icon: TriangleAlert, label: "Could not read this aloud" },
} satisfies Record<ReadingState["phase"], unknown>;

/** Says that a message is being read aloud, wherever the chat is by now, and ends it. */
export function ReadingPill({ reader }: { reader: MessageReader }) {
  const reading = useSyncExternalStore(reader.subscribe, reader.read, reader.read);
  if (!reading) return;
  const { phase, problem, leftOut, message } = reading;
  const { Icon, label } = LOOK[phase];
  const hasFailed = phase === "failed";
  return (
    <div className="chat-reading" role="group" aria-label="Reading aloud" data-phase={phase}>
      <Icon className="chat-reading-icon" aria-hidden="true" />
      <span className="chat-reading-label" role="status">
        {problem ?? label}
        {leftOut && !hasFailed && <small>Without tables, code and files</small>}
      </span>
      {phase === "paused" && (
        <button type="button" aria-label="Go on reading" onClick={() => reader.resume()}>
          <Play fill="currentColor" aria-hidden="true" />
        </button>
      )}
      {hasFailed && (
        <button type="button" aria-label="Try again" onClick={() => reader.start(message)}>
          <RotateCcw aria-hidden="true" />
        </button>
      )}
      <button
        type="button"
        aria-label={hasFailed ? "Dismiss" : "Stop reading"}
        onClick={() => reader.stop()}
      >
        {hasFailed ? <X aria-hidden="true" /> : <Square fill="currentColor" aria-hidden="true" />}
      </button>
    </div>
  );
}
