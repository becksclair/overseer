/**
 * Prints what the Mac app's local diagnostics log kept of a call, as a timeline: who said what, how
 * each turn was judged and routed, every tool with its arguments and outcome, errors and timings.
 *
 * Usage: bun scripts/diagnostics.ts [--last N | --session <id>] [--file <path>] [--all]
 *
 * Without a file it reads the log of the installed Mac app. `--all` also prints the events that
 * only repeat others, and whole values instead of their start.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { diagnosticsFile } from "../apps/control/src/diagnostics.ts";
import { overseerLedgerPath } from "../apps/control/src/project-directory.ts";

export type LogEvent = {
  at: string;
  t: number;
  run: string;
  seq: number;
  type: string;
  session?: string;
  task?: string;
  step?: string;
  truncated?: Record<string, { length: number; kept: number }>;
} & Record<string, unknown>;

/** Every whole event. A line cut off by a crash or still being written is counted, not guessed. */
export function parseLog(texts: readonly string[]): { events: LogEvent[]; unreadable: number } {
  const events = new Map<string, LogEvent>();
  let unreadable = 0;
  for (const text of texts)
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line) as LogEvent;
        if (typeof event.at !== "string" || typeof event.type !== "string") throw new Error();
        // A write that failed halfway is repeated in the next file.
        events.set(`${event.run}:${event.seq}`, event);
      } catch {
        unreadable++;
      }
    }
  const ordered = [...events.values()].toSorted(
    (a, b) => Date.parse(a.at) - Date.parse(b.at) || a.seq - b.seq,
  );
  return { events: ordered, unreadable };
}

export type Call = { session: string; events: LogEvent[] };

/** One entry per call, oldest first. Events without a session belong to the call they fell in. */
export function callsIn(events: readonly LogEvent[]): Call[] {
  const calls: Call[] = [];
  const latest = new Map<string, Call>();
  for (const event of events) {
    if (!event.session) continue;
    let call = latest.get(event.session);
    const started = call?.events.some(({ type }) => type === "call.start");
    if (!call || (event.type === "call.start" && started)) {
      call = { session: event.session, events: [] };
      latest.set(event.session, call);
      calls.push(call);
    }
    call.events.push(event);
  }
  for (const call of calls) {
    const from = Date.parse(call.events[0]!.at);
    const until = Date.parse(call.events.at(-1)!.at);
    const own = new Set(call.events);
    call.events = events.filter(
      (event) =>
        own.has(event) ||
        (!event.session && Date.parse(event.at) >= from && Date.parse(event.at) <= until),
    );
  }
  return calls;
}

const CLIP = 600;
/** Events whose content another event already shows. */
const REPEATED = new Set([
  "tool.start",
  "tools.bound",
  "turn.routed",
  "speech",
  "brain.admission",
  "model.start",
  "model.response",
  "report.allowed",
]);

/** On every event, and shown once or as the time of the line. */
const COMMON = new Set("at t run seq v type session task step truncated".split(" "));

type Show = (value: unknown) => string;
const ms = (value: unknown) => (typeof value === "number" ? `${Math.round(value)} ms` : "? ms");

function errorText(error: unknown): string {
  if (!error || typeof error !== "object") return String(error);
  const { name, message, code, cause } = error as Record<string, unknown>;
  const own = [name ?? "Error", code && `(${String(code)})`, message && `"${String(message)}"`];
  return own.filter(Boolean).join(" ") + (cause ? `, caused by ${errorText(cause)}` : "");
}

/** Why a task failed, as the app recorded it. The other recorded events repeat the live ones. */
const failureIn = ({ event }: LogEvent) => {
  const { type, payload } = (event ?? {}) as { type?: string; payload?: { message?: string } };
  return type === "TaskFailed" ? (payload?.message ?? "no reason given") : undefined;
};

