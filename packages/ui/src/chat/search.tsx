import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { withoutApparition, type SessionCall } from "@overseer/protocol";
import { ArrowLeft, Phone } from "lucide-react";
import { plainText } from "./markdown.tsx";
import {
  cardId,
  entriesSince,
  foldText,
  isMessage,
  rowTime,
  messagesIn,
  withCallCards,
  type IdentifiedRow,
  type OutsideCall,
} from "./model.ts";
import { formatDividerLabel } from "./parts.tsx";

/** Something that can be found: a message, a turn or answer of a call, or the call by its brief. */
export interface Findable {
  /** The row or card that shows it. */
  id: string;
  source: IdentifiedRow | SessionCall | OutsideCall;
  call?: SessionCall | OutsideCall;
  /** Only the transcript of the call shows it. */
  inTranscript?: boolean;
}

/** Everything in the conversation that was said or written, oldest first, once for each place. */
export function findables(
  rows: readonly IdentifiedRow[],
  calls: readonly SessionCall[],
  outsideCalls: readonly OutsideCall[] = [],
  since = Number.NEGATIVE_INFINITY,
): Findable[] {
  const places = new Map(rows.map((row, place) => [row, place]));
  const spoken = new Map<string, IdentifiedRow[]>();
  for (const row of rows) {
    if (row.voiceLeg === undefined) continue;
    const turns = spoken.get(row.voiceLeg);
    if (turns) turns.push(row);
    else spoken.set(row.voiceLeg, [row]);
  }
  const all: Findable[] = [];
  for (const entry of entriesSince(withCallCards(rows, calls, outsideCalls), since)) {
    if ("role" in entry) {
      if (isMessage(entry)) all.push({ id: entry.id, source: entry });
      continue;
    }
    if (entry.kind === "outside-call") {
      const { id, call, told } = entry;
      // The message is found in its place.
      if (!told) all.push({ id, source: call, call });
      for (const turn of call.turns)
        all.push({ id: turn.id, source: turn, call, inTranscript: true });
      continue;
    }
    const { call, requests } = entry;
    all.push({ id: cardId(call), source: call, call });
    const turns = call.legs.flatMap((leg) => spoken.get(leg) ?? []);
    const inTranscript = new Set(turns);
    // What a helper found on its own is no message, and has no place among them.
    const answers = messagesIn({ requests }).filter((row) => places.has(row));
    for (const row of [...turns, ...answers].toSorted((a, b) => places.get(a)! - places.get(b)!))
      all.push({ id: row.id, source: row, call, inTranscript: inTranscript.has(row) });
  }
  return all;
}

/** When it was said or written. A call has the time on its card. */
const timeOf = (source: Findable["source"]) =>
  "startedAt" in source ? Date.parse(source.startedAt) : rowTime(source);

/** A call has one place in the chat, but what it holds is as old as it is. */
export const newestFirst = (all: readonly Findable[]): Findable[] =>
  all
    .toReversed()
    .map((found) => ({
      found,
      at: timeOf(found.source) ?? ("seenAt" in found.source ? found.source.seenAt : 0) ?? 0,
    }))
    .toSorted((a, b) => b.at - a.at)
    .map(({ found }) => found);

const texts = new WeakMap<Findable["source"], { shown: string; folded: string }>();
/** What the reader sees of it. A row or call that changes is a new object. */
function textOf(source: Findable["source"]) {
  let text = texts.get(source);
  if (!text) {
    const shown = (
      "brief" in source
        ? source.brief.state === "ready"
          ? source.brief.text
          : ""
        : "turns" in source
          ? `${source.title}\n${source.outcome}`
          : source.verbatim
            ? source.text
            : [
                plainText(
                  source.role === "assistant" ? withoutApparition(source.text) : source.text,
                ),
                ...(source.assets?.map(({ title }) => title) ?? []),
              ].join(" ")
    )
      .replace(/\s+/gu, " ")
      .trim();
    text = { shown, folded: foldText(shown) };
    texts.set(source, text);
  }
  return text;
}

/** Reads what was not read yet, until the time is up. Many formatted messages take seconds. */
export function readUntil(
  all: readonly Findable[],
  deadline: number,
  now = () => performance.now(),
) {
  for (const { source } of all) {
    if (texts.has(source)) continue;
    if (now() >= deadline) return;
    textOf(source);
  }
}
export const isRead = ({ source }: Findable) => texts.has(source);

export const termsOf = (query: string) => foldText(query).split(/\s+/u).filter(Boolean);

/** Those that contain every word of the query, in any order and also inside longer words. */
export const find = (all: readonly Findable[], terms: readonly string[]): Findable[] =>
  terms.length
    ? all.filter(({ source }) => terms.every((term) => textOf(source).folded.includes(term)))
    : [];

const LEAD_CHARS = 48;
const EXCERPT_CHARS = 200;

/** The place around the first match, in parts that match or do not. */
export function excerpt(
  source: Findable["source"],
  terms: readonly string[],
): { text: string; match: boolean }[] {
  const { shown } = textOf(source);
  let folded = "";
  // Folding can change the length, so each folded letter knows the one it came from.
  const origin: number[] = [];
  let at = 0;
  for (const letter of shown) {
    const plain = foldText(letter);
    for (let i = 0; i < plain.length; i++) origin.push(at);
    folded += plain;
    at += letter.length;
  }
  origin.push(at);

  const matches: [from: number, to: number][] = [];
  for (const term of terms)
    for (let i = folded.indexOf(term); i >= 0; i = folded.indexOf(term, i + term.length))
      matches.push([origin[i]!, origin[i + term.length]!]);
  matches.sort(([a], [b]) => a - b);

  const first = matches[0]?.[0] ?? 0;
  const start =
    first <= LEAD_CHARS
      ? 0
      : Math.max(shown.lastIndexOf(" ", first - LEAD_CHARS) + 1, first - 2 * LEAD_CHARS);
  const end = start + EXCERPT_CHARS;
  const parts = [{ text: start ? "… " : "", match: false }];
  let done = start;
  for (const [from, to] of matches) {
    if (to <= done || from >= end) continue;
    parts.push({ text: shown.slice(done, Math.max(done, from)), match: false });
    parts.push({ text: shown.slice(Math.max(done, from), to), match: true });
    done = to;
  }
  parts.push({ text: shown.slice(done, Math.max(done, end)), match: false });
  if (shown.length > Math.max(done, end)) parts.push({ text: "…", match: false });
  return parts.filter(({ text }) => text);
}

