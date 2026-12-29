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
import type { SessionCall, SessionRequest } from "@overseer/protocol";
import { ArrowLeft, ChevronRight, Phone, PhoneCall } from "lucide-react";
import { formatCallTime } from "../call-cost.ts";
import {
  cardId,
  type CallRequest,
  type CallResult,
  type Found,
  type IdentifiedRow,
  latestResults,
  messagesIn,
  type OutsideCall,
  standsOpen,
} from "./model.ts";

const AnswerOpening = lazy(async () => ({
  default: (await import("./markdown.tsx")).AnswerOpening,
}));

/** How many requests a card shows before the owner asks for all of them. */
const FIRST_REQUESTS = 4;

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

/** Nothing is said of what is done, as its result says it. */
const STATES: Partial<Record<SessionRequest["state"], string>> = {
  asked: "Not started yet",
  working: "Working on it",
  waiting: "Waits for you",
  failed: "Did not work",
  stopped: "Stopped",
};
/** They have to see these, however many requests there are. */
const ALWAYS_LISTED: ReadonlySet<SessionRequest["state"]> = new Set([
  "asked",
  "working",
  "waiting",
  "failed",
]);
/** Where a result is from, if she did not write it to them herself. */
const FROM: Partial<Record<CallResult["by"] | "record", string>> = {
  record: "On record",
  helper: "Found by a helper",
  coding: "From the coding job",
  call: "From the phone call",
  goal: "From the goal",
  watch: "From what is watched",
};
const PLACES = new Map([
  ["files", "files on the computer"],
  ["notes", "notes"],
]);
const placeName = (place: string) => PLACES.get(place) ?? place;
const dayAndTime = (at: string) =>
  new Date(at).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

type Made = SessionRequest["made"][number];
/** Something that a request has left, as it is now and not as it was when it was told. */
function describeMade(made: Made): { what: string; words?: string; now?: string } {
  switch (made.kind) {
    case "draft": {
      const { message, stands, plugin } = made;
      const to =
        message && "to" in message
          ? message.to.map(({ name, email }) => name ?? email).join(", ")
          : (message?.recipient.name ?? message?.recipient.number);
      return {
        what: `Draft${to ? ` to ${to}` : ""} in ${placeName(plugin)}`,
        ...(message?.text && { words: message.text }),
        now: stands ? "saved, not sent" : "no longer there",
      };
    }
    case "reminder": {
      const { text, dueAt, wentOffAt, stands } = made;
      const now = dueAt
        ? dayAndTime(dueAt)
        : wentOffAt
          ? `went off ${dayAndTime(wentOffAt)}`
          : stands
            ? "paused"
            : "called off";
      return { what: "Reminder", ...(text && { words: text }), now };
    }
    case "rule":
      return {
        what: "Kept in mind",
        ...(made.text && { words: made.text }),
        ...(!made.stands && { now: "no longer" }),
      };
  }
}
const madeLine = (made: Made) => {
  const { what, words, now } = describeMade(made);
  return [what, words, now].filter(Boolean).join(" · ");
};

function MadeNow({ made }: { made: Made }) {
  const { what, words, now } = describeMade(made);
  return (
    <p className="chat-call-made" data-gone={!made.stands || undefined}>
      <strong>{what}</strong>
      {words && <span dir="auto">{words}</span>}
      {now && <small>{now}</small>}
    </p>
  );
}

function Results({
  results,
  renderRow,
  onShow,
}: {
  results: readonly CallResult[];
  renderRow: (row: IdentifiedRow) => ReactNode;
  onShow: (id: string) => void;
}) {
  return results.map(({ by, isRecord, at, rows, isHere, uncertain }) => (
    <div className="chat-call-result" key={rows[0]!.id}>
      <small>
        {FROM[isRecord ? "record" : by] && `${FROM[isRecord ? "record" : by]} · `}
        <time dateTime={at}>{dayAndTime(at)}</time>
      </small>
      {isHere ? (
        rows.map(renderRow)
      ) : (
        <button type="button" className="chat-call-jump" onClick={() => onShow(rows[0]!.id)}>
          Show the answer in the chat
        </button>
      )}
      {uncertain && (
        <p className="chat-call-note" dir="auto">
          Still open: {uncertain}
        </p>
      )}
    </div>
  ));
}

/** Where it was looked for. An answer such as "there is nothing" rests on what could be read. */
function LookedAt({ places }: { places: SessionRequest["lookedAt"] }) {
  const named = (state: "read" | "unread" | "reading") =>
    places.flatMap((one) => (one.state === state ? [placeName(one.place)] : [])).join(", ");
  const lines = [
    ["Looked in", named("read")],
    ["Looking in", named("reading")],
    ["Could not read", named("unread")],
  ].filter(([, names]) => names);
  if (!lines.length) return null;
  return <p className="chat-call-note">{lines.map((line) => `${line.join(" ")}.`).join(" ")}</p>;
}

