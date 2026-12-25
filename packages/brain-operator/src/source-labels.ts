import {
  sourceLabelsSchema,
  type SourceKind,
  type SourceLabel,
  type Sources,
} from "@overseer/operator-contract";
import { COMPUTER_SOURCE } from "./computer-use.ts";

/** What an earlier version kept out of memory, because it had no labels for it. */
export const EXCLUDE_CAPTURE = "exclude-from-memory";

/** The outside sources that a tool result comes from, by the name in its fence. */
const KINDS: Readonly<Record<string, readonly SourceKind[]>> = {
  "google-calendar": ["calendar"],
  pa_calendar: ["calendar"],
  phone_calendar: ["calendar"],
  obsidian: ["notes"],
  obsidian_business: ["notes"],
  personal_reference: ["notes"],
  whatsapp: ["whatsapp"],
  "connector-whatsapp-connector": ["whatsapp"],
  fastmail: ["mail"],
  gmail: ["mail"],
  "google-contacts": ["contacts"],
  public_web: ["web"],
  places_web: ["web"],
  weather: ["location", "web"],
  nearby_places: ["location", "web"],
  "google-drive": ["files"],
  "local-files": ["files"],
  "coding-worker": ["coding"],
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

/**
 * Never kept in memory, whatever a result says. A `node-repl` cell runs in a process of its own with
 * files, network and a browser, and what earlier cells left in it. It reports nothing it opened.
 */
const KEPT_OUT: ReadonlySet<string> = new Set([
  COMPUTER_SOURCE,
  "onepassword",
  "node-repl",
  "phone_caller",
  "unknown",
]);

/** What a tool says about its own result, more exactly than the name in its fence. */
export type LabelledResult = {
  sourceLabels?: readonly SourceLabel[];
  privateContext?: boolean;
  preserveCapture?: boolean;
};

/** What is stored next to a tool result. Pi keeps it and sends only the result to the model. */
export function resultDetails(source: string, result: object) {
  const { sourceLabels, privateContext, preserveCapture } = result as LabelledResult;
  if (KEPT_OUT.has(source)) return EXCLUDE_CAPTURE;
  if (sourceLabels) {
    const { data } = sourceLabelsSchema.safeParse(sourceLabels);
    return data ? { sourceLabels: data } : EXCLUDE_CAPTURE;
  }
  if (privateContext === true || preserveCapture === false) return EXCLUDE_CAPTURE;
  return undefined;
}

/** What a stored tool result comes from. An older one is known by its fence alone. */
export function resultSources(source: string, details: unknown): Sources {
  if (KEPT_OUT.has(source)) return undefined;
  const stored = details && typeof details === "object" && "sourceLabels" in details;
  if (stored) return sourceLabelsSchema.safeParse(details.sourceLabels).data;
  const kinds = KINDS[source];
  if (details === EXCLUDE_CAPTURE && !kinds?.length) return undefined;
  return kinds ? kinds.map((kind) => ({ kind })) : [{ kind: "connector", ref: source }];
}
