import type { Sources } from "@overseer/protocol";
import type { HeardResult } from "./intent.ts";
import { hasPhoneHandoff } from "./phone-handoff.ts";

type Visibility = { visual?: boolean; withheld?: boolean };
export const isKept = ({ visual, withheld }: Visibility) => !visual && !withheld;

/** Only an adjacent owner turn whose recording decision is final can accompany a spoken reply. */
export function precedingOwner<
  T extends Visibility & { role: "user" | "assistant"; recorded?: boolean },
>(turn?: T) {
  return turn?.role === "user" && turn.recorded && isKept(turn) ? turn : undefined;
}

/** What one side was heard to say, as Live timed it. */
export type Utterance = { role: "user" | "assistant"; startMs: number; endMs: number };

/** Where something reached a call: on which of its connections, and when on the clock of that. */
export type Arrival = { leg: string; startMs?: number };

/** One of the last results she was given, as a compaction restates it. */
export type KeptResult = {
  text: string;
  /** A result of a request on the call. She may restate it in another order. */
  requested?: boolean;
  /** Nothing shows yet that the owner has heard it. */
  isUnheard?: boolean;
  /** It is only what had come in so far. */
  isPartial?: boolean;
  /** It came to nothing behind a call with somebody else, who is not to hear of it. */
  isPrivate?: boolean;
  /** Whether it still stands. One that was taken back is not restated. */
  isPending?: (() => boolean) | undefined;
  /** Its parts, once they have heard one of them. */
  whole?: SplitAnswer;
};

/**
 * What is known of whether they have heard an answer. None of these means that she was given it, and
 * nothing more. "settled" ends it: they have heard it or need no word of it. "raised" means that she
 * probably told it after it was given to her to say again. "unsure" means that she may have told it
 * where nobody can read that again, and has yet to read that.
 */
export type HeardState = "settled" | "likely" | "unclear" | "raised" | "noted" | "unsure";

/** An answer that this gateway did not send, or of which it has nothing in memory any more. */
export type StoredAnswer = Pick<
  UnheardAnswer,
  | "id"
  | "about"
  | "sources"
  | "request"
  | "task"
  | "waitsForUser"
  | "needsTap"
  | "changesRule"
  | "hasDate"
  | "notesToHer"
  | "isPending"
  | "isKnown"
  | "changedSince"
  | "outcomeKnownAt"
  | "onTold"
  | "sentAt"
> & {
  turns: number;
  states: readonly HeardState[];
  onHeard: (states: readonly HeardState[]) => void;
};

/**
 * How often she reads that an answer is open at one turn of theirs after the other. A verdict that
 * is wrong each time would otherwise press her to repeat herself at every turn. Whether she has
 * told one that is kept out is harder to judge, and each note invites her to read a password out
 * again. One of which they may have heard something could be repeated, too.
 */
const maxNotes = (answer: UnheardAnswer) =>
  answer.sources === "kept-out" || isDoubted(answer) ? 1 : 3;

/** She may have told all of it: in a turn that is doubtful, or that nobody can read any more. */
export const isDoubted = ({ isUnclear, doubtful }: Pick<UnheardAnswer, "isUnclear" | "doubtful">) =>
  Boolean(isUnclear || doubtful?.size);

/** That they have not heard it is not certain, or not of all of it. */
export const isHedged = (answer: Pick<UnheardAnswer, "isUnclear" | "doubtful" | "toldInPart">) =>
  isDoubted(answer) || Boolean(answer.toldInPart?.length);

/**
 * After those notes it stays open, and she reads of it again once this many turns have gone by, then
 * twice as many, and so on. By then the talk is likely to have moved on.
 */
const TURNS_BETWEEN_NOTES = 12;

/**
 * Whether it is time for her to read that an answer is open: soon after it came, or much later. One
 * that she may have lost since is due once, and then goes on as before.
 */
export function noteDue(answer: UnheardAnswer): "soon" | "late" | undefined {
  const { sources, notes = 0, lateNotes = 0, sinceNote = 0, isLeftToHer, isLost } = answer;
  if (isLeftToHer) return;
  // What they asked her is among her own memories of the call, so she reads of it once.
  if (answer.isAsked) return notes ? undefined : "soon";
  if (notes < maxNotes(answer)) return "soon";
  if (sources === "kept-out") return;
  if (isLost) return "soon";
  if (sinceNote >= TURNS_BETWEEN_NOTES * (lateNotes + 1)) return "late";
}

/** What she said in a turn, as long as it may be used. */
type Words = () => string | undefined;

/** A turn of hers that a result proves wrong. All results that do share it. */
export type Correction = {
  words: Words;
  /** She has read once that it was wrong, and still has that. */
  isQuoted?: boolean;
};

/** What was left for her to deal with. */
export type NoteToHer = {
  /** As it stands in the result, which can tell her how to take it. */
  shown: string;
  /** Without what was added to it for her. */
  words: string;
};

