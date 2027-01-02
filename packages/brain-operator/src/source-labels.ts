import {
  fromStored,
  sourcesSchema,
  type SourceKind,
  type Sources,
} from "@overseer/operator-contract";
import { COMPUTER_SOURCE } from "./computer-use.ts";

/** Only a verified observation has this receipt. Older fences keep their old meaning. */
export const SHOWN_RECEIPT = "owner-shown";
/** What stays out of memory. An earlier version had only this, and no labels. */
export const EXCLUDE_CAPTURE = "exclude-from-memory";

/** The outside sources that a tool result comes from, by the name in its fence. */
const KINDS: Readonly<Record<string, readonly SourceKind[]>> = {
  "google-calendar": ["calendar"],
  "call-calendar": ["calendar"],
  pa_calendar: ["calendar"],
  phone_calendar: ["calendar"],
  obsidian: ["notes"],
  obsidian_business: ["notes"],
  personal_reference: ["notes"],
  whatsapp: ["whatsapp"],
  "connector-whatsapp-connector": ["whatsapp"],
  phone_texts: ["texts"],
  phone_contacts: ["contacts"],
  fastmail: ["mail"],
  gmail: ["mail"],
  "google-contacts": ["contacts"],
  public_web: ["web"],
  places_web: ["web"],
  weather: ["location", "web"],
  nearby_places: ["location", "web"],
  "google-drive": ["files"],
  "local-files": ["files"],
  phone_files: ["files"],
  "phone-screen": ["shown"],
  "coding-worker": ["coding"],
  "t3-code": ["coding"],
  "node-repl": ["script"],
  phone_command: ["script"],
  hindsight: ["memory"],
  phone_call: ["phone"],
  outbound_errand: ["phone"],
  callback_match: ["phone"],
  owner_escalation: ["phone"],
  // The daemon's own state, and what the owner set.
  daemon: [],
  "current-model": [],
  "session-voice": [],
  "session-plan": [],
  reminders: [],
  routines: [],
  now_followup: [],
  apparition: [],
  device: [],
};

/** Never kept in memory, whatever a result says. */
const KEPT_OUT: ReadonlySet<string> = new Set([COMPUTER_SOURCE, "phone_caller", "unknown"]);

/**
 * The owner's password store. What it gave is replaced wherever a conversation is kept, so the rest
 * of the conversation is remembered. Earlier versions marked each of its results as kept out.
 */
export const PASSWORD_SOURCE = "onepassword";

/**
 * Earlier versions fenced every result of a plugin with this name, also those of a camera, a screen
 * or a password store. Without labels, nobody can tell which it was.
 */
const AMBIGUOUS: ReadonlySet<string> = new Set(["portable-mcp"]);

/** What a tool says about its own result, more exactly than the name in its fence. */
export type LabelledResult = {
  sourceLabels?: Sources;
  privateContext?: boolean;
  preserveCapture?: boolean;
};

/** What is stored next to a tool result. Pi keeps it and sends only the result to the model. */
export function resultDetails(source: string, result: object) {
  const { sourceLabels, privateContext, preserveCapture } = result as LabelledResult;
  if (KEPT_OUT.has(source)) return EXCLUDE_CAPTURE;
  if (sourceLabels !== undefined) {
    const { data } = sourcesSchema.safeParse(sourceLabels);
    return data === undefined ? EXCLUDE_CAPTURE : { sourceLabels: data };
  }
  if (privateContext === true || preserveCapture === false) return EXCLUDE_CAPTURE;
  return undefined;
}

/** What an outside tool result comes from. */
export const outsideSources = (result: { source: string }): Sources =>
  resultSources(result.source, resultDetails(result.source, result));

/** What a stored tool result comes from. One without labels is known by its fence alone. */
export function resultSources(source: string, details: unknown): Sources {
  if (source === COMPUTER_SOURCE && details === SHOWN_RECEIPT) return [{ kind: "shown" }];
  if (KEPT_OUT.has(source)) return "kept-out";
  if (source === PASSWORD_SOURCE) return [{ kind: "connector", ref: source }];
  if (details && typeof details === "object" && "sourceLabels" in details) {
    const sources = fromStored(sourcesSchema.safeParse(details.sourceLabels).data ?? "kept-out");
    // It opened or found something from before sources were recorded. Left unnamed, that would hide
    // all that she says in this thread from then on from her own later turns elsewhere.
    return sources === "unknown" ? [{ kind: "outside" }] : sources;
  }
  const kinds = KINDS[source];
  if (details === EXCLUDE_CAPTURE && !kinds?.length) return "kept-out";
  if (AMBIGUOUS.has(source)) return "unknown";
  return kinds ? kinds.map((kind) => ({ kind })) : [{ kind: "connector", ref: source }];
}
