/**
 * What the daemon's own diagnostics of a run settle: what was asked of her work and turned down,
 * when a lookup was over, what still goes on after a call, and whether the line slept meanwhile.
 */
import type { Database } from "bun:sqlite";
import { RUNS_NOW } from "../apps/control/src/ended-work.ts";
import { LOOK_FIELD } from "../apps/control/src/purchase-order.ts";
import { tableExists } from "../apps/control/src/main-conversation.ts";
import { wholeReply } from "../apps/control/src/voice-note.ts";
import { alertedCard, type PhoneInboxItem } from "../packages/protocol/src/phone-inbox.ts";
import { seconds, type AwarenessCheck } from "./live-awareness-checks.ts";
import type { DeviceCallEvidence } from "./live-awareness-page.ts";
import type { Appended } from "./live-awareness-tap.ts";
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
  /** Of the words of one side, and of what the daemon decided to do about them. */
  role?: string;
  startMs?: number;
  acted?: boolean;
  heldBack?: string;
  /** How long it took to decide. */
  latencyMs?: number;
  /** Of a request of hers for work. */
  name?: string;
  providerCallId?: string;
  instruction?: string;
  /** Why a request failed. */
  error?: { message?: string };
  /** What work was asked to do. */
  text?: string;
  /** Of a call to a connector, and of the worker that made it. */
  agentId?: string;
  tool?: string;
  durationMs?: number;
  /** How what was said reached her work: `steer` puts it into work that runs. */
  delivery?: string;
  /** Of a tool of the worker's: what it was given and what came of it. */
  args?: { reminderId?: string; target?: string };
  result?: { changed?: boolean };
  /** Of what the live session was told. */
  kind?: string;
  delegationId?: string;
  sent?: boolean;
  /** Of a result that she was given: `partial` while more of the work goes on. */
  status?: string;
  /** The first and the last thing that went out with it on that session. Older logs do not say. */
  appends?: { first: number; last: number };
  providerSessionId?: string;
};

/** What she handed over or added to running work. Its times are those of the log. */
export type WorkRequest = {
  at: number;
  text: string;
  /** It was turned down, so that nothing came of it. */
  refused: boolean;
  /** It asked for no work, but silently for background on what was mentioned. */
  isBackground?: boolean;
  /** When work on it failed, or may have. */
  failed?: readonly number[];
  /** What the work on it answered in the end. */
  ended?: { at: number; text: string };
};

type LedgerEvent = {
  type: string;
  at: number;
  taskId?: string;
  payload?: Record<string, unknown> | null;
};

const STARTS_WORK = "delegate_to_operator";
/** Asks silently for background on what the owner mentioned, and for no work. */
const BACKGROUND = "prepare_context";
const GIVEN = "call.result_given";
const timeOf = ({ at }: LogEntry) => Date.parse(at);

/** Her requests for work on this call, and the one that began the work each belongs to. */
function spokenRequests(log: readonly LogEntry[], sessionId: string) {
  const failures = log.filter(({ type }) => type === "request.failed");
  let work: { entry: LogEntry; index: number } | undefined;
  return log.flatMap((entry, index) => {
    const { type, session, instruction, name, providerCallId } = entry;
    if (type !== "request" || session !== sessionId || !instruction) return [];
    const failure = failures.find((failed) => failed.providerCallId === providerCallId);
    // Often only the receipt was lost (`AcknowledgementFailed`), and it names what became of it.
    const receipt = /^The (\w+) acknowledgement did not reach/u.exec(failure?.error?.message ?? "");
    const status = receipt?.[1];
    const refused = failure !== undefined && (!status || /_refused$|^not_/u.test(status));
    const unsure = status?.endsWith("_unconfirmed") ?? false;
    const own = { entry, index };
    if (name === STARTS_WORK && !refused) work = own;
    return { entry, refused, unsure, work: name === "steer_operator" && !refused ? work : own };
  });
}

/**
 * The task of the ledger that a request began: the first one taken up after it, and before the next
 * request that began work. What was taken up later is the work of that one.
 */
function taskOf(
  ledger: readonly LedgerEvent[],
  requests: ReturnType<typeof spokenRequests>,
  request: LogEntry,
) {
  const from = timeOf(request);
  const next = requests.find(
    ({ entry, refused }) => entry.name === STARTS_WORK && !refused && timeOf(entry) > from,
  );
  const until = next ? timeOf(next.entry) : Infinity;
  return ledger.find(({ type, at }) => type === "TaskAccepted" && at >= from && at < until)?.taskId;
}