/** An answer that was sent to be said and that, as far as is known, the owner has not heard. */
export type UnheardAnswer = {
  /** Names one that is not sent as an answer, so that it is followed only once. */
  id?: string;
  /** The append that carried the last part of it on this connection. */
  sentAs?: string | undefined;
  /** What it is a part of. That holds what is known of all its parts together. */
  whole?: SplitAnswer;
  about: string;
  sources: Sources;
  /**
   * What the owner asked for, one request a line if work took on several: this can answer any of
   * them. It names an answer whose own words no judge may read.
   */
  request?: string | undefined;
  /** Requests this partial answer is too early to cover, including those still pending. */
  addedAfter?: readonly string[];
  /** Turns on this connection, bound once when the answer comes. An addition can repeat a request. */
  requestedIn?:
    | {
        requests: ReadonlyMap<string, readonly object[]>;
        additions?: ReadonlySet<object>;
      }
    | undefined;
  /**
   * It is no answer, but what they asked her in these words. No work was started on it, so nothing
   * else brings it back. She gets it once silently and once as a cue, and in doubt it is let go.
   */
  isAsked?: true;
  /** The judge was not sure that they asked for anything, so it is not pressed on her. */
  isUnsure?: boolean;
  /** It says that something waits for their tap on a card, which is all that they have to know. */
  waitsForUser?: true;
  /** Nothing moves before they tap its card, so it does not help that it also waits in the app. */
  needsTap?: true;
  /** It says that a standing rule of theirs was saved, changed or removed. */
  changesRule?: true;
  /** It says by its date when something is due, where she says "today" or "tomorrow". */
  hasDate?: true;
  /** What of it was not written for them, but left for her to deal with, such as a question. */
  notesToHer?: readonly NoteToHer[] | undefined;
  /** It is such a note, in the words in which it was left. */
  isForHer?: string | undefined;
  /** What a worker was to find or do for that, if this is what it brought by itself. */
  task?: string | undefined;
  /**
   * Whether it still stands: a question that waits for its answer, which can be given on a card as
   * well, or an early result that nobody has taken back.
   */
  isPending?: (() => boolean) | undefined;
  /** Whether she has all of it among what she knows right now, besides any note about it. */
  isKnown?: (() => boolean) | undefined;
  /** What has changed since it was written that it does not know of, if anything has. */
  changedSince?: (() => string | undefined) | undefined;
  /**
   * It says what came of something that they approved, which was known from this time on. That they
   * approved it tells them nothing of that. Only what she has said since then can have.
   */
  outcomeKnownAt?: number | undefined;
  /** It asks them something, or is about a question that still waits for its answer. */
  isQuestion?: boolean;
  result?: KeptResult;
  /** Called each time that it goes out to her, and again once Live says where it put that. */
  onGiven?: ((arrival: Arrival) => void) | undefined;
  /** When it was sent to her, on whichever connection of the call. */
  sentAt?: number;
  /** Where Live put it on the session clock. Without that it has not reached her yet. */
  atMs?: number;
  /**
   * How many turns have ended since then that no judge has read for it. Endless once she may have
   * told it out of sight, until she has read that.
   */
  turns?: number;
  /** In which judgement it was last asked about. */
  judgedIn?: number;
  /** The end of her last words of which a judge has read whether she told it there. */
  readToMs?: number | undefined;
  /** The turns that a judge has read for it and that did not settle it. None is read for it twice. */
  read?: WeakSet<object>;
  /** Those of hers that it does not prove wrong. */
  compared?: WeakSet<object>;
  /** Those that may have. A judge reads them again. */
  doubtful?: Set<{ role: string; text: string }>;
  /** Where she gave a part of it, by her words there as long as they may be used. */
  toldInPart?: Words[];
  /** Which of several requests it answers, once a judge is sure of that. */
  answers?: string;
  /** The appends with its parts that Live has not confirmed. Missing once she may have lost it. */
  unread?: Set<string>;
  /** Live refused some of it, so she can neither have read nor told all of it. */
  isRefused?: true;
  /** The turn of theirs in which the judge was asked a last time whether she told it. */
  askedIn?: object;
  /**
   * A turn has more likely settled it than not. That stays so until a judge finds that none of the
   * doubtful ones has.
   */
  isLikelyTold?: true;
  /** She may have told it where nobody can read that again. */
  isUnclear?: true;
  /**
   * She has probably said that a standing rule was saved, and this says so. Told that they may not
   * have heard it, she would say it twice. So whatever later readings find, it does not come back to
   * her during the call. If it is still open, it is hers to say as they leave.
   */
  isSaidRule?: true;
  /** They would miss it if they never heard it. */
  isMissed?: boolean;
  /** On the last reading she had not spoken since it came. */
  isFresh?: boolean;
  /** On the last reading they still lacked it, for sure or perhaps. */
  wanted?: "surely" | "perhaps" | undefined;
  /** On the last reading it only confirmed that something small that they asked for was done. */
  isDone?: boolean;
  /** On the last reading it surely said nothing of its own, as a greeting does. */
  isTrivial?: boolean;
  /** What she had told them that it proves wrong. */
  corrects?: Correction;
  /** She has read all of it in a note that says so. */
  isNoted?: true;
  /** She had told it before it came. It is settled once Live has confirmed these appends with it. */
  toRead?: Set<string>;
  /** The appends of the last note about it. */
  note?: ReadonlySet<string>;
  /** How often she was told that it is open, and how many of these times were late ones. */
  notes?: number;
  lateNotes?: number;
  /** How many turns have ended since the last time. */
  sinceNote?: number;
  /** The voice model may have lost what it read of it since. */
  isLost?: true;
  /** How often Live has refused the last note. It is tried again later, and each time later still. */
  refusals?: number;
  /** The last of them was the one after which nobody can tell any more whether they heard it. */
  isNoteLast?: true;
  /** It was chosen once to be given to her to say with a reply. */
  isPressed?: true;
  /** She probably told it after it was given to her to say again. */
  wasRaised?: true;
  /** It was brought up in a silence, which is done once. */
  isRaised?: true | undefined;
  /** It was hers to say as they were leaving, which it is once. */
  wasLast?: true;
  /** Settles it on the later connection that goes on with it. */
  settleCopy?: () => void;
  /** Nothing waits on it and she knows of it, so it is hers to say or not. */
  isLeftToHer?: true | undefined;
  /** Only its arrival over their words is noted on this kind of call. Then it is let go. */
  isPassing?: boolean;
  /** It was given to her as hers to know, since a machine was on the line. */
  isKnowledge?: boolean;
  /** On some connection of the call she was told that it is open. */
  wasNoted?: true;
  /** Learns what is known of it, each time that changes, so that it can outlive this process. */
  onHeard?: ((states: readonly HeardState[]) => void) | undefined;
  /** What it learned last. */
  reported?: string;
  /** Learns that a judge found all of it told, or that they want no word of it. */
  onTold?: (() => void) | undefined;
};
type SplitAnswer = UnheardAnswer & {
  /** All of them, in their order. */
  parts: readonly UnheardAnswer[];
  /** Those that are still followed. */
  open: Set<UnheardAnswer>;
  /** Those that they have heard, or need no word of. Of the others nobody knows that. */
  told: Set<UnheardAnswer>;
};

