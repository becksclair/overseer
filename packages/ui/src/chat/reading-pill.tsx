import { cardTexts } from "../card-texts.ts";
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
  loading: { Icon: LoaderCircle },
  playing: { Icon: Volume2 },
  paused: { Icon: Pause },
  failed: { Icon: TriangleAlert },
} satisfies Record<ReadingState["phase"], unknown>;

/** Says that a message is being read aloud, wherever the chat is by now, and ends it. */
export function ReadingPill({ reader }: { reader: MessageReader }) {
  const reading = useSyncExternalStore(reader.subscribe, reader.read, reader.read);
  if (!reading) return;
  const { phase, problem, leftOut, message } = reading;
  const texts = cardTexts(reader.language?.()).chat;
  const { Icon } = LOOK[phase];
  const { translator } = message;
  const reads = translator ? texts.readingIn[translator.language] : texts.playing;
  const label = phase === "playing" ? reads : texts[phase];
  const hasFailed = phase === "failed";
  const notes = [translator?.name, leftOut && texts.partial].filter(Boolean);
  return (
    <div className="chat-reading" role="group" aria-label={reads} data-phase={phase}>
      <Icon className="chat-reading-icon" aria-hidden="true" />
      <span className="chat-reading-label" role="status">
        {problem ?? label}
        {notes.length > 0 && !hasFailed && <small>{notes.join(" · ")}</small>}
      </span>
      {phase === "paused" && (
        <button type="button" aria-label={texts.resume} onClick={() => reader.resume()}>
          <Play fill="currentColor" aria-hidden="true" />
        </button>
      )}
      {hasFailed && (
        <button type="button" aria-label={texts.retry} onClick={() => reader.start(message)}>
          <RotateCcw aria-hidden="true" />
        </button>
      )}
      <button
        type="button"
        aria-label={hasFailed ? texts.dismiss : texts.stop}
        onClick={() => reader.stop()}
      >
        {hasFailed ? <X aria-hidden="true" /> : <Square fill="currentColor" aria-hidden="true" />}
      </button>
    </div>
  );
}