/** What a task that is over left to tell. It can be only what was left for her voice. */
export const resultText = ({ payload }: Pick<LedgerEvent, "payload">) =>
  wholeReply(
    (payload?.summary ?? payload?.message) as string | undefined,
    payload?.forVoice as string | undefined,
  );

/** What a task answered with, the first time that it was done after `since`. */
export function endOf(
  ledger: readonly LedgerEvent[],
  task: string | undefined,
  since: number,
): WorkRequest["ended"] {
  const done = ledger.find(
    ({ type, at, taskId }) =>
      type === "TaskCompleted" && task !== undefined && taskId === task && at >= since,
  );
  return done && { at: done.at, text: resultText(done) };
}

/** What was said to the live session with the ID of a request, for her to say. */
const saidFor = (log: readonly LogEntry[], id: string | undefined) =>
  log.flatMap((entry, index) =>
    entry.type === "told" &&
    entry.kind === "commentary" &&
    entry.sent !== false &&
    entry.delegationId === id
      ? { at: timeOf(entry), index }
      : [],
  );

/** Every request for work on this call. `ledger` has the tasks that came of what was spoken. */
export function workRequests(
  log: readonly LogEntry[],
  ledger: readonly LedgerEvent[],
  sessionId: string,
): WorkRequest[] {
  const requests = spokenRequests(log, sessionId);
  return requests.map(({ entry, refused, unsure, work }) => {
    const request: WorkRequest = {
      at: timeOf(entry),
      text: entry.instruction!,
      refused,
      isBackground: entry.name === BACKGROUND,
    };
    if (!work) return request;
    const task = log
      .slice(work.index)
      .find(({ type, text }) => type === "brain.action" && text === work.entry.instruction)?.task;
    const threads = new Set(
      log.flatMap(({ type, task: of, agentId }) =>
        type === "subagent.spawn" && of === task ? `subagent:${agentId}` : [],
      ),
    );
    const accepted = taskOf(ledger, requests, work.entry);
    const failed = [
      ...(unsure ? [request.at] : []),
      ...log.flatMap((run) =>
        run.type === "brain.run_end" &&
        run.outcome === "failed" &&
        task !== undefined &&
        (run.task === task || threads.has(run.thread ?? ""))
          ? timeOf(run)
          : [],
      ),
      ...ledger.flatMap(({ type, at, taskId }) =>
        type === "TaskFailed" && accepted !== undefined && taskId === accepted ? at : [],
      ),
    ];
    // One that was turned down began nothing, so the next task is that of another request.
    const ended = refused ? undefined : endOf(ledger, accepted, request.at);
    return Object.assign(request, { failed, ended });
  });
}

/** The ID of the request that began a task of the ledger, which what came of it is given under. */
function requestOf(
  log: readonly LogEntry[],
  ledger: readonly LedgerEvent[],
  sessionId: string,
  taskId: string | undefined,
) {
  const requests = spokenRequests(log, sessionId);
  return requests.find(
    ({ entry, refused }) =>
      entry.name === STARTS_WORK &&
      !refused &&
      taskId !== undefined &&
      taskOf(ledger, requests, entry) === taskId,
  )?.entry.providerCallId;
}

/** When she was given the result that a task of the ledger ended with, if the log shows it. */
export function resultGiven(
  log: readonly LogEntry[],
  ledger: readonly LedgerEvent[],
  sessionId: string,
  { taskId, at }: { taskId?: string; at: number },
): number | undefined {
  const id = requestOf(log, ledger, sessionId, taskId);
  if (id === undefined) return;
  const named = log.flatMap((entry) =>
    entry.type === GIVEN && entry.delegationId === id ? timeOf(entry) : [],
  );
  // The log names it right after it went out.
  return [...saidFor(log, id).map((said) => said.at), ...named]
    .toSorted((a, b) => a - b)
    .find((given) => given >= at);
}

const withoutSpaces = (text: string) => text.replaceAll(/\s+/gu, "");

/** What went out to her voice. */
type Sent = Pick<Appended, "providerSessionId" | "eventId" | "content">;

/** What went out to her voice with a result, part by part, if the log says which that was. */
const partsOf = ({ appends, providerSessionId }: LogEntry, sent: readonly Sent[]) =>
  sent.flatMap((part) => {
    // Every session counts from one.
    if (!appends || part.providerSessionId !== providerSessionId) return [];
    const count = Number(part.eventId.slice(part.eventId.lastIndexOf("_") + 1));
    return count >= appends.first && count <= appends.last ? withoutSpaces(part.content) : [];
  });