/** Each part is judged on its own, so a result has only a few. */
const MAX_PARTS = 4;
const FENCE = /^\s*(?:```[^`]*|~~~.*)$/u;
const isNumbered = (text = "") => /^\p{N}+[.)]\s/u.test(text);
/**
 * Says by its form that it is about what comes after it: a heading, a line that ends in a colon, or
 * a numbered title that is no item of a list. A question can be one to them, so it stands alone.
 */
const isLeadIn = (text: string, next?: string) =>
  /^(?:#{1,6}\s[^\n]*|\*\*[^\n*]+\*\*)$/u.test(text) ||
  /:\**$/u.test(text) ||
  (next !== undefined && isNumbered(text) && !isNumbered(next) && !/[.!?…]\W*$|\n/u.test(text));
const isRule = (text: string) => !/[\p{L}\p{N}]/u.test(text);
/** Says by its form that it is about what comes before it: a rule, code, or a remark in brackets. */
const isAside = (text: string) =>
  isRule(text) || FENCE.test(text.split("\n", 1)[0]!) || /^\([^]*\)$/u.test(text);

const LIST_ITEM = /^(?:[-*•+]|\p{N}+[.)])\s/u;
/** The items of a list, each with the lines under it, and what stands ahead of them. */
function itemsOf(paragraph: string): string[] {
  const items: string[] = [];
  if (FENCE.test(paragraph.split("\n", 1)[0]!)) return [paragraph];
  for (const line of paragraph.split("\n"))
    if (!items.length || LIST_ITEM.test(line)) items.push(line);
    else items.push(`${items.pop()}\n${line}`);
  return items;
}

/** The text between blank lines. Those inside a block of code belong to it. */
function paragraphsOf(text: string): string[] {
  const paragraphs = [""];
  let isCode = false;
  for (const line of text.split("\n")) {
    if (FENCE.test(line)) isCode = !isCode;
    if (isCode || line.trim()) paragraphs[paragraphs.length - 1] += `${line}\n`;
    else paragraphs.push("");
  }
  return paragraphs.map((paragraph) => paragraph.trim()).filter(Boolean);
}

const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });
/** The sentences of a text, each with the space after it. Joined, they are that text again. */
export const sentencesOf = (text: string): string[] =>
  [...sentences.segment(text)].map(({ segment }) => segment);

/**
 * The parts of a result by its own blank lines and the items of its lists. One text can answer
 * several requests, and they can hear one answer and not the next. However short, each is a part of
 * its own unless its form ties it to a neighbour. Neighbours are joined until there are few enough.
 */
export function partsOf(text: string): string[] {
  const parts: string[] = [];
  let leadIn = "";
  const addToLast = (more: string) => parts.push(`${parts.pop()}\n\n${more}`);
  const paragraphs = paragraphsOf(text).flatMap(itemsOf);
  for (const [index, paragraph] of paragraphs.entries()) {
    const next = paragraphs[index + 1];
    const part = leadIn ? `${leadIn}\n\n${paragraph}` : paragraph;
    if (!leadIn && parts.length && isAside(paragraph)) addToLast(paragraph);
    else if (isLeadIn(paragraph, next) || isRule(paragraph) || (!leadIn && isAside(paragraph)))
      leadIn = part;
    else {
      parts.push(part);
      leadIn = "";
    }
  }
  if (leadIn && parts.length) addToLast(leadIn);
  else if (leadIn) parts.push(leadIn);
  while (parts.length > MAX_PARTS) {
    const sizes = parts.slice(1).map((part, index) => part.length + parts[index]!.length);
    const shortest = sizes.indexOf(Math.min(...sizes));
    parts.splice(shortest, 2, `${parts[shortest]}\n\n${parts[shortest + 1]}`);
  }
  return parts;
}

