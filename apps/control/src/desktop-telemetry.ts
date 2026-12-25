import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import type { DesktopRouteReason } from "@overseer/provider-openai";
import { note } from "./diagnostic-note.ts";
import type { SkyCause } from "./sky-desktop-native.ts";

const kinds = [
  "route",
  "hold",
  "edge",
  "input_check",
  /** Reads made ahead of a verdict: started, used by that request, or erased. */
  "ahead",
  "request",
  "decision",
  "capture",
  "action",
  "readback",
  "retry",
  "correction",
  "cancellation",
  "delivery",
  "claim",
  "playback",
  /** One Brain request. Starts when sent, progresses at its first token, ends with its usage. */
  "model",
  "usage",
  "failure",
] as const;
const statuses = [
  "start",
  "ok",
  "historical",
  "failed",
  "cancelled",
  "verified",
  "mismatch",
  "progress",
  "final",
  "blocked",
] as const;
const routes = new Set<string>(
  Object.keys({
    read: true,
    action: true,
    instant: true,
    conversation: true,
    status: true,
    stop: true,
    uncertain: true,
    missing_handoff: true,
    disabled: true,
    stale: true,
    no_transcript: true,
    ordinary: true,
    expired: true,
  } satisfies Record<DesktopRouteReason, true>),
);
const edges = new Set(["start", "end"]);
const holds = new Set(["start", "resume", "replace", "cancel"]);
const operations = new Set(
  `observe look inspect_elements capture screenshot list_windows list_menu_commands focus_window read click double_click right_click drag
   move scroll type key keypress wait verify stop retarget replan retry cancel report activate_window
   capture_desktop capture_screen desktop_action desktop_keyboard desktop_pointer desktop_scroll
   desktop_semantic desktop_set_value desktop_toggle pointer keyboard semantic set_value toggle
   press paste hotkey press_key press_menu_command press_plan type_text element draw launch_app list_folder find_entries entry_metadata claim_revealed_file move_file rename_file`.split(
    /\s+/,
  ),
);
type Rejection = Parameters<
  NonNullable<NonNullable<OperatorToolBinding["desktop"]>["onRejected"]>
>[0];
/** Where a run first failed. Only a failure may name one, so no other event can pose as one. */
const rejections = new Set<string>(
  Object.keys({
    transport: true,
    invalid_tool: true,
    missing_tool: true,
    unknown_tool: true,
    missing_id: true,
    malformed_id: true,
    duplicate_id: true,
    missing_observation: true,
    invalid_output: true,
    raw_arguments: true,
    pi_validation: true,
    call_binding: true,
    authority: true,
    host_invoke: true,
    tool_result: true,
  } satisfies Record<Rejection, true>),
);
// Closed diagnostic vocabulary. The service reason, paths, target and any
// additional detail must never enter a trace, including on offline replay.
const refusals = new Set(
  `InvalidArguments StaleObservation SnapshotStale AmbiguousApp WindowNotFound DisplayNotFound
   UnknownCursor UnknownElement UnknownCommand ElementNotVisible PointOutsideImage ActionRequiresPhysicalInput
   ButtonAlreadyPressed ButtonDeliveryUncertain
   ActionUnsupportedForEnvironment PermissionRequired MacosAppLaunchDisabled DesktopBusy
   ComputerUseInactive ServiceUnavailable InvalidRequest SKY_CUA_INVALID_REQUEST
   SKY_CUA_INVALID_CONTEXT SKY_CUA_INVALID_ARGUMENT SKY_CUA_TARGET_UNAVAILABLE
   SKY_CUA_DUPLICATE_ACTIVE_TURN SKY_CUA_TURN_CANCELLED SKY_CUA_DEADLINE_EXCEEDED
   StaleEntry DestinationExists DuplicateAction SpeechChanged FileUnavailable DownloadUnavailable FileLimit
   UncertainChange PriorStepIncomplete ReadLimit PlanNotAllowed`.split(/\s+/u),
);
/** The adapter's own names for why the service sent nothing. Never the service's text. */
const causes = new Set<string>(
  Object.keys({
    covered: true,
    path: true,
    dialog: true,
    front: true,
    page: true,
    element: true,
    protected: true,
    modifier: true,
    shortcut: true,
    selection: true,
    focus: true,
    range: true,
    occupied: true,
    evidence: true,
    menu: true,
    command: true,
  } satisfies Record<SkyCause, true>),
);
const metrics = [
  "durationMs",
  "attempt",
  "inputTokens",
  "outputTokens",
  "cachedTokens",
  "costUsd",
] as const;
export type DesktopEvent = {
  kind: (typeof kinds)[number];
  status?: (typeof statuses)[number];
  /** Stable work and step identifiers. Never use a prompt or target as an identifier. */
  id?: string;
  stepId?: string;
  operation?: string;
  refusal?: string;
  /** Kept only beside the refusal of a blocked native step. */
  cause?: string;
} & Partial<Record<(typeof metrics)[number], number>>;