const PAGE = 50;
/** How long reading may keep the page from answering. */
const READ_MS = 24;

function Result({
  found: { source, call },
  terms,
  assistantName,
  onChoose,
}: {
  found: Findable;
  terms: readonly string[];
  assistantName: string;
  onChoose: () => void;
}) {
  const at = timeOf(source);
  const author =
    "brief" in source
      ? "Brief"
      : "turns" in source
        ? "Outcome"
        : (source.speaker ??
          (source.role === "user" ? "You" : source.role === "error" ? "Error" : assistantName));
  return (
    <li>
      <button type="button" onClick={onChoose}>
        <span className="chat-search-origin">
          {call && <Phone role="img" aria-label="On a call" />}
          <strong>{author}</strong>
          {at !== undefined && (
            <time dateTime={new Date(at).toISOString()}>
              {formatDividerLabel({ at, newDay: true })}
            </time>
          )}
        </span>
        <span className="chat-search-excerpt" dir="auto">
          {excerpt(source, terms).map(({ text, match }, index) =>
            match ? <mark key={index}>{text}</mark> : text,
          )}
        </span>
      </button>
    </li>
  );
}

/** Finds words in the messages and calls of the open conversation. */
export function ChatSearch({
  rows,
  calls,
  outsideCalls,
  since,
  earlier,
  assistantName,
  lastQuery,
  onQuery,
  onChoose,
  onRetry,
  onClose,
}: {
  rows: readonly IdentifiedRow[];
  calls: readonly SessionCall[];
  outsideCalls: readonly OutsideCall[];
  since?: number;
  /** What is older than the rows here and not read yet. */
  earlier?: "reading" | "failed";
  assistantName: string;
  lastQuery: string;
  onQuery: (query: string) => void;
  onChoose: (found: Findable, terms: readonly string[]) => void;
  /** Reads what is older after that failed. */
  onRetry?: () => void;
  onClose: () => void;
}) {
  const field = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState(lastQuery);
  const [shown, setShown] = useState(PAGE);
  const wanted = useDeferredValue(query);
  const terms = useMemo(() => termsOf(wanted), [wanted]);
  const all = useMemo(
    () => newestFirst(findables(rows, calls, outsideCalls, since)),
    [rows, calls, outsideCalls, since],
  );
  // The newest are read first, and those that match are listed while the rest is read.
  const [progress, setProgress] = useState({});
  const read = useMemo(() => all.filter(isRead), [all, progress]);
  const complete = read.length === all.length;
  const results = useMemo(() => find(read, terms), [read, terms]);
  useEffect(() => {
    if (complete) return;
    const timer = setTimeout(() => {
      readUntil(all, performance.now() + READ_MS);
      setProgress({});
    });
    return () => clearTimeout(timer);
  }, [all, complete, progress]);
  useEffect(() => field.current?.select(), []);
  const count = results.length === 1 ? "1 result" : `${results.length} results`;

  return (
    <>
      <header className="chat-call-bar">
        <button type="button" aria-label="Back to the chat" onClick={onClose}>
          <ArrowLeft aria-hidden="true" />
        </button>
        <input
          ref={field}
          type="search"
          enterKeyHint="search"
          aria-label="Search this conversation"
          placeholder="Search this conversation"
          autoComplete="off"
          value={query}
          onChange={({ currentTarget: { value } }) => {
            setQuery(value);
            setShown(PAGE);
            onQuery(value);
          }}
          onKeyDown={(event) => {
            // Puts the keyboard of a phone away, so that the results are in view.
            if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur();
          }}
        />
      </header>
      <div className="chat-call-scroll" tabIndex={-1}>
        <div className="chat-search-results">
          <p role="status">
            {!terms.length
              ? "Finds words in the messages and calls of this conversation."
              : earlier === "failed"
                ? `${results.length ? `${count} so far. ` : ""}Earlier messages could not be read.`
                : earlier
                  ? `${results.length ? `${count} so far. ` : ""}Still reading earlier messages…`
                  : !complete
                    ? "Searching…"
                    : results.length === 0
                      ? "Nothing found in the messages and calls of this conversation."
                      : results.length === 1
                        ? count
                        : `${count}, newest first`}
          </p>
          {terms.length > 0 && earlier === "failed" && (
            <button type="button" className="chat-search-more" onClick={onRetry}>
              Try again
            </button>
          )}
          <ul>
            {results.slice(0, shown).map((found) => (
              <Result
                key={found.id}
                found={found}
                terms={terms}
                assistantName={assistantName}
                onChoose={() => onChoose(found, terms)}
              />
            ))}
          </ul>
          {results.length > shown && (
            <button
              type="button"
              className="chat-search-more"
              onClick={() => setShown(shown + PAGE)}
            >
              Show {Math.min(PAGE, results.length - shown)} more
            </button>
          )}
        </div>
      </div>
    </>
  );
}