/**
 * How much of each text there is room for. A short one stays whole, and the others share what it
 * leaves.
 */
export function roomFor(
  texts: readonly string[],
  room: number,
  sizeOf = ({ length }: string) => length,
): number[] {
  const rooms = texts.map(sizeOf);
  let left = room;
  let others = texts.length;
  for (const index of [...texts.keys()].toSorted((one, other) => rooms[one]! - rooms[other]!)) {
    rooms[index] = Math.min(rooms[index]!, Math.floor(left / others));
    left -= rooms[index];
    others -= 1;
  }
  return rooms;
}

/** With fewer characters than this the start of a paragraph says nothing. */
const MIN_SHOWN = 60;

/**
 * Some of each paragraph, so that a short point behind a long one is not lost. Of more than there is
 * room for the first ones, and how many `more` there are.
 */
export function inShort(
  text: string,
  room: number,
  { mark = "", more }: { mark?: string; more: (count: number) => string },
): string {
  if (text.length <= room) return text;
  const paragraphs = paragraphsOf(text);
  const cut = (paragraph: string, to: number) =>
    paragraph.length > to ? `${paragraph.slice(0, to).trimEnd()}…${mark}` : paragraph;
  const rooms = roomFor(paragraphs, room);
  if (paragraphs.every(({ length }, index) => rooms[index]! >= Math.min(length, MIN_SHOWN)))
    return paragraphs.map((paragraph, index) => cut(paragraph, rooms[index]!)).join("\n\n");
  let left = room;
  const tooLong = paragraphs.findIndex(({ length }) => (left -= length) < 0);
  const first = tooLong > 0 ? paragraphs.slice(0, tooLong) : [cut(paragraphs[0]!, room)];
  const others = paragraphs.length - first.length;
  return [...first, ...(others ? [more(others)] : [])].join("\n\n");
}

/** With fewer characters than this a request is not recognized. */
const MIN_REQUEST = 40;

/**
 * Each request by its start and its end, because either can be only a remark. If there is not room
 * for all of them there is none, because the ones left out could be what was meant. There is also
 * none on a call with somebody else, where the operator got a handoff that she knows nothing of.
 */
export function requestsIn(request: string | undefined, room: number): string[] {
  if (request && hasPhoneHandoff(request)) return [];
  const requests = request?.split("\n") ?? [];
  const rooms = roomFor(requests, room);
  if (requests.some(({ length }, index) => rooms[index]! < Math.min(length, MIN_REQUEST)))
    return [];
  return requests.map((text, index) => {
    const third = Math.floor(rooms[index]! / 3);
    return text.length > rooms[index]!
      ? `${text.slice(0, third).trimEnd()}… …${text.slice(text.length - 2 * third).trimStart()}`
      : text;
  });
}

/** What was written for the owner, and the notes in between that were left for her. */
function withoutNotes(about: string, notes: readonly NoteToHer[] = []) {
  let rest = `\n\n${about}\n\n`;
  const found = notes.filter(({ shown }) => {
    const at = shown ? rest.indexOf(`\n\n${shown}\n\n`) : -1;
    if (at >= 0) rest = rest.slice(0, at) + rest.slice(at + 2 + shown.length);
    return at >= 0;
  });
  return { rest: rest.trim(), found };
}

/** Whether these parts of a result are not all of it. */
export const isRest = (parts: readonly UnheardAnswer[]) =>
  parts.length < (parts[0]?.whole?.parts.length ?? 1);

/** Those of one result together, in its order. */
export function byResult(answers: readonly UnheardAnswer[]): UnheardAnswer[][] {
  const those = new Set(answers);
  const results = new Map(
    answers.map((answer) => [answer.whole ?? answer, answer.whole?.parts ?? [answer]]),
  );
  return [...results.values()].map((parts) => parts.filter((part) => those.has(part)));
}

/** Characters of a result that tell what it is about, from its start and its end. */
const JUDGED_START = 1_400;
const JUDGED_END = 600;

const shortened = (text: string) =>
  text.length > JUDGED_START + JUDGED_END
    ? `${text.slice(0, JUDGED_START)} [shortened] ${text.slice(-JUDGED_END)}`
    : text;

/**
 * What the judge reads of an answer to recognise it. The words of one that is kept out, such as an
 * opened password, stay out of it. Without a request to name it by it cannot be judged. A part of a
 * result, or what one worker found, can be understood only with what was asked for. One that can
 * answer several requests is told once she has given each answer in it.
 */
export function forJudge({
  about,
  sources,
  request,
  task,
  whole,
  isForHer,
  isFresh,
  toldInPart = [],
  changedSince,
  isAsked,
  waitsForUser,
  changesRule,
  hasDate,
}: Pick<
  UnheardAnswer,
  | "about"
  | "sources"
  | "request"
  | "task"
  | "whole"
  | "isForHer"
  | "isFresh"
  | "toldInPart"
  | "changedSince"
  | "isAsked"
  | "waitsForUser"
  | "changesRule"
  | "hasDate"
>): HeardResult | undefined {
  const isPart = Boolean(whole || task);
  const isAfterHer = isFresh ? { cameAfterHerLastWords: true as const } : {};
  const inPart = [...new Set(toldInPart.flatMap((words) => words() ?? []))];
  const known = {
    ...isAfterHer,
    ...(inPart.length && { toldInPart: inPart }),
    ...(waitsForUser && { waitsForUser }),
    ...(changesRule && { changesRule }),
  };
  if (sources === "kept-out")
    return request ? { request: shortened(request), text: "(private)", ...known } : undefined;
  // They want an answer from her. She can have given it before anybody left it to her.
  if (isForHer) return { text: shortened(isForHer), askedByUser: true };
  if (isAsked) return { text: shortened(about), askedByUser: true, ...isAfterHer };
  const change = changedSince?.();
  return {
    text: shortened(about),
    ...(isPart && request && { partOfAnswerTo: shortened(request) }),
    ...(!isPart && request?.includes("\n") && { answersOneOrMoreOf: shortened(request) }),
    ...(task && { helperTask: shortened(task) }),
    ...known,
    ...(hasDate && { hasDate }),
    ...(change && { changedSince: change }),
  };
}

