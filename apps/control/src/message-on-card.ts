import type { OutgoingChat, OutgoingMessage } from "@overseer/protocol";
import { scrubOwnerPointerText } from "./context-pointers.ts";
import type { MessageAuthor } from "./portable-mcp-pool.ts";

/**
 * How much of a message a call is given. After a compaction the voice keeps about 8,000 tokens of
 * history and is given this again, so it has to fit there next to all else that is restated. A token
 * is never less than a byte.
 */
export const MAX_MESSAGE_BYTES = 6_000;

/** A part of the message, on one line. A long one is its start and its end. */
export type CardPart = {
  what:
    | "from"
    | "to"
    | "group"
    | "cc"
    | "bcc"
    | "replyTo"
    | "files"
    | "answers"
    | "reactsTo"
    | "subject"
    | "text"
    | "plainText";
  /** How many there are, of what is a list of names. */
  count?: number;
  text: string;
  cut?: { leftOut: number; end: string };
};

/** What a message on a card says, scrubbed for a model, and who wrote it. */
export type MessageOnCard = Pick<OutgoingMessage, "hiddenCharacters" | "mayAlreadyBeSent"> & {
  parts: CardPart[];
  disappearsAfterSeconds?: number;
  /** Without one, the operator wrote it. */
  author?: MessageAuthor;
};

const bytes = (text: string) => Buffer.byteLength(JSON.stringify(text));

/** The largest length up to `most` whose text fits. */
function longest(most: number, room: number, textOf: (length: number) => string) {
  let [fits, tooLong] = [0, most + 1];
  while (tooLong - fits > 1) {
    const middle = Math.floor((fits + tooLong) / 2);
    if (bytes(textOf(middle)) <= room) fits = middle;
    else tooLong = middle;
  }
  return textOf(fits);
}

function fitted({ text, ...part }: CardPart, room: number): CardPart {
  if (bytes(text) <= room) return { ...part, text };
  const half = Math.floor(room / 2);
  // Quoted, half of a character takes more room than all of it, so neither ends in one. A part of a
  // word goes too. Not all writing has spaces, so what is longer than a word stays.
  const start = longest(text.length, half, (length) => text.slice(0, length)).replace(
    /(?<=\s)\S{1,30}$/u,
    "",
  );
  const end = longest(text.length, half, (length) => text.slice(text.length - length)).replace(
    /^\S{1,30}(?=\s)/u,
    "",
  );
  const between = text.slice(start.length, text.length - end.length);
  return { ...part, text: start, cut: { leftOut: Array.from(between).length, end } };
}

/** Cuts the longest parts, each to the same size, so that all of them fit together. */
function allFitted(parts: CardPart[]): CardPart[] {
  const room = new Map<CardPart, number>();
  let left = MAX_MESSAGE_BYTES;
  for (const [index, part] of parts.toSorted((a, b) => bytes(a.text) - bytes(b.text)).entries()) {
    const share = Math.min(bytes(part.text), Math.floor(left / (parts.length - index)));
    room.set(part, share);
    left -= share;
  }
  return parts.map((part) => fitted(part, room.get(part)!));
}

/** As the card shows it: a name alone does not say where the message goes. */
const named = (name: string | undefined, address: string | undefined) =>
  name && address ? `${name} <${address}>` : name || address || "";

const list = (what: CardPart["what"], names: string[]): CardPart[] =>
  names.length ? [{ what, count: names.length, text: names.join(", ") }] : [];

const quoted = (what: "answers" | "reactsTo", other: OutgoingChat["replyTo"]): CardPart[] =>
  other ? [{ what, text: `${other.sender}: ${other.text}` }] : [];

function partsOf(message: OutgoingMessage): CardPart[] {
  const files = list(
    "files",
    message.attachments.map(({ name }) => name),
  );
  if ("kind" in message) {
    const { kind, name, number } = message.recipient;
    const recipient = named(name, number);
    return [
      ...(message.account ? [{ what: "from" as const, text: message.account }] : []),
      ...(recipient ? [{ what: kind === "group" ? kind : ("to" as const), text: recipient }] : []),
      ...files,
      ...quoted("answers", message.replyTo),
      ...quoted("reactsTo", message.reactionTo),
      { what: "text", text: message.text },
    ];
  }
  const people = (what: "from" | "to" | "cc" | "bcc" | "replyTo") =>
    list(
      what,
      message[what].map(({ name, email }) => named(name, email)),
    );
  const { subject, text, plainText } = message;
  return [
    ...people("from"),
    ...people("to"),
    ...people("cc"),
    ...people("bcc"),
    ...people("replyTo"),
    ...files,
    { what: "subject", text: subject },
    { what: "text", text },
    ...(plainText === undefined ? [] : [{ what: "plainText" as const, text: plainText }]),
  ];
}

export function messageOnCard(message: OutgoingMessage, author?: MessageAuthor): MessageOnCard {
  const parts = partsOf(message);
  for (const part of parts)
    part.text = scrubOwnerPointerText(part.text, { preserveNewlines: true });
  const { hiddenCharacters, mayAlreadyBeSent } = message;
  return {
    parts: allFitted(parts),
    hiddenCharacters,
    mayAlreadyBeSent,
    ...("kind" in message && { disappearsAfterSeconds: message.disappearsAfterSeconds }),
    ...(author && { author }),
  };
}
