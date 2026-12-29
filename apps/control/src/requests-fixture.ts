/** Requests as the daemon puts them on the list, without a daemon. */
import type { Database } from "bun:sqlite";
import { afterEach, setSystemTime } from "bun:test";
import type { PhoneErrandState } from "@overseer/protocol";
import { type HeardOnCall, Ledger } from "./ledger.ts";
import { linkWork } from "./main-conversation.ts";
import { epochOf, exchange, startSession } from "./main-conversation-fixture.ts";
import type { Work } from "./request-work.ts";
import { noteEnd, noteWork } from "./requests.ts";
import { WorkerResultStore } from "./worker-results.ts";

export const SESSION = "monday";
export const BRIEF = {
  goal: "Book a visit",
  venueName: "Vet",
  phoneNumber: "+34900111222",
  targetLanguage: "en",
  personaId: "kate-public",
  personaDisplayName: "Kate",
  orderOrDetails: "Any morning",
  officialBusiness: false,
  clientNameForExternalParty: "Alex",
} as const;
const cleanups: (() => void)[] = [];
export const onCleanup = (cleanup: () => void) => void cleanups.push(cleanup);
/** Clears up after each test of the file that calls it, and gives the clock back. */
export const useRequests = () =>
  afterEach(() => {
    for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
    setSystemTime();
  });

/** Sets the clock to some minutes after noon. What happened when decides how a request stands. */
export const clock = (minutes: number) => {
  const now = new Date(Date.UTC(2027, 4, 3, 12, minutes));
  setSystemTime(now);
  return now.toISOString();
};

export function world(path = ":memory:") {
  const ledger = new Ledger(path);
  onCleanup(() => ledger.close());
  startSession(ledger, SESSION);
  return on(ledger);
}

export const commandOf = ({ id }: Work) => id.slice("task-".length);