/** It no longer stands: a question was answered, on a card or by voice, or a result taken back. */
const isAnswered = ({ isPending }: UnheardAnswer) => isPending?.() === false;

/** Live has confirmed every part of it. It may not say which one it refused. */
export const isRead = ({ unread }: UnheardAnswer) => unread?.size === 0;

/** As far as is known, she has told it, though nothing is sure of that. */
export const isProbablyTold = ({
  isLikelyTold,
  isSaidRule,
}: Pick<UnheardAnswer, "isLikelyTold" | "isSaidRule">) => Boolean(isLikelyTold || isSaidRule);

/** She has read or been told that it is open. */
const isReminded = (answer: UnheardAnswer) =>
  Boolean(answer.notes || answer.isRaised || answer.isLeftToHer);

function statesOf(answer: UnheardAnswer): HeardState[] {
  if (isReminded(answer)) answer.wasNoted = true;
  return [
    ...(answer.isLikelyTold ? (["likely"] as const) : []),
    ...(isHedged(answer) ? (["unclear"] as const) : []),
    ...(answer.wasRaised ? (["raised"] as const) : []),
    ...(answer.wasNoted ? (["noted"] as const) : []),
    ...(answer.turns === Infinity ? (["unsure"] as const) : []),
  ];
}

/** What is known of a result by its open parts. After a restart it is one again, told in part. */
function statesOfParts({ open, told }: SplitAnswer): HeardState[] {
  if (!open.size) return ["settled"];
  const parts = [...open].map(statesOf);
  const all = (state: HeardState) => parts.every((states) => states.includes(state));
  const any = (state: HeardState) => parts.some((states) => states.includes(state));
  return [
    ...(all("likely") ? (["likely"] as const) : []),
    ...(told.size || any("unclear") || any("likely") ? (["unclear"] as const) : []),
    ...(all("raised") ? (["raised"] as const) : []),
    ...(all("noted") ? (["noted"] as const) : []),
    ...(any("unsure") ? (["unsure"] as const) : []),
  ];
}

function report(answer: UnheardAnswer, states: readonly HeardState[] = statesOf(answer)): void {
  if (answer.whole) return report(answer.whole, statesOfParts(answer.whole));
  const known = states.join();
  if (answer.reported === known) return;
  answer.reported = known;
  answer.onHeard?.(states);
}

/** What the last note said of it did not reach her whole. */
function forgetNote(answer: UnheardAnswer): void {
  delete answer.wasNoted;
  delete answer.note;
  delete answer.isNoted;
  delete answer.isNoteLast;
  delete answer.notes;
  delete answer.isRaised;
  delete answer.wasLast;
  delete answer.isLeftToHer;
  if (answer.corrects) answer.corrects.isQuoted = false;
}

/** Whether she spoke from `fromMs` to `toMs` with none of their words over hers: they heard that. */
function saidInAGap(heard: readonly Utterance[], fromMs: number, toMs: number) {
  const hers = heard.filter(
    ({ role, startMs }) => role === "assistant" && startMs >= fromMs && startMs < toMs,
  );
  return (
    hers.length > 0 &&
    !hers.some((said) =>
      heard.some(
        ({ role, startMs, endMs }) =>
          role === "user" && startMs < said.endMs && said.startMs < endMs,
      ),
    )
  );
}

/**
 * What she was given to say on a call, from the moment it is sent until the owner has heard it.
 * That Live took an answer does not mean that she said it: what arrives over their words, over her
 * own, or right before they speak is often passed over.
 */
export class UnheardAnswers {
  /** Oldest first. */
  readonly #answers = new Set<UnheardAnswer>();
  /** What was said while a result waited for its place among it. */
  #heard: Utterance[] = [];
  /** By the turn of hers. */
  #corrections = new Map<object, Correction>();
  /** When she was last given one, or anything else that can have changed what one says. */
  newestAt = 0;

  /** She was given something newer than all that is open. */
  gaveNewer(): void {
    this.newestAt = Date.now();
  }

