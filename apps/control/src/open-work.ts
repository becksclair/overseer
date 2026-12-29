import type { OperatorLane } from "@overseer/operator-contract";
import {
  areNamed,
  asCarried,
  joinSources,
  type PhoneErrandState,
  type Sources,
  type VoiceLocale,
} from "@overseer/protocol";
import {
  isUnconfirmedJob,
  type ActiveWork,
  type AskedOn,
  type Job,
  type OpenWork,
  type OpenWorkState,
} from "@overseer/provider-openai";
import { readCleared } from "./call-limits.ts";
import { tasksTold } from "./call-reads.ts";
import type { ConversationReader } from "./conversation-reader.ts";
import type { Ledger, TaskDispatch } from "./ledger.ts";
import { asItIsNow } from "./made-now.ts";
import { readableConversation } from "./main-conversation.ts";
import { isOpenRequest, isSameWork, keyOf, type Work, workOfTask } from "./request-work.ts";
import { type AppNames, shownApp } from "./requests.ts";
import { requestState } from "./said-elsewhere.ts";
import type { ControlService } from "./service.ts";
import {
  callOf,
  contributors,
  helperWorkSources,
  lentSources,
  recordedSources,
} from "./source-labels.ts";
import { openCodingJobs, sessionsWithCodingJobs } from "./worker-jobs.ts";
import { cardOutcome, workOutcome } from "./worker-results.ts";

/** The ledger only knows that a coding job was handed over, and not whether its agent works on it. */
const codingStates = {
  launching: "starting",
  open: "unconfirmed",
  cancelling: "stopping",
} as const satisfies Record<string, OpenWorkState>;
/** Those that have ended are left out. */
const errandStates: Partial<Record<PhoneErrandState, OpenWorkState>> = {
  pending_dial: "starting",
  dialing: "running",
  active: "running",
  awaiting_venue_callback: "waits",
  scheduled_retry: "waits",
  awaiting_owner_input: "waits_for_answer",
};

export function isVisualTask(task: Pick<TaskDispatch, "requiredLookup">) {
  return task.requiredLookup === "window" || task.requiredLookup === "desktop";
}

type Request = Pick<TaskDispatch, "taskId" | "instruction" | "requiredLookup" | "ingestionPolicy">;
type Running = Request &
  Pick<TaskDispatch, "sessionId" | "commandId" | "state" | "createdAt" | "lane"> & {
    cancelledBy?: unknown;
    /** What it asks them now. */
    question?: string | undefined;
    questionId?: string | undefined;
    /** The call whose words are added to it, or null if none is. */
    takesWordsOf?: string | null | undefined;
  };
type Options = {
  ledger: Ledger;
  service: Pick<ControlService, "waitingCards" | "showsTask" | "cardSessions">;
  conversation: Pick<ConversationReader, "devices">;
  /** What the operator is at now, in any session. */
  running: readonly Running[];
  activeWork: (sessionId: string, taskId: string) => ActiveWork | undefined;
  /** The request that she offered to hold until T3 answers. */
  offered: string | undefined;
  isOwners: (sessionId: string) => boolean;
  /** Not of somebody who called here. Their session is the owner's again once they hang up. */
  isOwnersTask: (task: Pick<TaskDispatch, "sessionId" | "commandId">) => boolean;
  isHelperAwaitingApproval: (agentId: string) => boolean;
  /** Whether a call in this session can stop what was asked for in the other one. */
  canStopIn: (sessionId: string, otherId: string) => boolean;
  /** Whether this has asked them something that they can answer here, in whatever session it is. */
  canAnswer: (task: Running) => boolean;
  /** What a helper is at now, by the ID that stops it, and the request that it does so for. */
  helpersJob: (
    agentId: string,
  ) => { id: string; taskId: string | undefined; isStopping: boolean } | undefined;
  /** By the owner's calendar. */
  isToday: (atMs: number) => boolean;
  /** For a thread of this session, which knows its own work: what that has is left out. */
  exceptLane?: OperatorLane | undefined;
  /** A verified request can see other legs without adding its phone line to the conversation. */
  fromOwnerLine?: boolean;
};

