import { outsideSources } from "@overseer/brain-operator";
import type { Sources } from "@overseer/protocol";
import { READ_CONNECTED_APP } from "./connected-reads.ts";
import { PROCEDURE_SOURCE } from "./learning/discovery.ts";
import type { WebAddresses } from "./public-web-verify.ts";
import { areOnly, KEPT_BY_OWNER, PUBLIC_KINDS } from "./source-labels.ts";

const OWNERS_READING: ReadonlySet<string> = new Set([
  "call-calendar",
  "fastmail",
  "google-calendar",
  "local-files",
  "obsidian",
  "phone_calendar",
  "phone_files",
  "phone_texts",
]);
/**
 * Whether a tool gives back what somebody wrote as they wrote it, so that she did not put together an
 * address in it. Her own look into a connected app does. A script or a worker, also one that read a
 * mail or a chat, writes its answer itself, although that has the same source.
 */
const isAsWritten = (tool: string, source = "") =>
  OWNERS_READING.has(source) || tool === READ_CONNECTED_APP;
/** Notes the addresses that a tool's result gives her to open. */
export function noteAddresses(
  addresses: WebAddresses,
  tool: string,
  { source, data }: { source: string; data?: unknown },
) {
  if (source === PROCEDURE_SOURCE) addresses.learned(data);
  else if (isAsWritten(tool, source)) addresses.read(data);
}
/** What the owner keeps with Overseer itself. No label tells of it, because it is not from outside. */
const KEPT_HERE: ReadonlySet<string> = new Set(["reminders", "routines", "now_followup"]);

/** What an outside result adds to what has been read. */
export function sourcesRead(result: { source: string }): Sources {
  if (KEPT_HERE.has(result.source)) return [{ kind: "session" }];
  // A forecast has the labels of a public page, but nobody's words.
  return result.source === "weather" ? [] : outsideSources(result);
}

/**
 * The same for what decides which address she may open. A skill says how a task is done, and what she
 * learned it from is not in it, whatever that was.
 */
export const sourcesForAddresses = (result: { source: string }): Sources =>
  result.source === PROCEDURE_SOURCE ? [] : sourcesRead(result);

/** Whether something private of the owner's was read, such as their mail, notes or memories. */
export const holdsPrivate = (read: Sources) => !areOnly(read, PUBLIC_KINDS);

/**
 * Whether an address that nobody gave as it is may be opened. After a private read she could have put
 * into it what she read, and it would carry that away (ADR 0003). `ownerWords` is what the owner just
 * said.
 */
export const mayOpenUngiven = (
  url: string,
  read: Sources,
  addresses: WebAddresses,
  ownerWords = "",
) =>
  !holdsPrivate(read) ||
  addresses.isRead(url) ||
  // The evening that is free goes into the booking page, unless she read what strangers write.
  (areOnly(read, KEPT_BY_OWNER) && addresses.addsToPage(url, ownerWords));