  /** The parts of one that is kept out are told apart by nothing, and a question is one thing. */
  sent(id: string | undefined, answer: UnheardAnswer): void {
    answer.sentAt ??= Date.now();
    this.newestAt = Math.max(this.newestAt, answer.sentAt);
    answer.sentAs = id;
    const { about, sources, isQuestion, isPassing, notesToHer } = answer;
    const isWhole = isPassing || isQuestion || sources === "kept-out";
    const { rest, found } = withoutNotes(about, isWhole ? [] : notesToHer);
    if (found.length && !rest) answer.isForHer = found[0]!.words;
    const own = isWhole || !rest ? [] : partsOf(rest);
    if (own.length + found.length > 1) {
      const parts = [
        ...own.map((text): UnheardAnswer => Object.assign({}, answer, { about: text })),
        ...found.map(({ shown, words }): UnheardAnswer =>
          Object.assign({}, answer, { about: shown, isForHer: words }),
        ),
      ];
      const whole: SplitAnswer = Object.assign(answer, {
        parts,
        open: new Set(parts),
        told: new Set<UnheardAnswer>(),
      });
      for (const part of parts) {
        part.whole = whole;
        this.#answers.add(part);
      }
      report(whole, statesOfParts(whole));
      return;
    }
    this.#answers.add(answer);
    report(answer, isPassing ? ["settled"] : undefined);
  }