/**
 * All that the owner asked for and that is not over for them: what runs, waits for them or is held
 * in any session of their conversation, and what has ended in this one without its result having
 * reached the call. The list draws only on the owner's own words and on named sources, so that what
 * is said after it can still be remembered. What draws on anything else is listed without its words.
 */
export function openWork(sessionId: string, options: Options): OpenWork[] {
  const { ledger, running, conversation, isOwners } = options;
  const { database } = ledger;
  const works = workOf(sessionId, options);

  const elsewhere = new Set(
    [
      ...running.map((task) => task.sessionId),
      ...ledger.queuedTaskDispatches().map((task) => task.sessionId),
      ...options.service.cardSessions(),
      ...ledger.subagents.sessionsAtWork(),
      ...sessionsWithCodingJobs(database),
      ...ledger.phoneErrands.sessionsWith(Object.keys(errandStates) as PhoneErrandState[]),
    ].filter((id) => id !== sessionId && isOwners(id)),
  );
  const isShared = options.fromOwnerLine || isLeg(ledger, sessionId);
  for (const id of elsewhere) {
    if (isShared && isLeg(ledger, id)) {
      const { kind, name } = conversation.devices([id])[0] ?? {};
      const device = { ...(kind && { kind }), ...(name && { name }) };
      works.push(...workOf(id, options, device, options.canStopIn(sessionId, id)));
      continue;
    }
    const answerable = new Set(
      running.flatMap((task) =>
        task.sessionId === id && options.canAnswer(task) ? task.taskId : [],
      ),
    );
    // Otherwise sessions that are not of one conversation share nothing, but she must not say that
    // nothing runs or waits.
    for (const work of workOf(id, options, {}))
      if (work.job && answerable.has(work.job.id)) works.push(work);
      else if (!isUnconfirmedJob(work))
        works.push({
          askedOn: {},
          state: work.state,
          at: work.at,
          ...(work.job && {
            job: {
              id: work.job.id,
              ...(work.job.by && { by: work.job.by }),
              askedOn: {},
              isOutOfReach: true,
            },
          }),
          sources: [],
        });
  }
  return works;
}

/**
 * What was asked for on the call with this connection and is done, oldest first. Of what a Reset
 * cleared, no model gets to know.
 */
export function doneWork(
  options: Parameters<typeof nameOf>[0],
  sessionId: string,
  leg: string,
): string[] {
  const { database, requests } = options.ledger;
  return database
    .query<{ taskId: string }, [string, string, string]>(
      `SELECT asked.task_id AS taskId FROM delegations asked LEFT JOIN voice_call_usage leg
         ON leg.voice_session_id = asked.session_id
         AND leg.provider_session_id = asked.provider_session_id
       WHERE asked.session_id = ?
         AND coalesce(leg.logical_call_id, asked.provider_session_id) = ?
         AND asked.created_at > ?
       ORDER BY asked.created_at, asked.rowid`,
    )
    .all(sessionId, callOf(database, sessionId, leg), readCleared(database, sessionId).at)
    .flatMap(({ taskId }) => {
      const entries = requests.of(workOfTask({ sessionId, taskId }));
      const isDone = entries.length > 0 && entries.every(({ state }) => state === "done");
      return (isDone && nameOf(options, sessionId, { sessionId, taskId }).what) || [];
    });
}

/**
 * What ended since the call with this connection began, of what the call was given word of, oldest
 * first. It can have been asked for on another one, as when its question was answered here. What it
 * has left, such as a reminder, is told as it is now. Of what a Reset cleared, no model gets to know.
 *
 * Its helpers can have put up cards, and each of those ended in a way of its own, also long after
 * the last answer. No one state is true of a request with some sent and some declined, so what came
 * of each card is told in turn instead.
 */