/** One request on one line: what was asked if that fits there, otherwise how its result begins. */
function Request({
  request,
  found,
  renderRow,
  onShow,
  onResized,
}: {
  request: CallRequest;
  /** A search led to one of its results. */
  found?: object;
  renderRow: (row: IdentifiedRow) => ReactNode;
  onShow: (id: string) => void;
  onResized: () => void;
}) {
  const { words, state, asks, results, made, lookedAt } = request;
  const isOpenByItself = standsOpen(request);
  // Until they fold or unfold it themselves, it follows what is known of the request.
  const [chosen, setOpen] = useState<boolean>();
  const [openedFor, setOpenedFor] = useState<object>();
  if (found && found !== openedFor) {
    setOpenedFor(found);
    setOpen(true);
  }
  const [fits, setFits] = useState(true);
  const hasMore = Boolean(asks) || results.length > 0 || made.length > 0 || lookedAt.length > 0;
  // All of the words can be read as well, also where nothing came of them yet.
  const canOpen = hasMore || !fits;
  const open = canOpen && (chosen ?? isOpenByItself);
  const asked = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = asked.current;
    if (!element || open) return;
    const measure = () => setFits(element.scrollWidth <= element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [open, canOpen, words]);

  function toggle() {
    flushSync(() => setOpen(!open));
    onResized();
  }

  const last = results.at(-1);
  const text =
    asks ||
    (last?.isHere && last.rows.map((row) => row.text).join("\n\n")) ||
    made.map(madeLine).join("\n\n");
  const showsRequest = Boolean(words) && (open || fits || !text);
  const latest = latestResults(request);
  // What her last words rest on, or what they have heard.
  const earlier = results.filter((result) => !latest.includes(result));
  const line = (
    <>
      <span className="chat-call-line" data-asked={showsRequest || undefined}>
        {words && (
          <span className="chat-call-asked" dir="auto" ref={asked}>
            {words}
          </span>
        )}
        {text ? (
          <Suspense fallback={<span className="chat-call-begins">{text}</span>}>
            <AnswerOpening text={text} />
          </Suspense>
        ) : (
          !words && <span className="chat-call-asked">Request</span>
        )}
      </span>
      {STATES[state] && <span className="chat-call-state">{STATES[state]}</span>}
    </>
  );
  return (
    <li data-state={state}>
      {canOpen ? (
        <button type="button" aria-expanded={open} onClick={toggle}>
          <ChevronRight aria-hidden="true" />
          {line}
        </button>
      ) : (
        <div className="chat-call-request">{line}</div>
      )}
      {open && hasMore && (
        <div className="chat-call-answer">
          {asks && (
            <p className="chat-call-asks" dir="auto">
              {asks}
            </p>
          )}
          {made.map((one, index) => (
            <MadeNow key={index} made={one} />
          ))}
          <Results results={latest} renderRow={renderRow} onShow={onShow} />
          {earlier.length > 0 && (
            <details className="chat-call-earlier" onToggle={onResized}>
              <summary>Earlier ({earlier.length})</summary>
              <Results results={earlier} renderRow={renderRow} onShow={onShow} />
            </details>
          )}
          <LookedAt places={lookedAt} />
        </div>
      )}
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
      <ul className="chat-call-answers" aria-label="Requests" ref={this.props.list}>
        {this.props.children}
      </ul>
    );
  }
}

/** One voice call in the chat: how long it took, a brief in place of its transcript, what was asked for. */
export function CallCard({
  call,
  requests,
  entering,
  found,
  onOpen,
  onRetry,
  renderRow,
  onShow,
  onResized,
  onShifted,
}: {
  call: SessionCall;
  requests: readonly CallRequest[];
  entering?: boolean;
  /** Where a search led, which can be this card or a result in it. */
  found?: Found;
  onOpen: (callId: string) => void;
  onRetry?: (callId: string) => Promise<void>;
  renderRow: (row: IdentifiedRow) => ReactNode;
  /** Goes to a message in the chat. */
  onShow: (id: string) => void;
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
  const foundAt = requests.findIndex((request) =>
    messagesIn({ requests: [request] }).some(({ id }) => id === found?.id),
  );
  if (foundAt >= FIRST_REQUESTS && !showAll) setShowAll(true);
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

  function showEveryRequest() {
    flushSync(() => setShowAll(true));
    onResized();
    // The button that had the focus is gone.
    list.current?.children[FIRST_REQUESTS]?.querySelector("button")?.focus({ preventScroll: true });
  }

  // What stands open, goes on or did not work is never behind the button.
  const shown = requests.filter(
    (request, index) =>
      showAll || index < FIRST_REQUESTS || standsOpen(request) || ALWAYS_LISTED.has(request.state),
  );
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
      {requests.length > 0 && (
        <AnswerList list={list} call={call} onShifted={onShifted}>
          {shown.map((request) => (
            <Request
              key={request.id}
              request={request}
              found={request === requests[foundAt] ? found : undefined}
              renderRow={renderRow}
              onShow={onShow}
              onResized={onResized}
            />
          ))}
          {shown.length < requests.length && (
            <li>
              <button type="button" className="chat-call-all" onClick={showEveryRequest}>
                Show all {requests.length}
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