export const desktopTraceLimit = 1024 * 1024;

// Re-project even on replay. A trace file is not a trusted source of display text.
export function projectDesktopEvent(event: DesktopEvent, replay = false): DesktopEvent | undefined {
  if (
    !kinds.includes(event?.kind) ||
    (event.status !== undefined && !statuses.includes(event.status))
  )
    return;
  const safe: DesktopEvent = { kind: event.kind, status: event.status };
  const operation = event.operation ?? "";
  const allowed =
    event.kind === "route"
      ? routes
      : event.kind === "hold"
        ? holds
        : event.kind === "edge"
          ? edges
          : operations;
  if (allowed.has(operation) || (event.kind === "failure" && rejections.has(operation)))
    safe.operation = operation;
  if (
    (safe.kind === "failure" || safe.kind === "capture") &&
    safe.status === "blocked" &&
    operations.has(operation) &&
    event.refusal &&
    refusals.has(event.refusal)
  )
    safe.refusal = event.refusal;
  if (safe.kind === "capture" && safe.refusal && event.cause && causes.has(event.cause))
    safe.cause = event.cause;
  for (const key of ["id", "stepId"] as const) {
    const id = event[key];
    if (typeof id === "string" && id.length > 0 && id.length <= 256)
      safe[key] =
        replay && /^[a-f0-9]{20}$/.test(id)
          ? id
          : createHash("sha256").update(id).digest("hex").slice(0, 20);
  }
  for (const key of metrics) {
    const value = event[key];
    if (typeof value === "number" && value >= 0 && value <= Number.MAX_SAFE_INTEGER)
      safe[key] = value;
  }
  return safe;
}

/** Synthetic runs only. A missing, full or unusable trace must never affect the call. */
export function desktopTelemetry(event: DesktopEvent): void {
  const { kind, id: task, stepId: step, ...detail } = event;
  // The gateway gives the local log its routes itself, with the turn they belong to.
  if (kind !== "route")
    note(`desktop.${kind}`, { ...(task && { task }), ...(step && { step }), ...detail });
  const safe = projectDesktopEvent(event);
  if (safe) appendEvidence(safe);
}

/**
 * The words Live was given about a Mac task, which can quote the caller and name an app. They stay
 * out of the trace, in a file of their own that only a synthetic run has.
 */
export function desktopStatusEvidence(status: {
  kind: "context" | "reply";
  content: string;
}): void {
  appendEvidence({ kind: status.kind, content: status.content }, "status-replies.jsonl");
}

function appendEvidence(row: object, beside?: string): void {
  const trace = process.env.OVERSEER_DESKTOP_EVAL_TRACE;
  if (!trace || !isAbsolute(trace) || !trace.endsWith(".jsonl")) return;
  try {
    const atMs = Date.now();
    const profile = dirname(trace);
    if (
      !basename(profile).startsWith("overseer-desktop-eval-") ||
      realpathSync(dirname(profile)) !== realpathSync(tmpdir())
    )
      return;
    const directory = lstatSync(profile);
    if (
      !directory.isDirectory() ||
      (directory.mode & 0o077) !== 0 ||
      directory.uid !== process.getuid?.()
    )
      return;
    const path = beside ? join(profile, beside) : trace;
    const line = Buffer.from(JSON.stringify({ atMs, ...row }) + "\n");
    const { O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_WRONLY } = constants;
    const fd = openSync(path, O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_WRONLY, 0o600);
    try {
      const file = fstatSync(fd);
      if (
        file.isFile() &&
        file.nlink === 1 &&
        file.uid === directory.uid &&
        (file.mode & 0o077) === 0 &&
        file.size + line.length <= desktopTraceLimit
      )
        writeSync(fd, line);
    } finally {
      closeSync(fd);
    }
  } catch {
    // No errors or paths in production logs.
  }
}
