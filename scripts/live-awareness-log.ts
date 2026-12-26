/**
 * What the daemon's own diagnostics of a run settle: what was asked of her work and turned down,
 * when a lookup was over, what still goes on after a call, and whether the line slept meanwhile.
 */
import type { Database } from "bun:sqlite";
import { RUNS_NOW } from "../apps/control/src/ended-work.ts";
import { tableExists } from "../apps/control/src/main-conversation.ts";
import { alertedCard, type PhoneInboxItem } from "../packages/protocol/src/phone-inbox.ts";
import { seconds, type AwarenessCheck } from "./live-awareness-checks.ts";
import type { DeviceCallEvidence } from "./live-awareness-page.ts";
import { STANDBY_AFTER_MS } from "./voice-rehearsal.ts";
import type { CallLine } from "./voice-spend.ts";

/** One line of the log, with the fields that are read here. */
export type LogEntry = {
  type: string;
  at: string;
  session?: string;
  task?: string;
  step?: string;
  thread?: string;
  request?: number;
  outcome?: string;
  /** Of a request of hers for work. */
  providerCallId?: string;
  instruction?: string;
  /** Of a call to a connector, and of the worker that made it. */
  agentId?: string;
  tool?: string;
  durationMs?: number;
  /** Of what the live session was told. */
  kind?: string;
  delegationId?: string;
};

/** What she handed over or added to running work, and whether it was turned down. */
export type WorkRequest = { at: number; text: string; refused: boolean };

/** Every request for work on this call, with its time from the start of the call. */
export function workRequests(
  log: readonly LogEntry[],
  sessionId: string,
  startedAt: number,
): WorkRequest[] {
  const refused = new Set(
    log.flatMap(({ type, providerCallId }) => (type === "request.failed" ? providerCallId : [])),
  );
  return log.flatMap(({ type, session, at, instruction, providerCallId }) =>
    type === "request" && session === sessionId && instruction
      ? { at: Date.parse(at) - startedAt, text: instruction, refused: refused.has(providerCallId) }
      : [],
  );
}

/** When work of hers failed: a task, or a worker of one. */
export const failedRuns = (log: readonly LogEntry[]) =>
  log.flatMap(({ type, outcome, at }) =>
    type === "brain.run_end" && outcome === "failed" ? Date.parse(at) : [],
  );

/** When the worker that made a search was done with it, if it was. */
export function searchedBy(
  log: readonly LogEntry[],
  { from, to }: { from: number; to?: number },
): number | undefined {
  if (to === undefined) return;
  const search = log.findIndex(
    ({ type, tool, at, durationMs = 0 }) =>
      type === "plugin.mcp_call" &&
      tool === "search_messages" &&
      Date.parse(at) >= to &&
      durationMs >= to - from,
  );
  const { agentId } = log[search] ?? {};
  const done = log
    .slice(search + 1)
    .find((entry) => entry.type === "subagent.completed" && entry.agentId === agentId);
  return agentId && done ? Date.parse(done.at) : undefined;
}

/** Whether a run is one of a worker, which can hold up the run that waits for it. */
const isWorker = ({ thread }: LogEntry) => thread?.startsWith("subagent:") ?? false;

/**
 * Whether a run of hers still does something by itself. One that waits for a worker does not, and
 * neither does a worker with no model at work, which waits for a tool or for the owner.
 */
export function isThinking(log: readonly LogEntry[]): boolean {
  const runs = new Map<string, { start: LogEntry; models: Set<unknown>; tools: Set<unknown> }>();
  for (const entry of log) {
    const { type, task, step, request } = entry;
    if (!task) continue;
    if (type === "brain.run_start")
      runs.set(task, { start: entry, models: new Set(), tools: new Set() });
    else if (type === "brain.run_end") runs.delete(task);
    const run = runs.get(task);
    if (type === "model.start") run?.models.add(request);
    else if (type === "model.end") run?.models.delete(request);
    else if (type === "tool.start") run?.tools.add(step);
    else if (type === "tool") run?.tools.delete(step);
  }
  const open = [...runs.values()];
  const workers = new Set(open.flatMap(({ start }) => (isWorker(start) ? start.step : [])));
  return open.some(
    ({ start, models, tools }) =>
      models.size > 0 || (!isWorker(start) && ![...workers].some((step) => tools.has(step))),
  );
}