/** Whether a text goes on with these parts, right after each other, up to its end. */
const goesOnWith = ([part, ...later]: readonly string[], text: string): boolean =>
  part !== undefined &&
  (part.includes(text) || (text.startsWith(part) && goesOnWith(later, text.slice(part.length))));

/**
 * Whether what went out in one go holds a text word for word. A long one goes out in several parts,
 * and words that say so stand before the first and the last.
 */
const holds = (parts: readonly string[], text: string) =>
  parts.some((part, index) => {
    if (part.includes(text)) return true;
    let length = Math.min(part.length, text.length - 1);
    while (length > 0 && !part.endsWith(text.slice(0, length))) length--;
    return length > 0 && goesOnWith(parts.slice(index + 1), text.slice(length));
  });

/**
 * When the voice was given what a message in the chat tells, which stands there from `at`. The work
 * writes it first. If more of the work goes on, she can be given it before the end, and what went
 * out then has it word for word. Otherwise she is given it once the task is over. `givenFrom` is when
 * she can have had it already, where an older log does not say what went out with something earlier.
 */
export function messageGiven(
  log: readonly LogEntry[],
  ledger: readonly LedgerEvent[],
  sessionId: string,
  at: number,
  appended: readonly Sent[],
): { given?: number | undefined; givenFrom?: number } {
  const message = ledger.find((event) => event.at === at && event.taskId);
  const taskId = message?.taskId;
  const id = requestOf(log, ledger, sessionId, taskId);
  if (id === undefined) return {};
  const text = withoutSpaces(String(message?.payload?.text ?? ""));
  const earlier = log.filter(
    (entry) =>
      entry.type === GIVEN &&
      entry.status === "partial" &&
      entry.delegationId === id &&
      timeOf(entry) >= at &&
      text !== "",
  );
  const early = earlier.find((entry) => holds(partsOf(entry, appended), text));
  if (early) return { given: timeOf(early) };

  const end = ledger.find(
    (event) =>
      event.taskId === taskId &&
      event.at >= at &&
      (event.type === "TaskCompleted" || event.type === "TaskFailed"),
  );
  const unclear = earlier.find(({ appends }) => !appends);
  return {
    given: end && resultGiven(log, ledger, sessionId, end),
    ...(unclear && { givenFrom: timeOf(unclear) }),
  };
}

/** When the voice was told of a card, if it was: the first thing it was told of any work since. */
export const cardGiven = (log: readonly LogEntry[], sessionId: string, at: number) => {
  const told = log.find(
    (entry) =>
      entry.type === "told" &&
      entry.session === sessionId &&
      entry.task !== undefined &&
      entry.sent !== false &&
      timeOf(entry) >= at,
  );
  return told && timeOf(told);
};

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

/** The workers that were started to look at what became of a purchase. */
const LOOKS = `SELECT agent_id FROM brain_subagent_events
  WHERE event_type = 'spawn' AND detail_json ->> '${LOOK_FIELD}' IS NOT NULL`;

/** The jobs of the workers that have not ended. */
const workingFor = (ledger: Database, besidesLooks = false) =>
  tableExists(ledger, "brain_worker_runs")
    ? ledger
        .query<{ task: string | null }, []>(
          `SELECT r.task_id AS task FROM brain_worker_runs r JOIN brain_subagents s USING (agent_id)
           WHERE ${RUNS_NOW} ${besidesLooks ? `AND agent_id NOT IN (${LOOKS})` : ""}`,
        )
        .all()
        .map(({ task }) => task)
    : [];

/** The jobs that the operator does not have: those that asked the owner something, or all others. */
const queuedJobs = (ledger: Database, { asking }: { asking: boolean }) =>
  tableExists(ledger, "task_dispatches")
    ? ledger
        .query<{ task: string }, []>(
          `SELECT task_id AS task FROM task_dispatches d WHERE state = 'queued' AND 'TaskQuestion' IS ${asking ? "" : "NOT"} (
             SELECT event_type FROM session_events e WHERE e.session_id = d.session_id
               AND e.envelope_json ->> '$.taskId' = d.task_id ORDER BY e.sequence DESC LIMIT 1)`,
        )
        .all()
        .map(({ task }) => task)
    : [];

/** Whether something is still to be begun once other work has ended, and not once they answer. */
const isQueued = (ledger: Database) => queuedJobs(ledger, { asking: false }).length > 0;