export function finishedWork(
  sessionId: string,
  leg: string,
  options: Pick<Options, "ledger" | "service" | "isOwnersTask"> & {
    locale: VoiceLocale | undefined;
    zone: string;
    appName: AppNames;
    /** When a call of this session began. */
    beganAt: (callId: string) => string | undefined;
    /** Whether this call was given how a task ended, of its own session or of another one. */
    knowsEnd: (task: { sessionId: string; taskId: string }) => boolean;
  },
): OpenWork[] {
  const { ledger, service } = options;
  const { database, requests } = ledger;
  const callId = callOf(database, sessionId, leg);
  const beganAt = options.beganAt(callId);
  if (beganAt === undefined) return [];
  // That of another session takes back what this call was told of its requests.
  const { at: clearedAt } = readCleared(database, sessionId);
  // Those are still open for the call.
  const untold = new Set(ledger.untoldEndings(sessionId).map(({ taskId }) => taskId));
  const told = tasksTold(database, { sessionId, callId }).filter(
    (task) => task.sessionId !== sessionId || !untold.has(task.taskId),
  );
  const isTold = new Set(told.filter(options.knowsEnd).map((task) => keyOf(workOfTask(task))));

  const ended = told
    .flatMap((task) => requestOf(ledger, task.sessionId, task.taskId) ?? [])
    .filter(
      (task) =>
        task.completedAt !== undefined &&
        task.completedAt > beganAt &&
        task.completedAt > clearedAt &&
        options.isOwnersTask(task),
    )
    .toSorted((one, other) => one.createdAt.localeCompare(other.createdAt));
  const isWaiting = (id: string, taskId: string) =>
    service.waitingCards(id).some((card) => card.taskId === taskId);
  const found = new Map<string, OpenWork & { at: number }>();
  for (const task of ended) {
    const entries = requests.of(workOfTask(task), { isWaiting });
    if (!entries.length || entries.some(({ state }) => isOpenRequest(state))) continue;
    const key = JSON.stringify(entries.map(({ id }) => id));
    const at = Date.parse(task.completedAt!);
    const before = found.get(key);
    // Another task went on with the same request.
    if (before) {
      before.at = Math.max(before.at, at);
      continue;
    }
    const isElsewhere = task.sessionId !== sessionId;
    const isNamed = mayName(options, task.sessionId, task, isElsewhere);
    const states = new Set(entries.map(({ state }) => state));
    const undone = (["failed", "stopped"] as const).find((state) => states.has(state));
    const { state, movedAt, ...words } = cameOf(
      entries.map(({ id }) => id),
      isNamed,
      undone,
    );
    found.set(key, {
      state,
      at: Math.max(at, movedAt),
      sources: [],
      ...(isNamed && { what: task.instruction, ...words }),
    });
  }
  return [...found.values()].toSorted((one, other) => one.at - other.at);

  function lentFrom(from: string, sources: Sources): Sources {
    return from === sessionId ? sources : lentSources(sources);
  }

  function sourcesOf(work: Work): Sources {
    if (work.kind === "helper") {
      const { voiceSessionId: from } = ledger.subagents.get(work.id) ?? {};
      return from === undefined
        ? "unknown"
        : lentFrom(from, helperWorkSources(database, from, work.id));
    }
    if (work.kind !== "task") return [];
    return lentFrom(work.sessionId, recordedSources(database, work.sessionId, work.id));
  }

  /**
   * What came of these, as far as all that is behind it is known and the call was told of it. The
   * record of a card says what came of that, whoever was told. `undone`: how the work itself ended,
   * if it was not done. `movedAt`: when something ended after the last that the call was told.
   */
  function cameOf(ids: readonly string[], isNamed: boolean, undone?: "failed" | "stopped") {
    // Another request can have changed it since, and then what this call was told of it holds no more.
    const writers = [...requests.drawnOn(ids).values()].flat();
    const savedSources = joinSources(writers.map(sourcesOf));
    const isShown = writers.every(
      (work) =>
        work.kind !== "task" ||
        showsTask(options, work.sessionId, work.id, work.sessionId !== sessionId),
    );
    const made =
      isShown && areNamed(savedSources)
        ? ids.flatMap((id) => requests.made(id)).map((one) => asItIsNow(one, options, false))
        : [];
    // Nothing says whether the call was given what a worker found after its task had ended.
    const last = ids
      .flatMap((id) => requests.results(id))
      .toSorted((one, other) => one.at.localeCompare(other.at))
      .findLast(({ by }) => by.kind === "task" && isTold.has(keyOf(by)));
    const resultSources = last ? sourcesOf(last.by) : [];
    const result = last && areNamed(resultSources) ? last.text : "";

    const cards = requests.cards(ids).map(({ by, to, ...rest }) => {
      const card = { ...rest, plugin: shownApp(rest.plugin, options.appName) };
      // The helper chose the words that name them.
      const sources = to === undefined ? [] : sourcesOf(by);
      return to !== undefined && areNamed(sources)
        ? { text: cardOutcome({ ...card, to }, options.locale), sources }
        : { text: cardOutcome(card, options.locale), sources: [] };
    });
    const later = ids
      .flatMap((id) => requests.ends(id))
      .filter(({ by, at }) => last && at > last.at && !isSameWork(by, last.by));
    const saved = [
      ...new Set(made),
      ...cards.map(({ text }) => text),
      ...(cards.length && undone ? [workOutcome(undone, options.locale)] : []),
    ].join("\n");
    const state = (): OpenWorkState => {
      if (cards.length) return isNamed ? "settled" : "over";
      if (undone) return undone === "stopped" ? "cancelled" : undone;
      const isKnown = isNamed && last && !later.length && (result || saved);
      return isKnown ? "done" : "over";
    };
    return {
      state: state(),
      ...(saved && { saved }),
      ...(result && { result, ...(later.length && { hasMoved: true }) }),
      sources: asCarried(
        joinSources([
          made.length ? savedSources : [],
          ...cards.map(({ sources }) => sources),
          result ? resultSources : [],
        ]),
      ),
      movedAt: Math.max(0, ...later.map(({ at }) => Date.parse(at))),
    };
  }
}