/**
 * Whether nothing goes on any more after a call but what waits for the owner at a card. `cardsUp`
 * is how many cards were up as it ended. The daemon puts those into the inbox a little later.
 */
export function waitsOnlyForOwner(
  ledger: Database,
  log: readonly LogEntry[],
  cardsUp: number,
): boolean {
  if (isThinking(log)) return false;
  const working = tableExists(ledger, "brain_worker_runs")
    ? ledger
        .query<{ task: string | null }, []>(
          `SELECT r.task_id AS task FROM brain_worker_runs r JOIN brain_subagents s USING (agent_id)
           WHERE ${RUNS_NOW}`,
        )
        .all()
        .map(({ task }) => task)
    : [];
  const cards = ledger
    .query<Pick<PhoneInboxItem, "kind" | "dedupeKey">, []>(
      "SELECT kind, dedupe_key AS dedupeKey FROM phone_inbox_items WHERE state = 'unread'",
    )
    .all()
    .filter((item) => alertedCard(item) !== undefined).length;
  if (working.length > Math.max(cards, cardsUp)) return false;
  // Of a job whose workers are done, the daemon still decides what to leave for the owner.
  return ledger
    .query<{ task: string }, []>("SELECT task_id AS task FROM job_alerts")
    .all()
    .every(({ task }) => working.includes(task));
}

/**
 * Whether the line stayed awake while a handoff was open, as it did when that was measured
 * (docs/spikes/live-standby-2026-12-14.md). An answer that comes to a sleeping line waits there
 * until the owner speaks.
 */
export function standbyChecks(
  { events, trace }: Pick<DeviceCallEvidence, "events" | "trace">,
  log: readonly LogEntry[],
  { line, startedAt, wanted }: { line: CallLine; startedAt: number; wanted: boolean },
): AwarenessCheck[] {
  const id = "awake-while-working";
  const ends = Math.max(startedAt, ...events.map(({ at }) => at));
  const words = trace.flatMap(({ type, at }) => (type.endsWith("_transcript.delta") ? at : []));
  const handoffs = events.flatMap(({ at: from, event }) => {
    if (event.type !== "session.delegation.created") return [];
    const own = (event.delegation as { id: string }).id;
    // The last thing said for it is what concluded it.
    const last = log.findLast(
      ({ type, kind, delegationId }) =>
        type === "told" && kind === "commentary" && delegationId === own,
    );
    const to = last ? Date.parse(last.at) : ends;
    const heard = [from, ...words.filter((at) => at > from && at < to), to];
    const quiet = Math.max(0, ...heard.slice(1).map((at, index) => at - heard[index]!));
    return { from, to, quiet };
  });
  const slept = events.flatMap(({ at, event }) =>
    event.type === "session.paused" && handoffs.some(({ from, to }) => at > from && at < to)
      ? seconds(at - startedAt)
      : [],
  );
  if (slept.length)
    return [
      {
        id,
        // On a live call that is a finding about GPT-Live. A rehearsal has to do as GPT-Live does.
        status: line === "live" ? "review" : "fail",
        detail: `The line went to standby at ${slept.join(", ")} with a handoff open`,
      },
    ];
  if (!wanted) return [];
  const longest = Math.max(0, ...handoffs.map(({ quiet }) => quiet));
  const [status, detail]: [AwarenessCheck["status"], string] =
    line !== "live"
      ? ["unverified", "Only a live call shows whether GPT-Live stays awake"]
      : longest > STANDBY_AFTER_MS
        ? ["pass", `It stayed awake through ${seconds(longest)} of quiet with a handoff open`]
        : ["unverified", `No handoff was open through more than ${seconds(longest)} of quiet`];
  return [{ id, status, detail }];
}