/** The later looks at a purchase that she has started, and whether one of them still runs. */
export const purchaseLooks = (ledger: Database) => ({
  started: tableExists(ledger, "brain_subagent_events") ? ledger.query(LOOKS).all().length : 0,
  stillRuns: workingFor(ledger).length > workingFor(ledger, true).length,
});

/**
 * Whether anything of hers runs, or is still to begin. A look at a purchase can wait for hours, and
 * with `besidesLooks` one that waits does not count.
 */
export const isAtWork = (
  ledger: Database,
  log: readonly LogEntry[],
  { besidesLooks = false } = {},
) => isThinking(log) || workingFor(ledger, besidesLooks).length > 0 || isQueued(ledger);

const handoffOf = ({ event }: DeviceCallEvidence["events"][number]) =>
  event.type === "session.delegation.created" ? (event.delegation as { id: string }).id : undefined;

/**
 * The owner's words of this call for which her own log says no work started, once each. `beside` are
 * the words in the same breath that did start some, which a transcript shows in one line with them.
 * Whether they asked for anything is for the reader to say.
 */
export function heldTurns(log: readonly LogEntry[], sessionId: string, startedAt: number) {
  const turns = new Map<number, { routed: number; text: string; acted: boolean }>();
  const hers: number[] = [];
  // A turn that went on is routed again, and words acted on once stay acted on. The log counts a
  // handoff as acted on even when it was then held back, and a goodbye too, which the reader knows.
  for (const { type, session, at, startMs = 0, role, text, acted, heldBack } of log) {
    if (session !== sessionId) continue;
    if (type === "turn.start" && role === "assistant") hers.push(startMs);
    if (type !== "turn.routed") continue;
    const before = turns.get(startMs);
    turns.set(startMs, {
      routed: Date.parse(at) - startedAt,
      text: text || (before?.text ?? ""),
      acted: Boolean((acted && !heldBack) || before?.acted),
    });
  }
  const isOneBreath = (a: number, b: number) =>
    !hers.some((at) => at > Math.min(a, b) && at < Math.max(a, b));
  return [...turns].flatMap(([at, { routed, text, acted }]) => {
    if (acted || !text) return [];
    const beside = [...turns].flatMap(([other, turn]) =>
      turn.acted && turn.text && isOneBreath(at, other) ? turn.text : [],
    );
    return { at, routed, text, beside };
  });
}

/** How far the times of a word and of the turn it began can be apart. */
const SLACK_MS = 50;

/**
 * Whether a card can still come of what the owner asked, on a call that shows none. It is over once
 * the daemon has decided what to do about their words, which starts the work if there is any, and all
 * work has ended. `told` is when the caller was given the motive to ask, and `since` when somebody
 * began to look for the card.
 */
export function mayBringCard(
  ledger: Database,
  log: readonly LogEntry[],
  {
    sessionId,
    page: { events, trace },
    told,
    since,
  }: {
    sessionId: string;
    page: Pick<DeviceCallEvidence, "events" | "trace">;
    told: number;
    since: number;
  },
): boolean {
  if (isAtWork(ledger, log)) return true;
  // What was taken for talk she can still hand over herself. That is decided on once work is asked
  // for with it, it is answered or the daemon has routed something since. It can stay open after.
  const isUndecided = events.some((seen) => {
    const id = handoffOf(seen);
    return (
      id !== undefined &&
      seen.at >= told &&
      !saidFor(log, id).length &&
      !log.some(
        ({ type, session, at, providerCallId }) =>
          (type === "request" && providerCallId === id) ||
          (type === "turn.routed" && session === sessionId && Date.parse(at) >= seen.at),
      )
    );
  });
  if (isUndecided) return true;
  const words = trace.filter(({ type }) => type === "session.input_transcript.delta");
  // They can take two turns in a row, and the first is decided on while they still speak.
  const turnOf = (word: (typeof words)[number]) =>
    log.findLast(
      ({ type, session, role, startMs = Infinity }) =>
        type === "turn.start" &&
        session === sessionId &&
        role === "user" &&
        startMs <= (word.startMs ?? -Infinity) + SLACK_MS,
    );
  const routed = (startMs: number | undefined) =>
    log.filter(
      (entry) =>
        entry.type === "turn.routed" && entry.session === sessionId && entry.startMs === startMs,
    );
  /** What they were already saying as they were given the motive is not it, unless it began work. */
  const saidRegardless = (word: (typeof words)[number]) => {
    const turn = turnOf(word)?.startMs;
    if (turn === undefined || routed(turn).some(({ acted, heldBack }) => acted && !heldBack))
      return false;
    const first = words.find(({ startMs = -Infinity }) => startMs + SLACK_MS >= turn);
    return first !== undefined && first.at < told;
  };
  // It sleeps only once it has heard them out and holds no handoff any more.
  const sleptSince = (word: (typeof words)[number]) =>
    trace.some(({ type, at }) => type === "session.paused" && at > word.at);
  const heard = words.filter((word) => word.at >= told);
  const asks = heard.filter((word) => !saidRegardless(word));
  const last = asks.findLast(({ at }) => at <= since) ?? asks[0];
  if (!last) {
    // They have not asked yet, or they did at the end of what they were already saying.
    const end = heard.at(-1);
    return !end || !sleptSince(end);
  }
  // The word can be heard before the log has its turn. What was decided before it was another.
  const isDecided = routed(turnOf(last)?.startMs).some(({ at }) => Date.parse(at) >= last.at);
  return !isDecided && !sleptSince(last);
}