const lines: Record<string, (event: LogEvent, show: Show) => string> = {
  turn: (e, show) =>
    `${e.role === "user" ? "Caller" : "Assistant"}: ${show(e.text)}${e.atHangUp ? " [cut off by the hang-up]" : ""}`,
  "turn.start": (e, show) =>
    `${e.role === "user" ? "Caller" : "Assistant"} starts over the other's words${e.interrupts ? `: ${show(e.interrupts)}` : ""}`,
  "turn.dropped": (e, show) => `Caller, unfinished: ${show(e.text)} [dropped: ${String(e.reason)}]`,
  "turn.verdict": (e) =>
    `  judged ${e.error ? "failed: " + errorText(e.error) : String(e.intent)}` +
    `${typeof e.confidence === "number" ? ` (${String(e.choice)} ${e.confidence.toFixed(2)})` : ""}` +
    `${e.reply ? `, reply to her ${(e.reply as { choice: string }).choice}` : ""}, ${ms(e.latencyMs)}`,
  "turn.route": (e) => `  route: ${String(e.reason)}`,
  "turn.route_failed": (e) => `  ROUTING FAILED: ${errorText(e.error)}`,
  told: (e, show) =>
    `  ${e.sent ? "" : "NOT SENT "}${e.kind === "commentary" ? "given to say" : "silent note"}: ${show(e.content)}`,
  request: (e, show) => `  ${String(e.name)}${e.instruction ? `: ${show(e.instruction)}` : ""}`,
  "request.failed": (e) => `  ${String(e.name)} FAILED: ${errorText(e.error)}`,
  "brain.action": (e, show) => `Brain ${String(e.kind)}${e.text ? `: ${show(e.text)}` : ""}`,
  "brain.run_start": (e) => `Brain run started, ${(e.tools as unknown[]).length} tools`,
  "brain.run_end": (e) =>
    `Brain run ${String(e.outcome ?? "ended")}${e.message ? `: ${String(e.message)}` : ""}`,
  "brain.run_error": (e) => `Brain run ERROR: ${errorText(e.error)}`,
  "brain.step_failed": (e) => `  step FAILED at ${String(e.stage)}: ${errorText(e.error)}`,
  "model.first_token": (e) =>
    `  model request ${String(e.request)}: first token, ${ms(e.elapsedMs)}`,
  "model.request_failed": (e) =>
    `  model request ${String(e.request)} FAILED: ${errorText(e.error)}, ${ms(e.elapsedMs)}`,
  "model.end": (e, show) => {
    const calls = (e.toolCalls as { name: string }[] | undefined) ?? [];
    return (
      `  model request ${String(e.request)}: ${String(e.stopReason)}, ${ms(e.elapsedMs)}` +
      `${e.errorMessage ? `, ERROR ${show(e.errorMessage)}` : ""}` +
      `${calls.length ? `, calls ${calls.map(({ name }) => name).join(", ")}` : ""}` +
      `${e.text ? `, says ${show(e.text)}` : ""}`
    );
  },
  "model.correction": (e) => `  model asked again: ${String(e.reason)}`,
  tool: (e, show) =>
    `  ${String(e.name)}(${show(e.args)}) -> ${String(e.outcome)}` +
    `${e.code ? ` ${String(e.code)}` : ""}${e.reason ? `: ${String(e.reason)}` : ""}, ${ms(e.durationMs)}` +
    `${e.aborted ? ", aborted" : ""}` +
    `${e.error ? `\n      error: ${errorText(e.error)}` : `\n      result: ${show(e.result)}`}`,
  "service.refused": (e) =>
    `    Mac service refused: ${String(e.code)}${e.reason ? `, "${String(e.reason)}"` : ""}`,
  "service.failed": (e) => `    Mac service FAILED: ${errorText(e.error)}`,
  "report.withheld": (e) => `  report WITHHELD${e.claim ? ` (${String(e.claim)})` : ""}`,
  "proposal.rejected": (e) => `  proposal REJECTED at ${String(e.stage)}`,
  "computer_use.speech": (e) =>
    `  Computer Use, caller speech ${String(e.phase)}${e.held ? " while held" : ""}`,
  "computer_use.run": (e) => `Mac request started, Computer Use ${String(e.mode)}`,
  "computer_use.stopped": () => "Mac request STOPPED",
  "computer_use.state": (e) =>
    `Computer Use ${e.enabled ? "on" : "off"}${e.available ? "" : ", unavailable"} (${String(e.reason)})`,
  judge: (e, show) =>
    `  judge ${show(e.questions)}: ${e.error ? `FAILED ${errorText(e.error)}` : show(e.answer)}, ${ms(e.latencyMs)}`,
  "session.event": (e, show) =>
    failureIn(e) ? `Task FAILED: ${failureIn(e)}` : `session event ${show(e.event)}`,
  error: (e) => `ERROR in ${String(e.source)}: ${errorText(e.error)}`,
  "dispatch.failed": (e) => `Dispatch FAILED: ${errorText(e.error)}`,
  "log.dropped": (e) => `${String(e.count)} events are missing here: the disk could not keep up`,
};