/** Whether a session is a part of the owner's one conversation that the others may draw on. */
const isLeg = ({ conversation, database }: Ledger, sessionId: string) =>
  conversation.id !== undefined && readableConversation(database, sessionId) === conversation.id;

/** Whether a call may be given what a task holds, of its own session or from elsewhere. */
function showsTask(
  { service }: Pick<Options, "service">,
  sessionId: string,
  taskId: string,
  isElsewhere: boolean,
) {
  const isShown = service.showsTask(sessionId, taskId);
  return isElsewhere ? isShown === true : isShown !== false;
}

/**
 * Whether a request may be named where the call can say it. These names are given as the owner’s own
 * words. A visual task can instead have a host instruction, including an earlier offer.
 */
export function mayName(
  options: Pick<Options, "service">,
  sessionId: string,
  task: Request,
  isElsewhere: boolean,
) {
  return (
    !isVisualTask(task) &&
    task.ingestionPolicy === "eligible" &&
    showsTask(options, sessionId, task.taskId, isElsewhere)
  );
}
const requestOf = (ledger: Ledger, sessionId: string, taskId: string) => {
  const latest = ledger.taskOutcome(sessionId, taskId);
  return latest ? ledger.taskDispatchForCommand(latest.commandId) : undefined;
};

/** What the name of a helper draws on, or undefined if the call may not be given it. */
export function helperNameSources(
  options: Pick<Options, "ledger" | "service">,
  sessionId: string,
  agentId: string,
  isElsewhere = false,
): Sources | undefined {
  const { ledger } = options;
  const sources = asCarried(helperWorkSources(ledger.database, sessionId, agentId));
  if (!areNamed(sources)) return;
  const isNamed = contributors(ledger.database, sessionId, "subagent", agentId).every((source) => {
    const task = requestOf(ledger, sessionId, source);
    return task ? mayName(options, sessionId, task, isElsewhere) : !isElsewhere;
  });
  return isNamed ? sources : undefined;
}