/** What the log can miss the beginning of a judgment by, as its times are whole milliseconds. */
const ROUNDED_MS = 2;

/**
 * Whether the daemon still has to decide what to do about the owner's last words on a call, which
 * can start work. What the hang-up came before, it judges once the call is over.
 */
function decidesLastWords(log: readonly LogEntry[], sessionId: string): boolean {
  const own = log.filter(({ session }) => session === sessionId);
  const end = own.findLastIndex(({ type }) => type === "call.end");
  if (end < 0) return true;
  const turnsOf = (entries: readonly LogEntry[], of: string) =>
    entries.flatMap(({ type, startMs }) => (type === of ? (startMs ?? []) : []));
  // A judgment that was under way at the hang-up is made again, and only the second one counts.
  const hungUp = Date.parse(own[end]!.at) - ROUNDED_MS;
  const judgedSince = own.filter(({ at, latencyMs = 0 }) => Date.parse(at) - latencyMs >= hungUp);
  // As the call closes, a turn is also logged as routed when nothing has been decided about it.
  const decided = new Set([
    ...turnsOf(own.slice(0, end), "turn.routed"),
    ...turnsOf(judgedSince, "turn.verdict"),
  ]);
  const theirs = own.filter(({ role }) => role === "user");
  return turnsOf(theirs, "turn.start").some((turn) => !decided.has(turn));
}

/**
 * Whether nothing goes on any more after a call but what waits for the owner at a card. `cardsUp`
 * is how many cards were up as it ended. The daemon puts those into the inbox a little later.
 */
export function waitsOnlyForOwner(
  ledger: Database,
  log: readonly LogEntry[],
  { sessionId, cardsUp }: { sessionId: string; cardsUp: number },
): boolean {
  if (decidesLastWords(log, sessionId) || isThinking(log) || isQueued(ledger)) return false;
  const working = [...workingFor(ledger), ...queuedJobs(ledger, { asking: true })];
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

/** The daemon asks GPT-Live to go to standby after this much quiet. */
const STANDBY_AFTER_MS = 12_000;

/**
 * Whether the line stayed awake while a handoff was open, as it did when that was measured
 * (docs/spikes/live-standby-2026-12-14.md). An answer that comes to a sleeping line waits there
 * until the owner speaks.
 */
export function standbyChecks(
  { events, trace }: Pick<DeviceCallEvidence, "events" | "trace">,
  log: readonly LogEntry[],
  appended: readonly Pick<Appended, "at" | "kind" | "delegationId">[],
  { line, startedAt, wanted }: { line: CallLine; startedAt: number; wanted: boolean },
): AwarenessCheck[] {
  const id = "awake-while-working";
  const ends = Math.max(startedAt, ...events.map(({ at }) => at));
  const isWhole = appended.some(({ delegationId }) => delegationId !== undefined);
  const words = trace.flatMap(({ type, at }) => (type.endsWith("_transcript.delta") ? at : []));
  const handoffs = events.flatMap((seen) => {
    const { at: from } = seen;
    const own = handoffOf(seen);
    if (own === undefined) return [];
    // The first commentary that went out with its ID concluded it. The log also gives the ID to
    // what was sent without it, so for a recording that has only the log it is the last one.
    const released = isWhole
      ? appended.find(({ kind, delegationId }) => kind === "commentary" && delegationId === own)?.at
      : saidFor(log, own).at(-1)?.at;
    const to = released ?? ends;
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