/** What the daemon does for a request, through the functions with which it does it. */
export function on(ledger: Ledger) {
  const { database, requests } = ledger;
  let count = 0;

  /** Commits a request and returns its task. A typed one has no `heard`. */
  function ask({
    id = `ask-${++count}`,
    heard,
    isCallers = false,
    repeats,
    queued = true,
    sessionId = SESSION,
    taskId = `task-${id}`,
  }: {
    id?: string;
    taskId?: string;
    heard?: string[];
    isCallers?: boolean;
    repeats?: string;
    queued?: boolean;
    sessionId?: string;
  } = {}): Work {
    const isSpoken = heard !== undefined;
    ledger.commitCommand(
      {
        protocolVersion: 1,
        sessionId,
        provider: "openai",
        connectionEpoch: epochOf(ledger, sessionId),
        eventId: `event-${id}`,
        commandId: id,
        taskId,
        source: isSpoken ? "openai" : "desktop",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "TaskSteer",
        payload: {
          instruction: "Look it up",
          ...(isCallers && { includeTranscriptTail: false }),
          ...(repeats && { repeats }),
        },
      },
      () => [
        {
          eventId: `accepted:${id}`,
          source: "operator",
          ingestionPolicy: "eligible",
          taskId,
          type: "TaskAccepted",
          payload: { title: id },
        },
      ],
      undefined,
      undefined,
      undefined,
      { queued, ...(heard && { heard: { turns: heard } as HeardOnCall }) },
    );
    return { kind: "task", id: taskId, sessionId };
  }
  /** Its answer, or that it failed, as the event that ends it. */
  function finish(task: Work, summary: string | undefined, id = commandOf(task)): void {
    database.run("UPDATE task_dispatches SET state = 'active' WHERE command_id = ?", [id]);
    ledger.appendTaskEvent(
      id,
      {
        eventId: `ended:${id}`,
        source: "operator",
        ingestionPolicy: "eligible",
        ...(summary === undefined
          ? { type: "TaskFailed", payload: { code: "x", message: "It broke", retryable: false } }
          : { type: "TaskCompleted", payload: { summary } }),
      },
      summary === undefined ? "failed" : "completed",
    );
  }
  const generation = () => ledger.operatorGeneration(SESSION)!.threadGeneration;

  const helpers = new WorkerResultStore(database);
  function help(agentId: string, ...tasks: Work[]): Work {
    ledger.subagents.create({
      agentId,
      voiceSessionId: SESSION,
      threadGeneration: generation(),
      taskName: agentId,
      agentType: "general",
      plugins: [],
      model: { instanceId: "test", model: "test-model", options: [] },
      ...(tasks[0] && { taskId: tasks[0].id }),
    });
    ledger.subagents.updateStatus(agentId, "running");
    return { kind: "helper", id: agentId };
  }
  const turnOf = ({ id: agentId }: Work, task: Work) => {
    ledger.subagents.contribute(
      { voiceSessionId: SESSION, threadGeneration: generation(), agentId },
      task.id,
    );
    return helpers.begin(
      { agentId, voiceSessionId: SESSION, threadGeneration: generation() },
      { taskId: task.id },
    );
  };
  const answer = (seq: number, decision = "It is blue") =>
    helpers.file(seq, { outcome: "answered", decision, reference: "the shed" }, []);

  function code(id: string, task: Work, state = "open"): Work & { kind: "coding" } {
    database.run(
      `INSERT INTO coding_worker_jobs (job_id, session_id, thread_generation, namespace, project_id,
         instance_id, model, thread_id, state, created_at)
       VALUES (?, ?, ?, 'local', 'project', 'test', 'test-model', ?, ?, ?)`,
      [id, SESSION, generation(), `thread-${id}`, state, Date.now()],
    );
    linkWork(database, { sessionId: SESSION, kind: "t3_thread", refId: `thread-${id}` }, [task.id]);
    noteWork(database, { kind: "coding", id });
    return { kind: "coding", id };
  }

  /** `by` names the command of the request that saves it. Calls had another prefix for that. */
  function remind(by?: Work, prefix = "request"): Work {
    const { reminder } = ledger.reminders.create(
      {
        title: "Water the basil",
        dueAt: "2099-01-03T18:00:00Z",
        ...(by && { clientRequestId: `${prefix}:${commandOf(by)}:call-1` }),
      },
      Date.now(),
    );
    return { kind: "reminder", id: reminder.id };
  }

  /** Without a request, one that is from before the tasks of this ledger. */
  function pursue(by?: Work): Work {
    const goal = "Find a used bike";
    const id = by?.id ?? exchange(ledger, SESSION, goal, "I will keep looking.");
    const seenOpen = ledger.objectives.list({ isOpen: true }).map((objective) => objective.id);
    const made = ledger.objectives.create(
      { title: "Bike", goal, seenOpen, next: { kind: "wake" } },
      { by: "kate", turn: { sessionId: SESSION, id }, sources: [] },
    );
    if (!made.ok) throw new Error(made.reason);
    return { kind: "objective", id: made.objective.id };
  }

  function phone(errandId: string, state: PhoneErrandState, by?: Work, session = SESSION): Work {
    ledger.phoneErrands.createErrand({
      errandId,
      originatingSessionId: session,
      venueName: "Vet",
      normalizedPhone: "+34900111222",
      goal: "Book a visit",
      state,
      ...(by && { brief: { ...BRIEF, originatingTaskId: by.id } }),
    });
    return { kind: "errand", id: errandId };
  }

  const all = () =>
    database
      .query<{ id: string }, []>("SELECT request_id AS id FROM requests ORDER BY rowid")
      .all()
      .map(({ id }) => requests.get(id)!);
  const stateOf = (work: Work) => requests.of(work).map(({ state }) => state);
  return {
    ledger,
    database,
    requests,
    ask,
    finish,
    help,
    turnOf,
    answer,
    code,
    endCoding: noteEnd.bind(null, database),
    remind,
    pursue,
    phone,
    all,
    stateOf,
  };
}

/** Nothing writes a stop or a change yet. */
export const receipt = (database: Database, id: string, type: "stop" | "change") =>
  database.run(
    `INSERT INTO request_events (request_id, type, ref_kind, ref_id, turn, created_at)
     VALUES (?, ?, 'turn', 'voice:nine', 'voice:nine', ?)`,
    [id, type, new Date().toISOString()],
  );