export function timeline({ session, events }: Call, all = false): string {
  const show: Show = (value) => {
    const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "nothing");
    return all || text.length <= CLIP
      ? text
      : `${text.slice(0, CLIP)}… [${text.length} characters, --all prints them]`;
  };
  const started = Date.parse(events[0]!.at);
  const rows = events.flatMap((event) => {
    const repeats =
      REPEATED.has(event.type) ||
      // The steps of the evaluation trace. The tool, model and Computer Use events say more.
      event.type.startsWith("desktop.") ||
      (event.type === "turn.start" && !event.interrupts) ||
      (event.type === "session.event" && !failureIn(event));
    if (repeats && !all) return [];
    const { at, type, truncated } = event;
    const detail = Object.fromEntries(Object.entries(event).filter(([key]) => !COMMON.has(key)));
    const text =
      lines[type]?.(event, show) ??
      `${type}${Object.keys(detail).length ? ` ${show(detail)}` : ""}`;
    const cut = Object.entries(truncated ?? {}).map(
      ([path, { length, kept }]) => `\n      [${path}: ${kept} of ${length} kept in the log]`,
    );
    const offset = ((Date.parse(at) - started) / 1000).toFixed(3).padStart(9);
    return [`${offset}s  ${text}${cut.join("")}`];
  });
  return [`Call ${session}, ${events[0]!.at}, version ${String(events[0]!.v)}`, ...rows].join("\n");
}

export async function read(args: string[], folder?: string): Promise<string> {
  const { values } = parseArgs({
    args,
    options: {
      last: { type: "string" },
      session: { type: "string" },
      file: { type: "string" },
      all: { type: "boolean", default: false },
    },
  });
  const last = Number(values.last ?? 1);
  if (!Number.isInteger(last) || last < 1) throw new Error("--last takes a whole number from 1");
  const directory = folder ?? (await defaultDirectory());
  const paths = values.file
    ? [values.file]
    : readdirSync(directory)
        .filter((name) => diagnosticsFile.test(name))
        .toSorted()
        .map((name) => join(directory, name));
  const { events, unreadable } = parseLog(paths.map((path) => readFileSync(path, "utf8")));
  const calls = callsIn(events).filter(
    (call) => values.session === undefined || call.session === values.session,
  );
  // A desktop that only connected has a session too. It is shown when there is nothing better.
  const real = calls.filter(({ events: own }) => own.some(({ type }) => type === "call.start"));
  const chosen = values.session === undefined ? (real.length ? real : calls).slice(-last) : calls;
  return [
    ...(chosen.length ? chosen.map((call) => timeline(call, values.all)) : ["No matching call."]),
    ...(unreadable ? [`${unreadable} incomplete line${unreadable > 1 ? "s" : ""} skipped.`] : []),
  ].join("\n\n");
}

async function defaultDirectory() {
  const { OVERSEER_DATABASE } = process.env;
  const ledger = await overseerLedgerPath({ OVERSEER_DATABASE }, true);
  return join(dirname(ledger), "diagnostics");
}

if (import.meta.main) {
  try {
    console.log(await read(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
