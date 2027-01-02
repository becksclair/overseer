import type { Database } from "bun:sqlite";
import { areNamed, type Sources } from "@overseer/protocol";
import { registerRuntimeSecret, withoutKeys } from "./diagnostic-sanitize.ts";
import { tableExists } from "./main-conversation.ts";

export const OP_RESOLVE_SECRET_TOOL_NAME = "op_resolve_secret";

/** The password store, as a source of what she says. */
const STORE = "onepassword";
/** Stands before all that came from it, in the record of a Brain thread. */
const FROM_STORE = `source="${STORE}"`;

type LookedUp = { reference: string; value: string; sessionId?: string | undefined };

/** Stands for a looked-up password in what is kept of a conversation. */
export const PASSWORD_LEFT_OUT = "[password]";

/** What was looked up, by any conversation of this process. */
const values = new Set<string>();
let found: RegExp | undefined;
/**
 * What was looked up and has only digits, such as a PIN, by the session that did. The same digits can
 * be a year or a price, so they stay out of the answer to that request and of nothing else.
 */
const numbers = new Map<string, Set<string>>();

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** A short one, such as a PIN, is part of many longer numbers and words that say nothing of it. */
const asWhole = (value: string) =>
  `${/^[\p{L}\p{N}]/u.test(value) ? String.raw`(?<![\p{L}\p{N}])` : ""}${escaped(value)}${
    /[\p{L}\p{N}]$/u.test(value) ? String.raw`(?![\p{L}\p{N}])` : ""
  }`;

/** An e-mail or web address says who or where, and a field of any name can hold one. */
const isAddress = (value: string): boolean => {
  if (/^[^\s@:/]+@[^\s@:/]+\.\p{L}{2,}$/u.test(value)) return true;
  const url = /^https?:\/\/\S+$/iu.test(value) ? URL.parse(value) : null;
  return !!url && !url.username && !url.password;
};

/**
 * From here on this value stays out of memory, recaps, logs and what is read back of older
 * conversations, or only out of its own answer if it is a number. The user name of a login is no
 * secret, and neither is an address, unless it is what the password field holds.
 */
export function keepLookedUpOut({ reference, value, sessionId }: LookedUp): void {
  const secret = value.trim();
  const field = reference.split("?")[0]!.split("/").at(-1);
  if (!secret || field === "username" || values.has(secret)) return;
  if (field !== "password" && isAddress(secret)) return;
  if (/^\d+$/u.test(secret)) {
    if (sessionId) numbers.set(sessionId, (numbers.get(sessionId) ?? new Set()).add(secret));
    return;
  }
  values.add(secret);
  found = undefined;
  registerRuntimeSecret(secret);
}

/** One can be a part of another. */
const anyOf = (secrets: Iterable<string>) =>
  new RegExp(
    [...secrets]
      .toSorted((a, b) => b.length - a.length)
      .map(asWhole)
      .join("|"),
    "gu",
  );

/** The text with each looked-up password replaced, and nothing else. */
export const withoutPasswords = (text: string): string =>
  values.size ? text.replace((found ??= anyOf(values)), PASSWORD_LEFT_OUT) : text;

/** What is kept of a conversation. */
export const withoutPasswordsAndKeys = (text: string): string =>
  withoutKeys(withoutPasswords(text));

/**
 * The same for the numbers that a session looked up, if the text is the answer to such a request:
 * then it drew on the password store in its own turn, and not only in an earlier one.
 */
export function withoutNumbers(text: string, sessionId: string, drawnOn: () => Sources): string {
  const known = numbers.get(sessionId);
  if (!known) return text;
  const sources = drawnOn();
  const isAnswer =
    areNamed(sources) && sources.some(({ ref, isCarried }) => ref === STORE && !isCarried);
  return isAnswer ? text.replace(anyOf(known), PASSWORD_LEFT_OUT) : text;
}

/** A turn of a conversation as memory has it. */
export const asRemembered = (text: string, sessionId: string, sources: Sources): string =>
  withoutPasswordsAndKeys(withoutNumbers(text, sessionId, () => sources));

/** For tests. */
export function forgetLookedUp(): void {
  values.clear();
  numbers.clear();
  found = undefined;
}

/** What a lookup gave, by the record of a Brain thread, or by what is left of it there. */
function lookedUpIn(payload: string): LookedUp | undefined {
  try {
    const { message, removed } = JSON.parse(payload);
    const text: unknown = removed?.password ?? message?.content?.[0]?.text;
    if (typeof text !== "string" || !text.includes(FROM_STORE)) return;
    // It is JSON in one pair of tags, and has no "<" of its own.
    const { reference, value } = JSON.parse(
      text.slice(text.indexOf(">") + 1, text.lastIndexOf("<")),
    );
    if (typeof reference === "string" && typeof value === "string") return { reference, value };
  } catch {
    // A refusal has no value, and one that cannot be read gives none to repeat either.
  }
}

/** Takes in what was looked up before this start, so that it also stays out from here on. */
export function recallLookedUp(database: Database): void {
  if (!tableExists(database, "brain_transcript_entries")) return;
  for (const { payload, sessionId } of database
    .query<{ payload: string; sessionId: string }, [string]>(`
      SELECT payload, voice_session_id AS sessionId FROM brain_transcript_entries
      WHERE kind = 'message' AND instr(payload, ?) > 0
    `)
    .iterate(JSON.stringify(FROM_STORE).slice(1, -1))) {
    const lookedUp = lookedUpIn(payload);
    if (lookedUp) keepLookedUpOut({ ...lookedUp, sessionId });
  }
}