/**
 * What a call in this session may say now of a request or a helper, also of one that has ended: its
 * name, if it may have that, and what the name draws on.
 */
export function nameOf(
  options: Pick<Options, "ledger" | "service">,
  callSessionId: string,
  { sessionId, ...job }: { sessionId: string } & ({ taskId: string } | { agentId: string }),
): Pick<OpenWork, "what" | "sources"> {
  const { ledger } = options;
  const isElsewhere = sessionId !== callSessionId;
  const mayShare = !isElsewhere || (isLeg(ledger, callSessionId) && isLeg(ledger, sessionId));
  if (!mayShare) return { sources: [] };
  // A helper can come with the request that it is at work for.
  if ("agentId" in job) {
    const sources = helperNameSources(options, sessionId, job.agentId, isElsewhere);
    const what = sources && ledger.subagents.get(job.agentId)?.taskName;
    return { ...(what !== undefined && { what }), sources: sources ?? [] };
  }
  const task = requestOf(ledger, sessionId, job.taskId);
  const isNamed =
    task &&
    !ledger.isAskedByCaller(task.commandId) &&
    mayName(options, sessionId, task, isElsewhere);
  return { ...(isNamed && { what: task.instruction }), sources: [] };
}

/** The same of one session. `askedOn` is its device, unless the call is in this session. */
function workOf(
  sessionId: string,
  options: Options,
  askedOn?: AskedOn,
  canStop = true,
): OpenWork[] {
  const {
    ledger,
    service,
    activeWork,
    offered,
    isOwnersTask,
    isHelperAwaitingApproval,
    helpersJob,
    isToday,
  } = options;
  const { database } = ledger;
  const exceptLane = askedOn ? undefined : options.exceptLane;
  // Nobody has worked on it yet, or only its request is named, and that is the owner's own.
  const own: Sources = [];
  const isElsewhere = askedOn !== undefined;
  const requested = (task: Request, state: OpenWork["state"], since?: string): OpenWork => ({
    ...(mayName(options, sessionId, task, isElsewhere) && { what: task.instruction }),
    state,
    ...(since && { at: Date.parse(since) }),
    sources: own,
  });

  /** On a call of another session it has only the words that the call may have. */
  const jobOf = (id: string, request: string, what: string | undefined, more?: Partial<Job>): Job =>
    askedOn
      ? {
          id,
          ...(what !== undefined && { request: what }),
          ...more,
          askedOn,
          ...(!canStop && { isOutOfReach: true }),
        }
      : { id, request, ...more };

  const works: OpenWork[] = [];
  const listed = new Set<string>();
  for (const running of options.running) {
    if (running.sessionId !== sessionId || !isOwnersTask(running)) continue;
    listed.add(running.taskId);
    // One that has left its thread for an answer can still get it there.
    const isParked = running.state === "queued";
    if (running.lane === exceptLane && !isParked) continue;
    const { step, waitsFor, sources } = activeWork(sessionId, running.taskId) ?? {};
    const state: OpenWorkState = running.cancelledBy
      ? "stopping"
      : waitsFor
        ? `waits_for_${waitsFor}`
        : running.state === "active"
          ? "running"
          : running.state === "indeterminate"
            ? "unconfirmed"
            : "starting";
    const work = requested(running, state, running.createdAt);
    work.job = jobOf(
      running.taskId,
      running.instruction,
      work.what,
      running.lane === "work" && !isElsewhere && !isParked ? { isCalls: true } : {},
    );
    const { question, questionId, takesWordsOf } = running;
    if (work.job.isCalls && takesWordsOf !== undefined) work.takesWordsOf = takesWordsOf;
    if (work.what !== undefined && sources && areNamed(sources) && (question || step)) {
      work.sources = sources;
      if (waitsFor) Object.assign(work, { question, questionId });
      else work.step = step;
    }
    works.push(work);
  }
  // A request can have ended and still have a card of its helper open.
  for (const { taskId, waitsFor } of service.waitingCards(sessionId)) {
    const task = listed.has(taskId) ? undefined : requestOf(ledger, sessionId, taskId);
    if (!task || !isOwnersTask(task)) continue;
    listed.add(taskId);
    works.push(requested(task, `waits_for_${waitsFor}`, task.createdAt));
  }
  if (!askedOn) {
    for (const { completedAt, ...task } of ledger.untoldEndings(sessionId).filter(isOwnersTask))
      // If they did not cancel it themselves, a reason is still to come, and what was finished.
      works.push(
        requested(
          task,
          requestState(ledger.database, sessionId, task.taskId) === "cancelled"
            ? "cancelled"
            : "ended",
          completedAt,
        ),
      );
    if (offered !== undefined) works.push({ what: offered, state: "offered", sources: own });
  }
  for (const task of ledger.queuedTaskDispatches())
    if (
      task.sessionId === sessionId &&
      task.lane !== exceptLane &&
      !listed.has(task.taskId) &&
      isOwnersTask(task)
    ) {
      const work = requested(task, "held", task.queuedAt ?? task.createdAt);
      work.job = jobOf(task.taskId, task.instruction, work.what, { isHeld: true });
      works.push(work);
    }

  const exceptThread =
    exceptLane && ledger.operatorGeneration(sessionId, exceptLane)?.threadGeneration;
  const generations = ledger
    .currentGenerations(sessionId)
    .filter((generation) => generation !== exceptThread);
  const helpers = generations.flatMap((it) => ledger.subagents.atWork(sessionId, it));
  for (const { agentId, taskName, since } of helpers) {
    const sources = helperNameSources(options, sessionId, agentId, isElsewhere);
    const job = helpersJob(agentId);
    // One whose request still runs is stopped with that.
    const isAlone = !options.running.some(
      (task) => task.sessionId === sessionId && task.taskId === job?.taskId,
    );
    works.push({
      ...(sources && { what: taskName }),
      ...(job &&
        isAlone && { job: jobOf(job.id, taskName, sources && taskName, { by: "helper" }) }),
      by: "helper",
      state: job?.isStopping
        ? "stopping"
        : isHelperAwaitingApproval(agentId)
          ? "waits_for_approval"
          : "running",
      at: Date.parse(since),
      sources: sources ?? own,
    });
  }
  const jobs: (OpenWork & { at: number })[] = [];
  let past = 0;
  const coding = generations.flatMap((it) => openCodingJobs(database, sessionId, it));
  for (const { taskId, state, createdAt } of coding) {
    const task = taskId === null ? undefined : requestOf(ledger, sessionId, taskId);
    const at = task ? Date.parse(task.createdAt) : createdAt;
    // A job that has ended stays among them for good, so of older ones only their number is told.
    if (state === "open" && !isToday(at)) past += 1;
    else
      jobs.push({
        ...(task && mayName(options, sessionId, task, isElsewhere) && { what: task.instruction }),
        by: "coding_agent",
        state: codingStates[state],
        at,
        sources: own,
      });
  }
  works.push(...jobs.toSorted((one, other) => other.at - one.at));
  if (past)
    works.push({ by: "coding_agent", state: "unconfirmed", fromBeforeToday: past, sources: own });
  const errands = generations.flatMap((it) => ledger.phoneErrands.listWorkItems(sessionId, it));
  for (const errand of errands) {
    const state = errandStates[errand.state];
    // Nobody recorded what its goal was written from.
    if (state && !errand.isRehearsal)
      works.push({ by: "phone", state, at: Date.parse(errand.createdAt), sources: own });
  }
  return askedOn ? works.map((work) => ({ ...work, askedOn })) : works;
}
