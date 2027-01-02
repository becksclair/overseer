import type { Database } from "bun:sqlite";
import { registerRuntimeSecret } from "./diagnostic-sanitize.ts";
import { tableExists } from "./main-conversation.ts";

export const OP_RESOLVE_SECRET_TOOL_NAME = "op_resolve_secret";

/** Stands before all that came from the password store, in the record of a Brain thread. */
const FROM_STORE = `source="onepassword"`;

type LookedUp = { reference: string; value: string };

/** Stands for a looked-up password in what is kept of a conversation. */
export const PASSWORD_LEFT_OUT = "[password]";

/** What was looked up, by any conversation of this process. */
const values = new Set<string>();
let found: RegExp | undefined;

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** A short one, such as a PIN, is part of many longer numbers and words that say nothing of it. */
const asWhole = (value: string) =>
  `${/^[\p{L}\p{N}]/u.test(value) ? String.raw`(?<![\p{L}\p{N}])` : ""}${escaped(value)}${
    /[\p{L}\p{N}]$/u.test(value) ? String.raw`(?![\p{L}\p{N}])` : ""
  }`;

/**
 * From here on this value stays out of memory, recaps, logs and what is read back of older
 * conversations. The user name of a login is no secret, and often the owner's address.
 */
export function keepLookedUpOut({ reference, value }: LookedUp): void {
  const secret = value.trim();
  if (!secret || reference.split("?")[0]!.endsWith("/username") || values.has(secret)) return;
  values.add(secret);
  found = undefined;
  registerRuntimeSecret(secret);
}

/** The text with each looked-up password replaced, and nothing else. */
export function withoutPasswords(text: string): string {
  if (!values.size) return text;
  // One can be a part of another.
  found ??= new RegExp(
    [...values]
      .toSorted((a, b) => b.length - a.length)
      .map(asWhole)
      .join("|"),
    "gu",
  );
  return text.replace(found, PASSWORD_LEFT_OUT);
}

/** For tests. */
export function forgetLookedUp(): void {
  values.clear();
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
  for (const { payload } of database
    .query<{ payload: string }, [string]>(`
      SELECT payload FROM brain_transcript_entries WHERE kind = 'message' AND instr(payload, ?) > 0
    `)
    .iterate(JSON.stringify(FROM_STORE).slice(1, -1))) {
    const lookedUp = lookedUpIn(payload);
    if (lookedUp) keepLookedUpOut(lookedUp);
  }
}