  /** They asked her this, up to `atMs`. It is hers to answer as long as `isPending`. */
  asked(turn: { text: string }, atMs: number, isPending: () => boolean, isUnsure: boolean): void {
    const about = turn.text;
    const requestedIn = new Map([[about, [turn]]]);
    this.#answers.add({
      about,
      sources: [],
      isAsked: true,
      isUnsure,
      atMs,
      turns: 0,
      isPending,
      requestedIn: { requests: requestedIn },
    });
  }

  /** Those of which nobody has looked up yet where they were asked for. */
  unbound(): UnheardAnswer[] {
    return [...this.#answers].filter(({ requestedIn }) => !requestedIn);
  }

  /** Tells whoever keeps it what a judge or a note has changed. */
  report(): void {
    for (const answer of this.#answers) if (!answer.isPassing) report(answer);
  }

  /** Live took this append. */
  confirmed(id: string): void {
    for (const answer of this.#answers) {
      answer.unread?.delete(id);
      if (answer.toRead?.delete(id) && !answer.toRead.size) this.settle(answer);
    }
  }

  /**
   * She had said it before it came. What was said stays said, and a later reading, further from her
   * words, could doubt it. So nothing of it is open once it is with her, in case it adds to that. Of
   * one in several parts she may have told only some: they are followed by themselves.
   */
  saidBefore(answer: UnheardAnswer): void {
    answer.toRead = new Set(answer.note);
  }

  /**
   * Live refused all or a part of it, which never reached her. She can still be given it once. A
   * refused note counts for nothing: if she has read the answer itself, only the reminder is due.
   * Returns whether that is seen to here.
   */
  refused(id: string): boolean {
    let isFollowed = false;
    for (const answer of this.#answers) {
      const isNote = answer.note?.has(id) === true;
      if (answer.sentAs !== id && !answer.unread?.has(id) && !isNote) continue;
      isFollowed ||= !answer.isPassing;
      const { result } = answer.whole ?? answer;
      if (result) result.isUnheard = true;
      if (isNote && answer.isNoteLast) {
        // She has not read it after all.
        forgetNote(answer);
        answer.refusals = (answer.refusals ?? 0) + 1;
        answer.sinceNote = 0;
        answer.isRefused = true;
        answer.turns = Infinity;
        continue;
      }
      if (isNote) {
        forgetNote(answer);
        if (isRead(answer) || answer.isAsked) continue;
      }
      if (answer.isPassing || isAnswered(answer)) this.letGo(answer);
      // A note has given it to her all the same.
      else if (isReminded(answer)) this.#follow(answer);
      else {
        answer.isRefused = true;
        answer.turns = Infinity;
      }
    }
    this.report();
    return isFollowed;
  }

  /** What she says from now on shows whether they hear it. She has it from a note. */
  #follow(answer: UnheardAnswer): void {
    answer.turns = 0;
    answer.atMs ??= -Infinity;
    delete answer.unread;
    delete answer.isRefused;
    delete answer.askedIn;
  }

  /**
   * She has read that they may not have heard it, which nobody can tell any more. They began to
   * speak at `atMs`, and she can tell it only after that.
   */
  notedLast(answer: UnheardAnswer, atMs: number): void {
    this.noted(answer, "soon");
    this.#follow(answer);
    answer.atMs = atMs;
    // No silence is broken for it any more.
    Object.assign(answer, { isUnclear: true, isRaised: true, isNoteLast: true });
  }

  /** She has read at a turn of theirs that it is open. */
  noted(answer: UnheardAnswer, due: ReturnType<typeof noteDue>): void {
    answer.notes = (answer.notes ?? 0) + 1;
    if (due === "late") answer.lateNotes = (answer.lateNotes ?? 0) + 1;
    answer.sinceNote = 0;
    delete answer.isLost;
    delete answer.isNoteLast;
  }

  /** Live says where on its clock it put this append. Returns what that carried. */
  placed(id: string, atMs: number): UnheardAnswer[] {
    const placed = [...this.#answers].filter(({ sentAs }) => sentAs === id);
    for (const answer of placed) answer.atMs = atMs;
    return placed;
  }

  heard(said: Utterance): void {
    if (this.#answers.size) this.#heard.push(said);
  }

  /**
   * `count` turns have ended at `endMs`, and `visible` of the last ones can be read again. Once some
   * cannot be that no judge has read for an answer, she may have told it there, or not. She reads
   * that if she was never reminded of it (`unreminded`), and it stays open. The same goes for one
   * that Live never placed.
   */
  followed(endMs: number, count: number, visible: number): void {
    for (const answer of this.#answers) {
      if (answer.atMs !== undefined && answer.atMs >= endMs) continue;
      answer.sinceNote = (answer.sinceNote ?? 0) + count;
      if (answer.isRefused) continue;
      answer.turns = (answer.turns ?? 0) + count;
      if (answer.turns <= visible) continue;
      if (answer.isPassing || answer.isAsked || isAnswered(answer)) this.letGo(answer);
      else if (isReminded(answer) || answer.isSaidRule) {
        answer.isUnclear = true;
        answer.turns = 0;
      } else answer.turns = Infinity;
    }
  }

  /** Those that she may have told out of sight and of which she was never reminded. */
  unreminded(visible: number): UnheardAnswer[] {
    return [...this.#answers].filter(
      (answer) =>
        (answer.turns ?? 0) > visible &&
        (answer.sinceNote ?? 0) >= TURNS_BETWEEN_NOTES * (answer.refusals ?? 0) &&
        !isReminded(answer) &&
        !answer.isSaidRule &&
        !answer.isPassing &&
        !isAnswered(answer),
    );
  }

  /** What she was given and, as far as is known, somebody still waits to hear, oldest first. */
  awaited(): UnheardAnswer[] {
    return [...this.#answers].filter(
      (answer) =>
        !answer.isPassing && !answer.isAsked && !isProbablyTold(answer) && !isAnswered(answer),
    );
  }

  /** Open word of a standing rule that she has probably said. No reading may have it again. */
  saidRules(): UnheardAnswer[] {
    return [...this.#answers].filter(({ changesRule, isSaidRule }) => changesRule && isSaidRule);
  }

  letGo(answer: UnheardAnswer): void {
    this.#answers.delete(answer);
    answer.whole?.open.delete(answer);
    report(answer, ["settled"]);
  }

  /**
   * Those that arrived strictly between their first and last word, except one that she then said in
   * a gap of theirs: two phrases with a short pause between them are one turn. `only` looks at that
   * one alone, whose place Live gave after the turn had closed.
   */
  arrivedOver(
    turn: { startMs: number; endMs: number },
    only?: readonly UnheardAnswer[],
  ): UnheardAnswer[] {
    const over: UnheardAnswer[] = [];
    let isWaiting = false;
    for (const answer of only ?? [...this.#answers]) {
      const { atMs } = answer;
      if (atMs === undefined || atMs >= turn.endMs) {
        isWaiting = true;
        continue;
      }
      if (answer.isPassing) this.settle(answer);
      if (isAnswered(answer) || answer.isRefused) continue;
      if (atMs > turn.startMs && !saidInAGap(this.#heard, atMs, turn.endMs)) over.push(answer);
    }
    if (!only && !isWaiting) this.#heard = [];
    return over;
  }

  /**
   * Those that reached her before `ms`, that somebody may be waiting for, and for which every turn
   * was read or is among the `visible` last ones. A silence is broken once for each, and never for
   * one that is kept out: nobody should hear a password read out into a quiet room. What was left
   * for her to deal with is not theirs to hear either. While they `wait` for something else the
   * silence is broken anyway, so there it is no matter if one was brought up before. But what may
   * be no question does not take the place of how the work stands.
   */
  before(ms: number, visible: number, at: "turn" | "silence" | "wait"): UnheardAnswer[] {
    return [...this.#answers].filter(
      (answer) =>
        answer.atMs !== undefined &&
        answer.atMs < ms &&
        (answer.turns ?? 0) <= visible &&
        !(answer.isAsked && answer.isRaised) &&
        (at === "turn" ||
          ((at === "wait" ? !answer.isUnsure : !answer.isRaised) &&
            !answer.isLeftToHer &&
            !isProbablyTold(answer) &&
            !answer.isForHer &&
            answer.sources !== "kept-out")) &&
        !answer.isRefused &&
        !answer.isPassing &&
        !isAnswered(answer),
    );
  }

  /**
   * Whether a verdict on it still counts. A Reset, another verdict or a card may have taken it
   * meanwhile, or Live has refused some of it.
   */
  has(answer: UnheardAnswer): boolean {
    return this.#answers.has(answer) && !isAnswered(answer) && !answer.isRefused;
  }

  /**
   * They have probably heard it, which is no more than that. No note calls it unheard any more. If
   * it never turns out to be told, she reads that once at last, whatever she read before she told it.
   */
  leansTold(answer: UnheardAnswer): void {
    if (answer.isLikelyTold) return;
    answer.isLikelyTold = true;
    if (answer.isRaised) answer.wasRaised = true;
    delete answer.notes;
    delete answer.isRaised;
    delete answer.wasNoted;
  }

  /**
   * It proves this turn of hers wrong. That it sounds like something she has told says nothing then,
   * until she has read that those words were wrong and may have put them right.
   */
  provesWrong(answer: UnheardAnswer, turn: object, words: Words): void {
    const correction = this.#corrections.get(turn) ?? { words };
    this.#corrections.set(turn, correction);
    answer.corrects = correction;
    delete answer.isLikelyTold;
    delete answer.isSaidRule;
    if (correction.isQuoted) return;
    delete answer.isUnclear;
    delete answer.doubtful;
  }

  /**
   * A judge has read these turns for it, and none of them has settled it. The `doubtful` ones may
   * have, so they are read again. If she gave a part of it in one of hers, that stays known, and
   * the rest is open.
   */
  readTurns(
    answer: UnheardAnswer,
    turns: readonly { role: string; text: string }[],
    { doubtful, inPart }: { doubtful: ReadonlySet<object>; inPart: readonly Words[] },
  ): void {
    const read = (answer.read ??= new WeakSet());
    const doubts = (answer.doubtful ??= new Set());
    const wasDoubtful = doubts.size > 0;
    for (const turn of turns)
      if (doubtful.has(turn)) doubts.add(turn);
      else {
        doubts.delete(turn);
        read.add(turn);
      }
    // On a new connection the same turn is another object.
    for (const old of doubts)
      if (
        !turns.includes(old) &&
        turns.some(({ role, text }) => role === old.role && text === old.text)
      )
        doubts.delete(old);
    if (wasDoubtful && !doubts.size) delete answer.isLikelyTold;
    if (inPart.length) answer.toldInPart = [...(answer.toldInPart ?? []), ...inPart];
  }

  /** A judge has read the first `turns` of those since it came, and found it told in none. */
  readIn(answer: UnheardAnswer, turns: number): void {
    if (answer.turns !== Infinity) answer.turns = Math.max(0, (answer.turns ?? 0) - turns);
  }

  /** They have heard it, or need no word of it. */
  settle(answer: UnheardAnswer): void {
    const { whole } = answer;
    whole?.told.add(answer);
    this.letGo(answer);
    const { result, onTold } = whole ?? answer;
    if (result && whole) result.whole = whole;
    if (whole && whole.told.size < whole.parts.length) return;
    if (result) result.isUnheard = false;
    onTold?.();
  }

  /** The same, where the call has it by now: a later connection can have gone on with it. */
  settleLatest(answer: UnheardAnswer): void {
    if (answer.settleCopy) answer.settleCopy();
    else this.settle(answer);
  }

  clear(): void {
    for (const answer of this.#answers) this.letGo(answer);
    this.#heard = [];
    this.#corrections.clear();
  }

  /**
   * The voice model may have lost what it read, so each is told in full once more. One that is kept
   * out is not: each time would invite her to say it.
   */
  forgetNotes(): void {
    for (const answer of this.#answers) {
      delete answer.unread;
      delete answer.toRead;
      delete answer.note;
      delete answer.isNoted;
      delete answer.refusals;
      answer.isLost = true;
    }
    for (const correction of this.#corrections.values()) correction.isQuoted = false;
  }

  /** For a new connection of the same call, whose clock is another one and which has read nothing. */
  carried(): UnheardAnswers {
    const next = new UnheardAnswers();
    next.#corrections = this.#corrections;
    next.newestAt = this.newestAt;
    const copies = new Map<UnheardAnswer, UnheardAnswer>();
    for (const answer of this.#answers) {
      if (answer.isPassing) continue;
      const copy: UnheardAnswer = {
        ...answer,
        sentAs: undefined,
        atMs: -Infinity,
        readToMs: undefined,
        judgedIn: undefined,
        requestedIn: undefined,
        isLeftToHer: undefined,
        doubtful: new Set(answer.doubtful),
      };
      next.#answers.add(copy);
      copies.set(answer, copy);
      answer.settleCopy = () => next.settleLatest(copy);
    }
    const wholes = new Set([...this.#answers].flatMap(({ whole }) => whole ?? []));
    for (const old of wholes) {
      const whole: SplitAnswer = {
        ...old,
        parts: old.parts.map((part) => copies.get(part) ?? part),
        open: new Set([...old.open].map((part) => copies.get(part)!)),
        told: new Set(old.told),
      };
      for (const part of whole.open) part.whole = whole;
    }
    for (const answer of next.#answers) report(answer);
    // What the old connection still hears about its own copy says nothing about the new one.
    for (const answer of this.#answers) delete (answer.whole ?? answer).onHeard;
    next.forgetNotes();
    return next;
  }

  /**
   * The same after a restart, from what was stored of them. One of which she was told counts as told
   * of once, so that a daemon that restarts often does not make her repeat herself.
   */
  static restored(answers: readonly StoredAnswer[]): UnheardAnswers {
    const next = new UnheardAnswers();
    for (const answer of answers) next.follow(answer, -Infinity);
    // What else she was given until then is not known here.
    next.newestAt = Date.now();
    return next;
  }

  /** What is followed under this `id` and still open, in its parts. */
  followedAs(id: string): UnheardAnswer[] {
    return [...this.#answers].filter((answer) => answer.id === id && this.has(answer));
  }

  /** From here on, one that she has by another way than an append that carries it. */
  follow({ states, turns, ...answer }: StoredAnswer, atMs: number): void {
    if (answer.id !== undefined && [...this.#answers].some(({ id }) => id === answer.id)) return;
    const isNoted = states.includes("noted");
    this.sent(undefined, {
      ...answer,
      atMs,
      turns: states.includes("unsure") ? Infinity : turns,
      reported: states.join(),
      ...(states.includes("likely") && { isLikelyTold: true }),
      ...(states.includes("unclear") && { isUnclear: true }),
      ...(states.includes("raised") && { wasRaised: true }),
      ...(isNoted && { notes: 1, isRaised: true }),
    });
  }
}
