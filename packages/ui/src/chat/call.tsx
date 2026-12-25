import {
  Component,
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import type { SessionCall } from "@overseer/protocol";
import { ArrowLeft, ChevronRight, Phone, PhoneCall } from "lucide-react";
import { formatCallTime } from "../call-cost.ts";
import {
  cardId,
  type CallAnswer,
  type Found,
  type IdentifiedRow,
  type OutsideCall,
} from "./model.ts";

const AnswerOpening = lazy(async () => ({
  default: (await import("./markdown.tsx")).AnswerOpening,
}));

/** How many answers a card shows before the owner asks for all of them. */
const FIRST_ANSWERS = 4;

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
function CallTimes({ call, day }: { call: SessionCall | OutsideCall; day?: boolean }) {
  const live = call.endedAt === null;
  const now = useNow(live);
  const started = new Date(call.startedAt);
  const lasted = (live ? now : Date.parse(call.endedAt!)) - started.getTime();
  return (
    <span className="chat-call-times">
      <time dateTime={call.startedAt}>
        {started.toLocaleString(undefined, {
          ...(day ? { weekday: "short", month: "short", day: "numeric" } : {}),
          hour: "numeric",
          minute: "2-digit",
        })}
      </time>
      {/* Nothing or only one thing was said on a call with someone else. */}
      {(!("turns" in call) || lasted > 0) && (
        <span aria-hidden={live || undefined}> · {formatCallTime(lasted)}</span>
      )}
    </span>
  );
}

const callTitle = (call: SessionCall | OutsideCall) =>
  "turns" in call ? call.title : call.endedAt === null ? "On call" : "Voice call";

/** The line that names a call and opens its transcript. */
function CallOpener({
  call,
  onOpen,
}: {
  call: SessionCall | OutsideCall;
  onOpen: (callId: string) => void;
}) {
  return (
    <button type="button" className="chat-call-open" onClick={() => onOpen(call.callId)}>
      <span className="chat-call-icon" aria-hidden="true">
        {call.endedAt === null ? <PhoneCall /> : <Phone />}
      </span>
      <span className="chat-call-heading">
        <strong dir="auto">{callTitle(call)}</strong> <CallTimes call={call} />
      </span>
      <span className="chat-call-more">
        Transcript
        <ChevronRight aria-hidden="true" />
      </span>
    </button>
  );
}

/** A call with someone else: who and when, and how it ended if no message in the chat tells it. */
export function OutsideCallCard({
  call,
  told,
  found,
  onOpen,
}: {
  call: OutsideCall;
  told: boolean;
  found?: Found;
  onOpen: (callId: string) => void;
}) {
  return (
    <article
      className="chat-call"
      aria-label={`Phone call: ${call.title}`}
      data-call-id={call.callId}
      data-found={found?.id === cardId(call) || undefined}
      tabIndex={found?.id === cardId(call) ? -1 : undefined}
    >
      <CallOpener call={call} onOpen={onOpen} />
      {!told && (
        <p className="chat-call-brief" dir="auto">
          {call.outcome}
        </p>
      )}
    </article>
  );
}

/** One answer on one line: what was asked if that fits there, otherwise how the answer begins. */
function Answer({
  answer: { request, rows },
  found,
  renderRow,
  onResized,
}: {
  answer: CallAnswer;
  /** A search led to this answer. */
  found?: object;
  renderRow: (row: IdentifiedRow) => ReactNode;
  onResized: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [openedFor, setOpenedFor] = useState<object>();
  if (found && found !== openedFor) {
    setOpenedFor(found);
    setOpen(true);
  }
  const [fits, setFits] = useState(true);
  const asked = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = asked.current;
    if (!element || open) return;
    const measure = () => setFits(element.scrollWidth <= element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [open, request]);

  function toggle() {
    flushSync(() => setOpen(!open));
    onResized();
  }

  const text = rows.map((row) => row.text).join("\n\n");
  const showsRequest = Boolean(request) && (open || fits);
  return (
    <li>
      <button type="button" aria-expanded={open} onClick={toggle}>
        <ChevronRight aria-hidden="true" />
        <span className="chat-call-line" data-asked={showsRequest || undefined}>
          {request && (
            <span className="chat-call-asked" dir="auto" ref={asked}>
              {request}
            </span>
          )}
          <Suspense fallback={<span className="chat-call-begins">{text}</span>}>
            <AnswerOpening text={text} />
          </Suspense>
        </span>
      </button>
      {open && <div className="chat-call-answer">{rows.map(renderRow)}</div>}
    </li>
  );
}

/** Where the answers are on the screen, and how far below the top of their card. */
function placeOf(list: HTMLElement) {
  const { top } = list.getBoundingClientRect();
  return { top, inCard: top - list.parentElement!.getBoundingClientRect().top };
}

type AnswerListProps = {
  list: RefObject<HTMLUListElement | null>;
  call: SessionCall;
  onShifted: (by: number) => void;
  children: ReactNode;
};

/**
 * Tells when what is above the answers, like the brief, changed while the reader is at one of them.
 * Only a class can look at the page before React changes it. The distance is the one on the screen,
 * because some browsers move the view along by themselves and others do not.
 */
export class AnswerList extends Component<AnswerListProps> {
  override getSnapshotBeforeUpdate({ call }: AnswerListProps) {
    return call === this.props.call ? null : placeOf(this.props.list.current!);
  }

  override componentDidUpdate(
    _props: AnswerListProps,
    _state: unknown,
    before: ReturnType<typeof placeOf> | null,
  ) {
    const list = this.props.list.current!;
    if (!before || !list.matches(":hover, :focus-within, :has([aria-expanded='true'])")) return;
    const { top, inCard } = placeOf(list);
    if (Math.abs(inCard - before.inCard) >= 1) this.props.onShifted(top - before.top);
  }

  override render() {
    return (
      <ul className="chat-call-answers" aria-label="Answers" ref={this.props.list}>
        {this.props.children}
      </ul>
    );
  }
}

/** One voice call in the chat: how long it took, a brief in place of its transcript, its answers. */
export function CallCard({
  call,
  answers,
  entering,
  found,
  onOpen,
  onRetry,
  renderRow,
  onResized,
  onShifted,
}: {
  call: SessionCall;
  answers: readonly CallAnswer[];
  entering?: boolean;
  /** Where a search led, which can be this card or an answer in it. */
  found?: Found;
  onOpen: (callId: string) => void;
  onRetry?: (callId: string) => Promise<void>;
  renderRow: (row: IdentifiedRow) => ReactNode;
  /** The reader opened or closed something here. */
  onResized: () => void;
  /** Something above the answer the reader is at changed, and it is this many pixels lower now. */
  onShifted: (by: number) => void;
}) {
  const live = call.endedAt === null;
  const [asking, setAsking] = useState(false);
  const [failed, setFailed] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  const foundAt = answers.findIndex(({ rows }) => rows.some(({ id }) => id === found?.id));
  if (foundAt >= FIRST_ANSWERS && !showAll) setShowAll(true);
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

  function showEveryAnswer() {
    flushSync(() => setShowAll(true));
    onResized();
    // The button that had the focus is gone.
    list.current?.children[FIRST_ANSWERS]?.querySelector("button")?.focus({ preventScroll: true });
  }

  return (
    <article
      className="chat-call"
      aria-label={callTitle(call)}
      data-call-id={call.callId}
      data-live={live || undefined}
      data-entering={entering || undefined}
      data-found={found?.id === cardId(call) || undefined}
      tabIndex={found?.id === cardId(call) ? -1 : undefined}
    >
      <CallOpener call={call} onOpen={onOpen} />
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
      {answers.length > 0 && (
        <AnswerList list={list} call={call} onShifted={onShifted}>
          {(showAll ? answers : answers.slice(0, FIRST_ANSWERS)).map((answer, index) => (
            <Answer
              key={answer.id}
              answer={answer}
              found={index === foundAt ? found : undefined}
              renderRow={renderRow}
              onResized={onResized}
            />
          ))}
          {!showAll && answers.length > FIRST_ANSWERS && (
            <li>
              <button type="button" className="chat-call-all" onClick={showEveryAnswer}>
                Show all {answers.length}
              </button>
            </li>
          )}
        </AnswerList>
      )}
    </article>
  );
}

/** Names the call whose transcript covers the chat, and leads back. */
export function CallBar({
  call,
  autoFocus,
  onBack,
}: {
  call: SessionCall | OutsideCall;
  autoFocus: boolean;
  onBack: () => void;
}) {
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (autoFocus) back.current?.focus({ preventScroll: true });
  }, []);
  return (
    <>
      <button type="button" ref={back} aria-label="Back to the chat" onClick={onBack}>
        <ArrowLeft aria-hidden="true" />
      </button>
      <span className="chat-call-heading">
        <strong dir="auto">{callTitle(call)}</strong> <CallTimes call={call} day />
      </span>
    </>
  );
}
