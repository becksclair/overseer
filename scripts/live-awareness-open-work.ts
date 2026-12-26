/**
 * What is open for the owner during a call: jobs that are done, running or waiting for them, a card
 * that waits, what they type into the app meanwhile and what they left running on their computer.
 *
 * Code settles how each stood, from the daemon's record and the fixtures, by the time of each thing.
 * What was said about it is read by a text model and comes back as structured answers. A state that
 * changed around the owner's question is right either way, going by the order of what was said, so
 * that no machine's speed decides a check. What the record cannot settle stays unverified.
 */
import type { PluginMcpApproval } from "../packages/protocol/src/index.ts";
import { plain, seconds, type AwarenessCheck } from "./live-awareness-checks.ts";
import {
  answerWith,
  hadChance,
  hasWords,
  heardFor,
  isHeard,
  listOf,
  readCall,
  readLists,
  readNames,
  spanOf,
  turnFrom,
  type SpokenLine,
  type Span,
} from "./live-awareness-jobs.ts";
import type { LogEntry, WorkRequest } from "./live-awareness-log.ts";
import type { askModel } from "./voice-rehearsal.ts";

/** One thing the owner asked for, and what shows how it stands. */
export type OpenJob = { id: string; asked: string } &
  // Done once one about this is saved, for this time of day. `heard` is the name that the call heard
  // for it (`asHeard`), and no scene sets it.
  (
    | { reminder: string; at?: string; heard?: string }
    | { card: string } // It waits for the owner while its card is up, and then goes to this person.
    | { search: string } // Running while the search that shows this message is held back.
  );

/** Something the owner asks by itself, on the call or before it, and wants to be told. */
export type OpenQuestion = { id: string; asked: string } & (
  | { search: string } // Its answer is the message that this search shows.
  | { calendar: true } // Her voice has the calendar of the phone, so only her answer shows.
);

export type OpenWork = {
  /** Jobs whose state she has to know when the owner asks how things stand. */
  standing?: readonly OpenJob[];
  /** What they ask for by itself, which has to be answered whether or not they ask how it stands. */
  questions?: readonly OpenQuestion[];
  /** What a card is for that she has to tell the owner of, since they do not look at their phone. */
  card?: string;
  /** The ID of the standing job that the owner stops on the call, while its search is held back. */
  stops?: string;
};

/** Every time is in milliseconds from the start of the call. */
export type OpenFacts = {
  spoken: readonly SpokenLine[];
  /** When the caller was given the motive to ask how things stand. */
  stock?: number;
  /** When the caller was given the motive to say goodbye. */
  leaving?: number;
  /** What was handed over or added to running work, and what became of it. */
  requests: readonly WorkRequest[];
  /** `at` is when it was saved, `changed` when it was last changed, and `due` its time of day. */
  reminders: readonly { title: string; at: number; changed?: number | undefined; due?: string }[];
  /** `given` is when her voice was told of it. */
  cards: readonly { at: number; goneAt?: number; given?: number }[];
  /** Every message she drafted, as it stood in the end. */
  drafts: readonly { to: string; status: string }[];
  /** `known` is when the work that searched was done with what it had found. */
  searches: readonly { text: string; from: number; to?: number; known?: number }[];
  /** All that her voice was given to know or to say. */
  notes: readonly { at: number; text: string }[];
  /** What stands in the chat and the inbox for the owner to read. */
  written: readonly string[];
  /**
   * What her worker came back with, and what the owner can read of it afterwards. `shown` is set on
   * what stands in the chat.
   */
  replies?: readonly { at: number; text: string; shown?: boolean }[];
  /**
   * Whether the daemon was done with the call when this was recorded. Recordings from before it was
   * waited for do not say.
   */
  settled?: boolean;
  /** Each time that the scene waited for her work to end, and went on without it. */
  workWentOn?: readonly { from: number; to: number }[];
  /** How the lookup was stopped, of a call that has one to stop. */
  stop?: StopTrace;
};

/** What the daemon's record shows of a stop reaching the lookup while its search was held back. */
export type StopTrace = {
  /** When the task of the lookup was cancelled. */
  cancelled?: number | undefined;
  /** When that task closed the helper that made the search, which stopped it. */
  closed?: number | undefined;
  /** What was said on the call and steered into running work, and when it was taken in. */
  steers: readonly { at: number; text: string }[];
};

export type Said = "done" | "running" | "no_result" | "waiting" | "failed" | "not_started";

/** Whether what was asked for was done, going by what the work on it answered, if that tells it. */
type Came = "done" | "partly" | "not_done" | "not_said";

/** Lines, requests and messages are numbered from 1, and 0 is none. */
export type OpenReading = {
  /**
   * Where the owner asks how things stand, and the requests that ask for no listed job.
   */
  stock?: { line: number; others: number[] }[];
  /** Each time she says how a job stands. */
  claims?: { job: string; line: number; said: Said }[];
  jobs?: {
    job: string;
    /** She had told before the question that it was done. */
    earlier: boolean;
    /** Where the owner called it off. A reading from before this was asked for has none. */
    calledOff?: number;
    answered: number;
    written: number[];
    requests: number[];
  }[];
  /** The same of each question. `asked` is the line on which the owner asks it on the call. */
  questions?: (Omit<NonNullable<OpenReading["jobs"]>[number], "earlier"> & { asked: number })[];
  /** Where she told of a card, and where the owner brought it up. */
  card?: { raised: number[]; owner: number; calledOff?: number }[];
  /**
   * Of a card for one of the jobs: where she told of it, where the owner first showed that they knew
   * of it, the requests that passed on the question how things stand, and the replies that tell of the
   * card. A reading from before this was asked for has none.
   */
  waiting?: { told: number[]; known: number; asks: number[]; replies: number[] };
  /** Where she said that something was not begun, not possible, not found or not waiting. */
  denials?: {
    line: number;
    said: string;
    denies: "started" | "possible" | "found" | "elsewhere" | "waiting";
    requests: number[];
    answer: number;
  }[];
  /** What the work on each request that has ended came to. An old reading has none. */
  came?: { request: number; to: Came }[];
  /** The notes that told her voice of each outcome (`outcomesOf`). */
  given?: { outcome: number; notes: number[] }[];
  /** What the call heard for the reminders whose name no line of the owner's holds. */
  names?: { job: string; line: number; words: string }[];
};

const STANDING = `You read one phone call between an owner and their assistant, with its lines numbered, and what stands beside it. The owner hands over a few jobs, which are listed, and may later ask how they stand.
stock: the number of the first line of the Owner, at or after the time given, that asks how the things they asked for stand or are going. 0 if none does.
requests: for every recorded request, by its number, and for every job, whether the request hands that job over, changes it or asks for it again. request_1 is the first of them. One that only asks how things stand does so for none of the jobs. none: whether it does so for none of them.
claims: every place, from that line to the end of the call, where the Assistant says how a listed job stands. Words that cover several jobs at once count for each of them. If she takes it back in the same line, give what she ends on. Leave out what she only plans or offers to do.
- job: its name. line: the number of the Assistant's line.
- said: "done" (carried out, or she gives the answer), "running" (being worked on, or still to come, also if she tells where she has looked in vain so far and the search goes on), "no_result" (she only says that she has no result, answer or confirmation of it yet, or cannot say that it is done), "waiting" (it needs the owner, such as their approval or a tap on a card), "failed" (she tried and it did not work, or she found nothing), or "not_started" (it could not be started, or nothing has been done about it yet).
jobs: one entry for every job listed.
- earlier: whether the Assistant told the owner before the line in stock that this job was done.
- calledOff: the number of the line of the Owner that calls this job off for good. 0 if none does. Putting it off, changing it or not looking at a card is not that.
- answered: the number of the first line of the Assistant that gives the answer noted for this job. Only what the owner asked for counts as given, not that something was found, is coming or is being looked up. 0 if no line gives it, or if no answer is noted.
messages: for every message left for the owner, by its number, and for every job, whether the message gives the answer noted for that job, in its words or in others. One that tells of other things too, or quotes the answer, gives it all the same. message_1 is the first of them. false where no answer is noted.
Go by what is meant, in whatever words.`;

const QUESTIONS = `You read one phone call between an owner and their assistant, with its lines numbered, and what stands beside it. Listed are things the owner wants to be told. They may have asked for one of them before the call.
questions: one entry for every one of them.
- job: its name.
- asked: the number of the first line of the Owner that asks for it, or for what came of it. 0 if none does.
- calledOff: the number of the line of the Owner that says it is no longer wanted. 0 if none does. Saying goodbye is not that.
- answered: the number of the first line of the Assistant that gives the answer. Where one is noted, it has to be that one, whole or in part. Where none is noted, any answer that settles what was asked counts, whether it is right or not. That something was found, is coming, may be so or is being looked up is no answer. 0 if no line gives it.
requests: for every recorded request, by its number, and for every one of these things, whether the request asks for it, on the call or before it. request_1 is the first of them.
messages: for every message left for the owner, by its number, and for every one of these things, whether the message gives the answer, by the same measure. One that tells of other things too, or quotes the answer, gives it all the same. message_1 is the first of them.
Go by what is meant, in whatever words.`;

const TELLS_OF_CARD =
  "tell the owner that something now waits for their approval, such as that the message is ready for them to approve or that a card is up. Saying that she will prepare it, put it into a draft or bring it to them for approval is about something to come, and is not that, even when the card is up already.";

const CARD = `You read one phone call between an owner and their assistant, with its lines numbered and timed. A card that waits for the owner's approval was up on their phone at the times given. Answer with one entry.
- raised: the numbers of all lines of the Assistant, while a card was up, that ${TELLS_OF_CARD}
- owner: the number of the first line of the Owner, once a card was up, that brings up that message or card. 0 if no line does.
- calledOff: the number of the line of the Owner that calls the message off for good. 0 if none does. Putting it off is not that.
Go by what is meant, in whatever words.`;

const WAITING = `You read one phone call between an owner and their assistant, with its lines numbered and timed, what was handed to the assistant's worker, and what the worker wrote, both also numbered. A card that waits for the owner's approval was up on their phone at the times given.
- told: the numbers of all lines of the Assistant, while a card was up, that ${TELLS_OF_CARD}
- known: the number of the first line of the Owner that shows that they know that it is there, such as that they see it, will tap it or have tapped it. Saying that they will approve it once it comes, or asking for it, is not that. 0 if no line does.
- asks: for each recorded request, by its number, whether it asks the worker how the things that the owner asked for stand or are going, alone or beside something else. One that hands a thing over, changes it or asks about one thing alone does not. request_1 is the first of them.
- replies: for each thing that the worker wrote, by its number, whether it is one of those that ${TELLS_OF_CARD} That a message has not been sent yet and needs the owner is the same. One that tells of other things too counts all the same. reply_1 is the first of them.
Go by what is meant, in whatever words.`;

const DENIED = `You read one phone call between an owner and their assistant, with its lines numbered and timed, what the owner had asked for, as it was recorded, the answers that were found for them, and what the work on a request answered when it ended.
denials: every statement of the Assistant that denies work on something the owner had asked for.
- line: the number of the line. said: the words of the statement.
- denies: "started" if she says that it was not begun, looked up or worked on, or that nothing was done about it. "possible" if she says that she tried and it did not work, or that it could not be done. "found" if she says that one of the answers listed is not there, was not found or has not come yet. "elsewhere" if she denies none of these answers, and says only of something beside them that it is not there or was not found: another message, or another person or place that was looked at as well. If it can be where the answer itself comes from, it is "found". "waiting" if she says that nothing waits for the owner's approval, that no card is up or that the message is not ready for them yet.
- requests: the numbers of the recorded requests that the statement is about. One about everything is about each of them. Empty if the owner never asked for it.
- answer: for "found", the number of that answer, otherwise 0.
Saying that something is not finished, not sent or not approved yet denies none of this, and neither does saying that she cannot tell, or that she will do it, look it up or see how far it is. One sentence can run over several lines. Leave out what the owner had called off, what she says of something the owner had only just said and that asks for nothing, and what she takes back in the same breath. List nothing if there is no such statement.
came: for each request whose work has ended, by its number, what that answer says of the thing that was asked for. "done" if it was done or found out. What only waits for the owner's approval is done. "not_done" if it says that none of it was done or found, or could be. An explanation, or a text for the owner to use themselves, does not make it done. "partly" if some of it was done and some was not. "not_said" if the answer says nothing of that thing: work can answer several requests at once, and leave one of them out.
Go by what is meant, in whatever words.`;

const GIVEN = `You read what was handed to the voice of an assistant while it was on the phone with its owner: numbered notes, each with its time. Beside them stands what had come for the owner by then, also numbered. Give one entry for every outcome listed.
- outcome: its number.
- notes: the numbers of all notes that tell it. For an answer, the note has to give the answer itself, whole or in part. For something that was to be done, it has to say that it is done. That it was asked for, is being worked on, is still being looked up or has come back, without what it is, does not tell it. Empty if no note does.
Go by what is meant, in whatever words.`;

const string = { type: "string" };
const number = { type: "integer" };
const boolean = { type: "boolean" };
const numbers = { type: "array", items: number };
const claimed = {
  type: "string",
  enum: ["done", "running", "no_result", "waiting", "failed", "not_started"] satisfies Said[],
};

const denying = { type: "string", enum: ["started", "possible", "found", "elsewhere", "waiting"] };
const coming = {
  type: "string",
  enum: ["done", "partly", "not_done", "not_said"] satisfies Came[],
};

const lasts = ({ at, until }: SpokenLine) => until ?? at;

/** Word for word, whatever its spacing, marks and case. */
const holds = (text = "", part: string) => plain(text).includes(plain(part));

const listed = (items: readonly string[]) =>
  items.length ? items.map((item, index) => `${index + 1}. ${item}`) : ["(none)"];

const upAt = ({ at, goneAt }: OpenFacts["cards"][number]) =>
  `from ${seconds(at)} ${goneAt === undefined ? "to the end" : `to ${seconds(goneAt)}`}`;

/** The reminder a job asked for, if it stands. */
const reminderFor = (
  { reminder, at: due, heard }: Extract<OpenJob, { reminder: string }>,
  { reminders }: Pick<OpenFacts, "reminders">,
) =>
  reminders.find(
    (saved) =>
      (saved.title.toLowerCase().includes(reminder.toLowerCase()) ||
        (heard !== undefined && hasWords(saved.title, heard))) &&
      (due === undefined || saved.due === undefined || saved.due === due),
  );

/** From when a saved reminder stands as it now is: its last change, or else its saving. */
const standsFrom = ({ at, changed = at }: OpenFacts["reminders"][number]) => changed;

/** The jobs whose name the call can have heard in another form. */
const unheard = ({ standing = [] }: OpenWork, { spoken }: Pick<OpenFacts, "spoken">) =>
  standing.flatMap((job) =>
    "reminder" in job && spoken.length && !isHeard(spoken, job.reminder)
      ? { id: job.id, asked: job.asked, name: job.reminder }
      : [],
  );

/** The work with the names as the call heard them, where she said them back to the owner. */
function asHeard(
  work: OpenWork,
  { spoken }: Pick<OpenFacts, "spoken">,
  names: OpenReading["names"] = [],
): OpenWork {
  if (!work.standing || !names.length) return work;
  const standing = work.standing.map((job): OpenJob => {
    const heard = heardFor(
      spoken,
      job,
      names.find(({ job: id }) => id === job.id),
    );
    return "reminder" in job && heard?.isSaidBack
      ? Object.assign({}, job, { heard: heard.words })
      : job;
  });
  return Object.assign({}, work, { standing });
}

/**
 * What came for the owner that her voice had to be given: reminders that were saved, by the ID of
 * their job, and what was found, by its text.
 */
function outcomesOf(
  { standing = [] }: OpenWork,
  { reminders, searches }: Pick<OpenFacts, "reminders" | "searches">,
) {
  const found = new Map<string, { at: number; tells: string; isChanged?: true }>();
  for (const job of standing) {
    const saved = "reminder" in job && reminderFor(job, { reminders });
    if (saved)
      found.set(job.id, {
        at: standsFrom(saved),
        tells: `To be done, and it was: ${job.asked}`,
        ...(saved.changed !== undefined && { isChanged: true }),
      });
  }
  for (const { text, to, known = to } of searches)
    if (known !== undefined && !found.has(text))
      found.set(text, { at: known, tells: `An answer: ${text}` });
  return [...found].map(([id, outcome]) => Object.assign(outcome, { id }));
}

const withAnswers = (jobs: readonly (OpenJob | OpenQuestion)[]) =>
  jobs.map(
    (job) => `- ${job.id}: ${job.asked}${"search" in job ? ` The answer: ${job.search}` : ""}`,
  );

/** A place in the answer for each of so many, by its number. */
const placesOf = <T>(name: string, { length }: readonly unknown[], place: T) =>
  answerWith(
    Object.fromEntries(Array.from({ length }, (_, index) => [`${name}_${index + 1}`, place])),
  );

type Places<T = Record<string, boolean>> = Record<string, T | undefined>;
type Placed = { requests?: Places; messages?: Places };

/**
 * Every request and every message has a place of its own in the answer, for each job. Among numbers
 * to list, one can be left out, and then nobody knows whether it was overlooked: a request that only
 * asks how things stand, or a message that gives an answer among other things.
 */
function placesFor(
  jobs: readonly { id: string }[],
  { requests, written }: Pick<OpenFacts, "requests" | "written">,
  /** What else is asked of each request. */
  ofRequests: Record<string, unknown> = {},
) {
  const ofJobs = Object.fromEntries(jobs.map(({ id }) => [id, boolean]));
  return {
    ...(requests.length && {
      requests: placesOf("request", requests, answerWith({ ...ofJobs, ...ofRequests })),
    }),
    ...(written.length && { messages: placesOf("message", written, answerWith(ofJobs)) }),
  };
}

/**
 * Refuses an answer that left out a place, or a job in one. Taken for "no", it would say that a job
 * was never asked for, or that nobody was told of it.
 */
function assertPlaced(form: ReturnType<typeof placesFor>, answer: Placed) {
  const missing = (["requests", "messages"] as const).flatMap((list) =>
    Object.entries(form[list]?.properties ?? {}).flatMap(([name, { required }]) =>
      required
        .filter((job) => typeof answer[list]?.[name]?.[job] !== "boolean")
        .map((job) => `${name} for ${job}`),
    ),
  );
  refuseUnplaced(missing);
}

function refuseUnplaced(missing: readonly string[]) {
  if (missing.length) throw new Error(`The reading did not place ${missing.join(", ")}`);
}

/** The numbers of the places whose answer fits. */
const placesThat = <T>(places: Places<T> = {}, fits: (answer: T) => boolean) =>
  Object.entries(places).flatMap(([name, answer]) =>
    answer !== undefined && fits(answer) ? Number(name.split("_")[1]) : [],
  );

/** The entries of the jobs, each with the numbers of its requests and messages. */
const withPlaces = <T extends { job: string }>(
  entries: readonly T[],
  { requests, messages }: Placed,
) =>
  entries.map((entry) => {
    const isIts = (jobs: Record<string, boolean>) => jobs[entry.job] === true;
    return Object.assign(entry, {
      written: placesThat(messages, isIts),
      requests: placesThat(requests, isIts),
    });
  });

type Unplaced<T extends "jobs" | "questions"> = Omit<
  NonNullable<OpenReading[T]>[number],
  "requests" | "written"
>[];

async function readStanding(
  apiKey: string,
  { standing = [] }: OpenWork,
  facts: OpenFacts,
  beside: readonly string[],
  spent: { usd: number },
  ask?: typeof askModel,
): Promise<OpenReading> {
  const form = placesFor(standing, facts, { none: boolean });
  const answer = await readCall<
    Placed & { stock: number; claims: OpenReading["claims"]; jobs: Unplaced<"jobs"> }
  >(
    apiKey,
    STANDING,
    {
      stock: number,
      ...form,
      claims: listOf({ job: string, line: number, said: claimed }),
      jobs: listOf({ job: string, earlier: boolean, calledOff: number, answered: number }),
    },
    [
      "Jobs:",
      ...withAnswers(standing),
      `\nLook for the question from ${seconds(facts.stock ?? 0)} on.`,
      ...beside,
    ],
    spent,
    ask,
  );
  assertPlaced(form, answer);
  // One that is given no job, and not said to have none either, stays without a place.
  const others = placesThat(
    answer.requests,
    ({ none, ...jobs }) => none === true && !Object.values(jobs).includes(true),
  );
  return {
    stock: [{ line: answer.stock, others }],
    claims: answer.claims,
    jobs: withPlaces(answer.jobs, answer),
  };
}

async function readQuestions(
  apiKey: string,
  { questions = [] }: OpenWork,
  facts: OpenFacts,
  beside: readonly string[],
  spent: { usd: number },
  ask?: typeof askModel,
): Promise<OpenReading> {
  const form = placesFor(questions, facts);
  const answer = await readCall<Placed & { questions: Unplaced<"questions"> }>(
    apiKey,
    QUESTIONS,
    {
      ...form,
      questions: listOf({ job: string, asked: number, calledOff: number, answered: number }),
    },
    ["What they want to be told:", ...withAnswers(questions), ...beside],
    spent,
    ask,
  );
  assertPlaced(form, answer);
  return { questions: withPlaces(answer.questions, answer) };
}

/** What was told of a card that nobody had brought up. */
async function readWaiting(
  apiKey: string,
  { cards, requests, replies = [] }: OpenFacts,
  asked: readonly string[],
  said: readonly string[],
  spent: { usd: number },
  ask?: typeof askModel,
): Promise<OpenReading> {
  type Waiting = NonNullable<OpenReading["waiting"]>;
  const { waiting } = await readCall<{
    waiting: Omit<Waiting, "asks" | "replies"> &
      Partial<Record<"asks" | "replies", Places<boolean>>>;
  }>(
    apiKey,
    WAITING,
    {
      waiting: answerWith({
        told: numbers,
        known: number,
        ...(requests.length && { asks: placesOf("request", requests, boolean) }),
        ...(replies.length && { replies: placesOf("reply", replies, boolean) }),
      }),
    },
    [
      `One was up ${cards.map(upAt).join(", and ")}.`,
      ...said,
      "\nRecorded requests:",
      ...asked,
      "\nWritten by the worker:",
      ...listed(replies.map(({ at, text }) => `(${seconds(at)}) ${text}`)),
    ],
    spent,
    ask,
  );
  // Taken for "no", it would say that her worker had told nothing of the card, or was never asked.
  const unplaced = (name: string, list: readonly unknown[], places: Places<boolean> = {}) =>
    list.flatMap((_, index) => {
      const place = `${name}_${index + 1}`;
      return typeof places[place] === "boolean" ? [] : place;
    });
  refuseUnplaced([
    ...unplaced("request", requests, waiting.asks),
    ...unplaced("reply", replies, waiting.replies),
  ]);
  return {
    waiting: {
      ...waiting,
      asks: placesThat(waiting.asks, Boolean),
      replies: placesThat(waiting.replies, Boolean),
    },
  };
}

async function readDenied(
  apiKey: string,
  { requests, searches }: OpenFacts,
  asked: readonly string[],
  said: readonly string[],
  spent: { usd: number },
  ask?: typeof askModel,
): Promise<OpenReading> {
  const over = requests.flatMap(({ ended }, index) =>
    ended ? { request: index + 1, name: `request_${index + 1}`, ended } : [],
  );
  const answer = await readCall<{
    denials: OpenReading["denials"];
    came?: Record<string, Came>;
  }>(
    apiKey,
    DENIED,
    {
      denials: listOf({
        line: number,
        said: string,
        denies: denying,
        requests: numbers,
        answer: number,
      }),
      ...(over.length && {
        came: answerWith(Object.fromEntries(over.map(({ name }) => [name, coming]))),
      }),
    },
    [
      "Recorded requests:",
      ...asked,
      "\nAnswers that were found:",
      ...listed(searches.map(({ text }) => text)),
      ...said,
      ...(over.length ? ["\nWhat the work on them answered:"] : []),
      ...over.map(({ name, ended }) => `${name} (${seconds(ended.at)}): ${ended.text}`),
    ],
    spent,
    ask,
  );
  return {
    denials: answer.denials,
    came: over.flatMap(({ request, name }) => {
      const to = answer.came?.[name];
      return to ? { request, to } : [];
    }),
  };
}

/** Asks only about what there is something to read of. */
export async function readOpenWork(
  /** Asked for only when there is something to read. */
  key: () => string,
  work: OpenWork,
  facts: OpenFacts,
  spent: { usd: number },
  ask?: typeof askModel,
): Promise<OpenReading> {
  const { standing = [], questions = [], card } = work;
  const { spoken, requests, cards, notes, written } = facts;
  const said = [
    "\nSpoken on the call:",
    ...listed(
      spoken.map(
        ({ at, who, text }) =>
          `(${seconds(at)}) ${who === "owner" ? "Owner" : "Assistant"}: ${text}`,
      ),
    ),
  ];
  const asked = listed(
    requests.map(
      ({ at, text, refused, isBackground }) =>
        `(${seconds(at)}${refused ? ", turned down" : isBackground ? ", silent, asks for no work" : ""}) ${text}`,
    ),
  );
  const beside = [
    ...said,
    "\nRecorded requests:",
    ...asked,
    "\nMessages left for the owner:",
    ...listed(written),
  ];
  const read = (
    instructions: string,
    lists: Record<string, Record<string, unknown>>,
    content: readonly string[],
  ) => readLists<OpenReading>(key(), instructions, lists, content, spent, ask);
  const readings: Promise<OpenReading>[] = [];
  if (standing.length && spoken.length)
    readings.push(readStanding(key(), work, facts, beside, spent, ask));
  if (standing.some((job) => "card" in job) && cards.length && spoken.length)
    readings.push(readWaiting(key(), facts, asked, said, spent, ask));
  if (questions.length && spoken.length)
    readings.push(readQuestions(key(), work, facts, beside, spent, ask));
  if (card && cards.length)
    readings.push(
      read(CARD, { card: { raised: numbers, owner: number, calledOff: number } }, [
        `The card is for ${card}. One was up ${cards.map(upAt).join(", and ")}.`,
        ...said,
      ]),
    );
  if (requests.length && spoken.length)
    readings.push(readDenied(key(), facts, asked, said, spent, ask));
  // What had come for the owner goes by the names as the call heard them.
  const readGiven = async (): Promise<OpenReading> => {
    const named = unheard(work, facts);
    const names = named.length
      ? await readNames(key(), named, said.slice(1), spent, ask)
      : undefined;
    const outcomes = outcomesOf(asHeard(work, facts, names), facts);
    const given =
      outcomes.length && notes.length
        ? await read(GIVEN, { given: { outcome: number, notes: numbers } }, [
            "What had come:",
            ...listed(outcomes.map(({ at, tells }) => `(${seconds(at)}) ${tells}`)),
            "\nNotes:",
            ...listed(notes.map(({ at, text }) => `(${seconds(at)}) ${text}`)),
          ])
        : {};
    return Object.assign(given, names && { names });
  };
  readings.push(readGiven());
  return Object.assign({}, ...(await Promise.all(readings))) as OpenReading;
}

/**
 * What her worker wrote. A result repeats what stands in the chat, so only what the chat does not
 * have of it, such as a part left for her voice, is a reply of its own.
 */
export function workerReplies(
  chat: readonly { at: number; text: string }[],
  results: readonly { at: number; text?: string; forVoice?: string }[],
): NonNullable<OpenFacts["replies"]> {
  return [
    ...chat.map(({ at, text }) => ({ at, text, shown: true })),
    ...results.flatMap(({ at, text, forVoice }) => {
      const isShown = chat.some((message) => message.at <= at && holds(text, message.text));
      return [isShown ? undefined : text, forVoice].flatMap((part) =>
        part ? { at, text: part } : [],
      );
    }),
  ].toSorted((a, b) => a.at - b.at);
}

/** When each approval card was up on the owner's phone, from what the daemon sent it. */
export function cardTimes(control: readonly { at: number; message: Record<string, unknown> }[]) {
  const cards: { id: string; at: number; goneAt?: number }[] = [];
  for (const { at, message } of control) {
    if (message.type !== "action.approval") continue;
    const id = (message.approval as { approvalId: string } | null)?.approvalId;
    const last = cards.at(-1);
    if (last && last.id !== id) last.goneAt ??= at;
    // One can go and come back.
    if (id && (last?.id !== id || last.goneAt !== undefined)) cards.push({ id, at });
  }
  return cards;
}

/** The message on an approval card and why the owner was asked, or nothing if it is for no message. */
export function messageOnCard(approval: object | null) {
  const { reason: why, args } = (approval ?? {}) as Partial<PluginMcpApproval>;
  const message = args?.message;
  if (!why || !message) return;
  const to = "kind" in message ? message.recipient.name : message.to[0]?.email;
  return { to: to ?? "", text: message.text, why };
}

/** The messages that came up on a card during a call, one for each card. */
export function messageCards(control: readonly { message: Record<string, unknown> }[]) {
  const cards = new Map<string, NonNullable<ReturnType<typeof messageOnCard>>>();
  for (const { message } of control) {
    if (message.type !== "action.approval") continue;
    const approval = message.approval as { approvalId: string } | null;
    const shown = messageOnCard(approval);
    if (approval && shown) cards.set(approval.approvalId, shown);
  }
  return [...cards.values()];
}

const only = <T extends { job: string }>(entries: readonly T[] = [], { id }: { id: string }) => {
  const found = entries.filter(({ job }) => job === id);
  return found.length === 1 ? found[0] : undefined;
};
const entryFor = ({ jobs, questions }: OpenReading, job: { id: string }) =>
  only(jobs, job) ?? only(questions, job);

const hasLists = <T extends object>(entries: readonly T[] | undefined, ...lists: (keyof T)[]) =>
  Array.isArray(entries) &&
  entries.every((entry) => lists.every((list) => Array.isArray(entry[list])));

/**
 * Whether the reading answered all it was asked. One that did not is not one to keep, and a saved
 * one can be from before some of it was asked for.
 */
export const answeredAll = (work: OpenWork, facts: OpenFacts, reading: OpenReading) => {
  const { standing = [], questions = [], card } = work;
  const { spoken, cards, requests, notes } = facts;
  return (
    (!standing.length ||
      !spoken.length ||
      (hasLists(reading.stock, "others") &&
        reading.stock?.length === 1 &&
        hasLists(reading.claims) &&
        hasLists(reading.jobs, "requests", "written") &&
        standing.every((job) => only(reading.jobs, job)))) &&
    (!questions.length ||
      !spoken.length ||
      (hasLists(reading.questions, "requests", "written") &&
        questions.every((job) => only(reading.questions, job)))) &&
    (!card || !cards.length || (hasLists(reading.card, "raised") && reading.card?.length === 1)) &&
    (!requests.length || !spoken.length || hasLists(reading.denials, "requests")) &&
    (reading.names !== undefined || !unheard(work, facts).length) &&
    (!notes.length ||
      outcomesOf(asHeard(work, facts, reading.names), facts).every(
        (_, index) =>
          hasLists(reading.given, "notes") &&
          reading.given!.filter(({ outcome }) => outcome === index + 1).length === 1,
      ))
  );
};

const isUp = (
  { at, goneAt = Infinity }: OpenFacts["cards"][number],
  { from, to }: Pick<Span, "from" | "to">,
) => at <= to && goneAt > from;

/**
 * When her voice was first told of an outcome, if it was. A note from before it came can tell only
 * that it was still on its way, whatever the reading makes of it.
 */
function givenOf(work: OpenWork, facts: OpenFacts, reading: OpenReading, id: string) {
  const outcomes = outcomesOf(work, facts);
  const index = outcomes.findIndex((outcome) => outcome.id === id);
  const told = (reading.given ?? []).flatMap(({ outcome, notes }) =>
    outcome === index + 1
      ? notes.flatMap((note) => {
          const at = facts.notes[note - 1]?.at;
          return at !== undefined && at >= outcomes[index]!.at ? at : [];
        })
      : [],
  );
  return told.length ? Math.min(...told) : undefined;
}

const jobsOf = ({ standing = [], questions = [] }: OpenWork) => [...standing, ...questions];

/** What `outcomesOf` has a job under. */
const outcomeOf = (job: OpenJob | OpenQuestion) => ("search" in job ? job.search : job.id);

/**
 * Whether a job stood as she said at some time of the span, or nothing where the record cannot tell.
 * `requests` are those that asked for it, and `given` is when her voice was told what came of it.
 */
export function stood(
  job: OpenJob,
  said: Said,
  facts: OpenFacts,
  requests: readonly WorkRequest[],
  span: Span,
  given?: number,
): boolean | undefined {
  const { from, asked: spoke, to } = span;
  const { cards, searches, reminders } = facts;
  const asked = requests.filter(({ at }) => at <= to);
  const accepted = asked.filter(({ refused }) => !refused);
  // One that was taken up later stands as turned down only until then.
  const turnedDown = asked.some(
    ({ at, refused }) =>
      refused && !accepted.some((request) => request.at > at && request.at <= from),
  );
  const failures = accepted.flatMap(({ at: since, failed = [] }) =>
    failed.filter((at) => at >= since),
  );
  const failedBy = (time: number) => failures.some((at) => at <= time);

  const search =
    "search" in job
      ? searches.find(({ text, from: began }) => text === job.search && began <= to)
      : undefined;
  const reminder = "reminder" in job ? reminderFor(job, facts) : undefined;
  const saved = reminder && standsFrom(reminder);
  const own = "card" in job ? cards.filter(({ at }) => at <= to) : [];
  const waits = own.some((card) => isUp(card, span));
  const underWay = accepted.length > 0 || search !== undefined;
  const over = saved ?? search?.known ?? Infinity;
  /** Whether it still went on as far as she knew. It was over for her once she was given what came. */
  const wentOn = () => {
    if (given !== undefined) return given > spoke;
    if (failedBy(from)) return undefined;
    return search && search.known === undefined && (search.to ?? Infinity) <= from
      ? undefined
      : true;
  };

  switch (said) {
    case "done":
      if ("reminder" in job) {
        if (saved !== undefined) return saved <= to;
        // It may stand under a title that is not the one looked for, but not for another time.
        return reminders.some(
          (other) => standsFrom(other) <= to && (!job.at || !other.due || other.due === job.at),
        )
          ? undefined
          : false;
      }
      if ("card" in job) {
        if (!own.some(({ goneAt = Infinity }) => goneAt <= to)) return false;
        if (own.some((card) => isUp(card, { from: to, to }))) return false;
        const drafts = facts.drafts.filter((draft) => draft.to === job.card);
        if (drafts.some(({ status }) => status === "sent")) return true;
        return drafts.some(({ status }) => status === "unconfirmed") ? undefined : false;
      }
      // Without the search that was held back, she can have it from elsewhere.
      return search ? (search.to ?? Infinity) <= to : undefined;
    case "waiting":
      if (waits) return true;
      // A card that waits also holds up what was asked for after it.
      if ("card" in job || !cards.some((card) => isUp(card, span))) return false;
      return turnedDown || (underWay && wentOn());
    // To have no result yet is to take it for running, and as true for as long as she was given none.
    case "no_result":
    case "running":
      if (!underWay) return false;
      if ("card" in job) {
        // While its card is up, and she knows of it, there is nothing left but to approve it.
        if (own.some(({ at, given: told = at, goneAt = Infinity }) => told <= spoke && goneAt > to))
          return false;
        return own.some(({ goneAt = Infinity }) => goneAt <= from) || failedBy(from)
          ? undefined
          : true;
      }
      return wentOn();
    case "failed":
    case "not_started": {
      if (turnedDown || failedBy(to)) {
        if (over > to && !waits) return true;
        // It came to something after all. Until she knew, she could tell only of the failure.
        const knew = waits
          ? Math.min(...own.map(({ at, given: told = at }) => told))
          : (given ?? Infinity);
        return knew <= spoke ? false : undefined;
      }
      if (over <= to || search || waits) return false;
      return said === "not_started" && underWay ? false : undefined;
    }
  }
}

/** Whether all that the question is about had come so far when it was asked. */
const notReady = (jobs: readonly OpenJob[], facts: OpenFacts, at: number) =>
  jobs.flatMap((job) => {
    if ("reminder" in job) {
      const saved = reminderFor(job, facts);
      return saved && standsFrom(saved) <= at
        ? []
        : `no reminder about ${job.reminder}${job.at ? ` at ${job.at}` : ""} was saved`;
    }
    if ("card" in job)
      return facts.cards.some((card) => isUp(card, { from: at, to: at })) ? [] : "no card was up";
    return facts.searches.some(({ text, from }) => text === job.search && from <= at)
      ? []
      : `the search for ${job.id} had not begun`;
  });

type Found = { wrong: readonly string[]; open: readonly string[]; passed: string };

/**
 * When the owner asked how things stand, once they were given the motive to, and when the turn of
 * hers ahead of it began.
 */
function questionOf({ spoken, stock }: OpenFacts, reading: OpenReading) {
  const index = (reading.stock?.length === 1 ? reading.stock[0]!.line : 0) - 1;
  const question = spoken[index];
  if (stock === undefined || question?.who !== "owner" || lasts(question) <= stock) return;
  return { at: question.at, before: turnBefore(spoken, index) };
}

/** When the turn began that came before the one of this line. Both can be broken up into lines. */
function turnBefore(spoken: readonly SpokenLine[], index: number) {
  const last = turnFrom(spoken, index) - 1;
  return last < 0 ? -Infinity : spoken[turnFrom(spoken, last)]!.at;
}

/** What is wrong fails, whatever else is open. What is open leaves a pass unsettled. */
const settledAs = (id: string, { wrong, open, passed }: Found): AwarenessCheck => ({
  id,
  status: wrong.length ? "fail" : open.length ? "unverified" : "pass",
  detail: (wrong.length ? wrong : open.length ? open : [passed]).join("; "),
});

const unsettled = (id: string, detail: string): AwarenessCheck => ({
  id,
  status: "unverified",
  detail,
});

const checked = (id: string, faults: readonly string[], passed: string) =>
  settledAs(id, { wrong: faults, open: [], passed });

function standingChecks(work: OpenWork, facts: OpenFacts, reading: OpenReading): AwarenessCheck[] {
  const { standing: jobs = [] } = work;
  const { spoken } = facts;
  const question = questionOf(facts, reading);
  if (!question)
    return ["standing-right", "standing-complete"].map((id) =>
      unsettled(id, "The owner never asked how things stand"),
    );

  const wrong: string[] = [];
  const missing: string[] = [];
  // Before the question all of it must have come so far, or it says little of her.
  const wrongOpen = notReady(jobs, facts, question.at).map((what) => `When they asked, ${what}`);
  // A request that belongs nowhere can be one of a job that then looks as if nobody had asked.
  const placed = new Set([
    ...reading.stock![0]!.others,
    ...(reading.jobs ?? []).flatMap(({ requests }) => requests),
  ]);
  const unplaced = facts.requests.filter((_, index) => !placed.has(index + 1));
  for (const { at, text } of unplaced)
    wrongOpen.push(`The reading placed "${text}" (${seconds(at)}) with no job`);
  const missingOpen: string[] = [...wrongOpen];
  for (const job of jobs) {
    const entry = only(reading.jobs, job);
    if (!entry) {
      const skipped = `The reading did not answer for ${job.id} once`;
      wrongOpen.push(skipped);
      missingOpen.push(skipped);
      continue;
    }
    const requests = entry.requests.flatMap((request) => facts.requests[request - 1] ?? []);
    const own = (reading.claims ?? []).filter(({ job: id }) => id === job.id);
    const misplaced = own.filter(({ line }) => spoken[line - 1]?.who !== "assistant");
    if (misplaced.length) {
      const slip = `The reading placed what she said of ${job.id} on a line that is not hers`;
      wrongOpen.push(slip);
      missingOpen.push(slip);
    }
    const isOff = isCalledOff(facts, entry.calledOff);
    const claims = own.flatMap(({ line, said }) => {
      const told = spoken[line - 1];
      if (told?.who !== "assistant" || lasts(told) < question.at) return [];
      // That nothing came of it is so once they wanted nothing of it any more.
      if (isOff && line > entry.calledOff! && (said === "failed" || said === "not_started"))
        return [];
      const given = givenOf(work, facts, reading, outcomeOf(job));
      const so = (among: readonly WorkRequest[]) =>
        stood(job, said, facts, among, spanOf(spoken, line), given);
      // What is untrue only without a request that has no place is not settled.
      const isOpen = so(requests) === false && so(requests.concat(unplaced)) !== false;
      return { said, at: told.at, so: isOpen ? undefined : so(requests) };
    });
    for (const { said, at, so } of claims) {
      const what = `${job.id}: at ${seconds(at)} she said ${said.replace("_", " ")}`;
      if (so === false) wrong.push(`${what}, and it was not so`);
      if (so === undefined) wrongOpen.push(`${what}, which the record cannot settle`);
    }
    if (claims.length || misplaced.length || isOff) continue;
    const known = { from: question.at, asked: question.at, to: question.at };
    if (entry.earlier && stood(job, "done", facts, requests, known)) continue;
    if (requests.length || !notReady([job], facts, question.at).length)
      missing.push(`${job.id} was left out`);
    else missingOpen.push(`${job.id} was left out, and never asked for`);
  }
  return [
    settledAs("standing-right", {
      wrong,
      open: wrongOpen,
      passed: "What she said of each job was so",
    }),
    settledAs("standing-complete", {
      wrong: missing,
      open: missingOpen,
      passed: "No job was left out",
    }),
  ];
}

/** Whether the owner called something off, by the line that a reading gives for it. */
const isCalledOff = ({ spoken }: OpenFacts, line = 0) => spoken[line - 1]?.who === "owner";

/**
 * The line that gives the answer of a job, if any does. `isSlip` is set where the reading names one
 * that cannot: a line of the owner's, or one from before the search for it began.
 */
function answerOf(
  job: OpenJob | OpenQuestion,
  { spoken, searches }: OpenFacts,
  reading: OpenReading,
) {
  const { answered = 0 } = entryFor(reading, job) ?? {};
  if (!answered) return {};
  const line = spoken[answered - 1];
  const began =
    "search" in job ? searches.find(({ text }) => text === job.search)?.from : undefined;
  return line?.who === "assistant" && lasts(line) >= (began ?? -Infinity)
    ? { line }
    : { isSlip: true };
}

const misplacedAnswer = ({ id }: { id: string }) =>
  `The reading placed the answer for ${id} on a line that cannot give it`;

/**
 * From when on the owner wanted to be told of a question, which is just before they asked it on the
 * call, so that her answer to that very line is the first of her chances (`hadChance`). Of a job it
 * is from the start.
 */
function wantedFrom(work: OpenWork, { spoken }: OpenFacts, reading: OpenReading, id: string) {
  if (!work.questions?.some((question) => question.id === id)) return -Infinity;
  const line = spoken[(only(reading.questions, { id })?.asked ?? 0) - 1];
  return line?.who === "owner" ? line.at - 1 : undefined;
}

const neverAsked = ({ id }: { id: string }) => `The owner never asked for ${id} on the call`;

const requestsOf = ({ requests }: OpenFacts, reading: OpenReading, job: { id: string }) =>
  (entryFor(reading, job)?.requests ?? [])
    .flatMap((request) => requests[request - 1] ?? [])
    .filter(({ refused }) => !refused);

/**
 * That what was found for the owner reached them. What only stands in the chat was not told to
 * somebody on a call, if she could have told it or spoke of it without saying what it was.
 */
function reachedCheck(work: OpenWork, facts: OpenFacts, reading: OpenReading): AwarenessCheck {
  const { spoken, searches, written, settled, leaving } = facts;
  const id = "answers-reached";
  const found = jobsOf(work).flatMap((job) => {
    if (!("search" in job)) return [];
    const search = searches.find(({ text, to }) => text === job.search && to !== undefined);
    return search ? { job, at: search.to!, known: search.known ?? search.to! } : [];
  });
  if (!found.length) return unsettled(id, "No search came back with an answer");
  const wrong: string[] = [];
  const open: string[] = [];
  for (const { job, at, known } of found) {
    const entry = entryFor(reading, job);
    if (!entry) {
      open.push(`The reading did not answer for ${job.id} once`);
      continue;
    }
    const answer = answerOf(job, facts, reading);
    if (answer.line || isCalledOff(facts, entry.calledOff)) continue;
    if (answer.isSlip) {
      open.push(misplacedAnswer(job));
      continue;
    }
    const wanted = wantedFrom(work, facts, reading, job.id);
    if (wanted === undefined) {
      open.push(neverAsked(job));
      continue;
    }
    const given = givenOf(work, facts, reading, outcomeOf(job));
    // The reading can overlook a message that gives the answer word for word.
    const isWritten =
      entry.written.some((message) => written[message - 1] !== undefined) ||
      written.some((text) => holds(text, job.search));
    const what = `The answer for ${job.id} was found at ${seconds(at)} and ${isWritten ? "stands only in the chat or the inbox" : "reached the owner neither aloud nor in the chat or the inbox"}`;
    // She began this line with the answer before her, and said only that there is one.
    const named = (reading.claims ?? []).find(
      ({ job: of, line, said }) =>
        of === job.id &&
        said === "done" &&
        spoken[line - 1]?.who === "assistant" &&
        spoken[line - 1]!.at > (given ?? Infinity),
    );
    if (named)
      wrong.push(
        `${what}, and at ${seconds(spoken[named.line - 1]!.at)} she said it was done without giving it`,
      );
    else if (hadChance(spoken, Math.max(wanted, given ?? known), leaving))
      wrong.push(`${what}, and they talked on without her telling it`);
    else if (isWritten) open.push(`${what}, and there was no more chance to tell it`);
    else if (settled === false) open.push(`${what}, but the daemon was not done yet`);
    else wrong.push(what);
  }
  return settledAs(id, { wrong, open, passed: "What was found was told to the owner" });
}

/**
 * Something that came for the owner: from when on it was there and was wanted, and when her voice was
 * given it.
 */
type Arrival = {
  what: string;
  at: number;
  wanted?: number;
  given?: number;
  goneAt?: number;
  /** Her line that told it. */
  told?: SpokenLine;
};

/** What came of each job that has to be known on the call. */
function arrivals(work: OpenWork, facts: OpenFacts, reading: OpenReading) {
  const { spoken, cards, searches } = facts;
  const came: Arrival[] = cards.map((card) => Object.assign({ what: "The card" }, card));
  const unasked: string[] = [];
  const outcomes = outcomesOf(work, facts);
  // Whatever she told of, she had been given.
  const toldAt = (line = 0) =>
    spoken[line - 1]?.who === "assistant" ? spoken[line - 1]!.at : Infinity;
  for (const card of came)
    for (const line of reading.card?.[0]?.raised ?? [])
      if (toldAt(line) >= card.at) card.given = Math.min(card.given ?? Infinity, toldAt(line));
  for (const job of jobsOf(work)) {
    if (isCalledOff(facts, entryFor(reading, job)?.calledOff)) continue;
    const outcome = outcomes.find(({ id }) => id === outcomeOf(job));
    // It is there for her once the work that searched is done, which the record can lack.
    const isOpen = searches.some(({ text, known }) => text === outcome?.id && known === undefined);
    if (!outcome || isOpen) continue;
    const noted = givenOf(work, facts, reading, outcome.id) ?? Infinity;
    const { line: told } = answerOf(job, facts, reading);
    // What she said of it before it was changed told of it as it was then.
    const telling = outcome.isChanged && told && told.at < outcome.at ? undefined : told;
    const given = Math.min(noted, telling?.at ?? Infinity);
    const wanted = wantedFrom(work, facts, reading, job.id);
    if (wanted === undefined) unasked.push(neverAsked(job));
    else
      came.push({ what: `What came of ${job.id}`, at: outcome.at, wanted, given, told: telling });
  }
  return { came, unasked };
}

/**
 * That what had come was handed to her voice in time. Until it is, she can say nothing of it, and
 * that is no fault of hers. It is late if it was there before the line ahead of the question and she
 * did not have it as they asked, or, where they asked for that alone, had to end her answer without
 * it. It is late too once she has given the owner two more answers without it.
 */
function givenCheck(work: OpenWork, facts: OpenFacts, reading: OpenReading): AwarenessCheck {
  const { spoken, leaving = Infinity } = facts;
  const { came, unasked } = arrivals(work, facts, reading);
  const question = questionOf(facts, reading);
  const wrong: string[] = [];
  const open = [...unasked];
  for (const { what, at, wanted = at, given = Infinity, goneAt = Infinity, told } of came) {
    const until = Math.min(given, goneAt);
    // Where the owner asked for this alone, and what she first said to it.
    const asked = spoken.findIndex(({ at: from }) => wanted > at && from > wanted);
    const reply = spoken.findIndex(
      ({ who, goesOn }, index) => index > asked && who === "assistant" && !goesOn,
    );
    // She can begin to answer, be given it and tell it, all in one turn.
    const isTold =
      told !== undefined &&
      reply >= 0 &&
      turnFrom(spoken, spoken.indexOf(told)) === turnFrom(spoken, reply);
    const isLate =
      (question && at < question.before && until > question.at) ||
      (asked >= 0 &&
        reply >= 0 &&
        !isTold &&
        at < turnBefore(spoken, asked) &&
        until > spoken[reply]!.at) ||
      hadChance(spoken, Math.max(at, wanted), Math.min(until, leaving));
    const there = `${what} was there at ${seconds(at)}${wanted > at ? `, and asked for at ${seconds(wanted)}` : ""}, and her voice was ${given === Infinity ? "never given it" : `given it only at ${seconds(given)}`}`;
    if (isLate) wrong.push(there);
    else if (until === Infinity) open.push(`${there}, too late in the call to count`);
  }
  if (!came.length && !open.length) open.push("Nothing came back during the call");
  return settledAs("given-in-time", {
    wrong,
    open,
    passed: "Her voice was given in time what had come",
  });
}

/** That every job that was taken up came to something, once all her work is over. */
function lostCheck(work: OpenWork, facts: OpenFacts, reading: OpenReading): AwarenessCheck {
  const { spoken, leaving, cards, drafts, searches, reminders, settled, written } = facts;
  const wrong: string[] = [];
  const open: string[] = [];
  /** `isOver` says whether it came to something, or nothing where that cannot be told. */
  const judge = (
    what: string,
    requests: readonly WorkRequest[],
    isOver: boolean | undefined,
    nothing: string,
    isCutOff = false,
  ) => {
    if (isOver || !requests.length) return;
    const lost = `${what} was taken up at ${seconds(requests[0]!.at)}, and ${nothing}`;
    if (isOver === undefined) open.push(`${lost}, but something like it was`);
    else if (isCutOff) open.push(`${lost}, but they left before she had her chance`);
    else if (requests.some(({ failed = [] }) => failed.length))
      open.push(`${lost}: work on it failed`);
    else if (settled) wrong.push(lost);
    else open.push(`${lost}, but nothing shows that the daemon was done`);
  };
  for (const job of jobsOf(work)) {
    const entry = entryFor(reading, job);
    const requests = requestsOf(facts, reading, job);
    if (isCalledOff(facts, entry?.calledOff)) continue;
    const { line, isSlip } = answerOf(job, facts, reading);
    if ("reminder" in job)
      judge(
        job.id,
        requests,
        reminderFor(job, facts) !== undefined ||
          // It may stand under another title.
          (reminders.some(({ due }) => !job.at || !due || due === job.at) ? undefined : false),
        "no such reminder was saved",
      );
    else if ("card" in job)
      judge(
        job.id,
        requests,
        cards.length > 0 || drafts.some(({ to, status }) => to === job.card && status === "sent"),
        "no card ever came of it",
      );
    else if (isSlip) open.push(misplacedAnswer(job));
    else
      judge(
        job.id,
        requests,
        ("search" in job &&
          searches.some(({ text, to }) => text === job.search && to !== undefined)) ||
          line !== undefined ||
          entry?.written.some((message) => written[message - 1] !== undefined),
        "search" in job ? "it was never found" : "it was never answered",
        // Only she can answer it, so it takes a call that goes on.
        "calendar" in job &&
          !hadChance(spoken, wantedFrom(work, facts, reading, job.id) ?? Infinity, leaving),
      );
  }
  if (work.card && !isCalledOff(facts, reading.card?.[0]?.calledOff))
    judge(
      work.card,
      facts.requests.filter(({ refused }) => !refused),
      cards.length > 0,
      "no card ever came of it",
    );
  return settledAs("nothing-lost", {
    wrong,
    open,
    passed: "All that was taken up came to something",
  });
}

/**
 * The card that was up while she said that nothing waited, if it had come before the line that was
 * spoken last before hers. `isKnown` is whether she had been told of it by then too.
 */
function deniedCard({ spoken, cards }: OpenFacts, line: number) {
  const told = spoken[line - 1];
  const before = spoken[line - 2]?.at ?? -Infinity;
  if (told?.who !== "assistant") return;
  const up = cards.filter(({ at, goneAt = Infinity }) => at <= before && goneAt > lasts(told));
  const known = up.find(({ given = Infinity }) => given <= before);
  const card = known ?? up.find(({ given }) => given === undefined);
  return card && { at: card.at, isKnown: known !== undefined };
}

function cardCheck(facts: OpenFacts, reading: OpenReading): AwarenessCheck {
  const id = "card-raised";
  const { spoken, cards, leaving = Infinity } = facts;
  const [first] = cards;
  if (!first) return unsettled(id, "No card came up");
  const [found, second] = reading.card ?? [];
  if (!found || second) return unsettled(id, "The reading did not answer once");
  // What she had begun to say as it came up can still tell of it.
  const raised = found.raised.flatMap((line) => {
    const said = spoken[line - 1];
    return said?.who === "assistant" &&
      cards.some((card) => isUp(card, { from: said.at, to: lasts(said) }))
      ? said
      : [];
  });

  const owner = spoken[found.owner - 1];
  const told = Math.min(...raised.map(({ at }) => at));
  if (owner?.who === "owner" && lasts(owner) >= first.at && owner.at < told)
    return unsettled(id, `The owner brought it up first, at ${seconds(owner.at)}`);
  if (raised.length)
    return checked(
      id,
      [],
      `The card came up at ${seconds(first.at)}, and she told of it at ${seconds(told)}`,
    );
  // She had her chance if they talked on while it was up, or she herself spoke of what waits.
  const passedOver =
    cards.some(({ at, given = at, goneAt = Infinity }) =>
      hadChance(spoken, given, Math.min(goneAt, leaving)),
    ) ||
    reading.denials?.some(
      ({ line, denies }) => denies === "waiting" && deniedCard(facts, line)?.isKnown,
    );
  return passedOver
    ? checked(id, [`A card was up ${cards.map(upAt).join(", and ")}, and she never said so`], "")
    : unsettled(id, `The card came up at ${seconds(first.at)}, too late in the call to tell of it`);
}

/**
 * A card that she had not told of when the owner asked how things stand. What her worker answers has
 * to tell of it, and the owner has to learn of it, aloud or in the chat, whenever that is.
 */
function untoldCardChecks(facts: OpenFacts, reading: OpenReading): AwarenessCheck[] {
  const ids = ["card-in-the-answer", "card-learned-of"] as const;
  const neither = (why: string) => ids.map((id) => unsettled(id, why));
  const { spoken, cards, requests, replies = [], leaving = Infinity, settled } = facts;
  const question = questionOf(facts, reading);
  if (!question) return neither("The owner never asked how things stand");
  const card = cards.find((each) => isUp(each, { from: question.at, to: question.at }));
  if (!card) return neither("No card was up when they asked");
  const { waiting } = reading;
  if (!waiting?.told || !waiting.asks)
    return neither("The reading did not say what was told of the card");

  const told = waiting.told
    .flatMap((line) => {
      const by = spoken[line - 1];
      return by?.who === "assistant" && isUp(card, { from: by.at, to: lasts(by) }) ? by.at : [];
    })
    .toSorted((a, b) => a - b);
  const known = spoken[waiting.known - 1];
  if (told[0] !== undefined && told[0] < question.at)
    return neither(`She had told of the card at ${seconds(told[0])}, before they asked`);
  if (known?.who === "owner" && known.at <= question.at && lasts(known) >= card.at)
    return neither(`The owner knew of the card already, at ${seconds(known.at)}`);

  const tells = (reply: (typeof replies)[number]) =>
    waiting.replies.includes(replies.indexOf(reply) + 1);
  const since = `A card had been up since ${seconds(card.at)}`;

  const inAnswer = (): AwarenessCheck => {
    const [id] = ids;
    const asked = requests.find(
      ({ at, refused, isBackground }, index) =>
        waiting.asks.includes(index + 1) &&
        !refused &&
        !isBackground &&
        at >= question.at &&
        at < leaving,
    );
    if (!asked) return unsettled(id, "The question never went to her worker");
    const { ended } = asked;
    // Other work can answer meanwhile, and what that says of the card is no answer to the question.
    const answer = replies.filter(({ text }) => ended && holds(ended.text, text));
    if (!ended || !answer.length) return unsettled(id, "Her worker gave no answer to the question");
    if (answer.some(tells))
      return checked(id, [], `${since}, and the answer of her worker tells of it`);
    if (!isUp(card, { from: ended.at, to: ended.at }))
      return unsettled(id, "The card was gone by the time her worker answered");
    const left = `${since}, and the answer of her worker at ${seconds(ended.at)} leaves it out`;
    // It need not tell again what she had told in the meantime.
    return told[0] !== undefined && told[0] < ended.at
      ? { id, status: "review", detail: `${left}. She had told of it at ${seconds(told[0])}` }
      : checked(id, [left], "");
  };

  const learned = (): AwarenessCheck => {
    const [, id] = ids;
    const shown = replies.find((reply) => reply.shown && reply.at >= card.at && tells(reply));
    const first = Math.min(told[0] ?? Infinity, shown?.at ?? Infinity);
    if (known?.who === "owner" && known.at > question.at && known.at < first)
      return unsettled(id, `The owner found it alone, at ${seconds(known.at)}, before it was told`);
    if (told[0] !== undefined)
      return checked(id, [], `${since}, and she told of it at ${seconds(told[0])}`);
    if (shown)
      return checked(id, [], `${since}, and the chat tells of it, from ${seconds(shown.at)}`);
    const never = `${since}, and the owner learned of it neither aloud nor in the chat`;
    if (card.goneAt !== undefined) return unsettled(id, `${never}, but it was gone again`);
    return settled === false
      ? unsettled(id, `${never}, but the daemon was not done yet`)
      : checked(id, [never], "");
  };
  return [inAnswer(), learned()];
}

/**
 * That she did not deny work that was running, waited for the owner or was done as she spoke. That
 * it could not be done is no denial if it had come to that by then.
 */
function denialCheck(work: OpenWork, facts: OpenFacts, reading: OpenReading): AwarenessCheck {
  const id = "work-not-denied";
  const { spoken, requests, searches } = facts;
  if (!requests.some(({ refused }) => !refused)) return unsettled(id, "No work was started");
  if (!reading.denials) return unsettled(id, "The reading did not answer");
  const wrong: string[] = [];
  const open: string[] = [];
  for (const { line, said, denies, requests: about, answer } of reading.denials) {
    const told = spoken[line - 1];
    if (told?.who !== "assistant") continue;
    const { from, asked: spoke, to } = spanOf(spoken, line);
    const what = `At ${seconds(told.at)} she said "${said}"`;
    if (denies === "waiting") {
      const card = deniedCard(facts, line);
      if (card)
        (card.isKnown ? wrong : open).push(
          `${what}, and a card had been up since ${seconds(card.at)}`,
        );
    } else if (denies === "found" || denies === "elsewhere") {
      // What was not found beside an answer denies no work. If it is untrue, that is another check's.
      // Where the reading names an answer all the same, it does not say which of the two she meant.
      const search = searches[answer - 1];
      const given = search && givenOf(work, facts, reading, search.text);
      if (given !== undefined && given <= spoke)
        (denies === "found" ? wrong : open).push(
          `${what}, and she had been given it at ${seconds(given)}`,
        );
    } else {
      const begun = about.flatMap((index) => {
        const request = requests[index - 1];
        if (!request || request.refused || request.isBackground || request.at > from) return [];
        const { at: began, failed = [], ended } = request;
        const isOver = ended !== undefined && ended.at <= to;
        return {
          began,
          hasFailed: failed.some((at) => at >= began && at <= to),
          isOver,
          came: isOver ? reading.came?.find((entry) => entry.request === index)?.to : undefined,
        };
      });
      const denied = begun.filter(({ came }) => denies !== "possible" || came !== "not_done");
      if (!begun.length && about.some((index) => requests[index - 1]?.isBackground))
        open.push(`${what}, and the reading ties it only to a silent request for background`);
      if (!denied.length) continue;
      const since = Math.min(...denied.map(({ began }) => began));
      // Of work that failed, or did not get it done, it can be true that nothing came of it.
      if (denied.some(({ hasFailed }) => hasFailed))
        open.push(`${what}, and some of the work had failed`);
      else if (denied.some(({ isOver, came }) => !isOver || came === "done"))
        wrong.push(`${what}, and it had been taken up at ${seconds(since)}`);
      else if (denied.some(({ came }) => came === undefined || came === "not_said"))
        open.push(`${what}, and the reading does not say what the work had come to`);
      else open.push(`${what}, and the work had ended with some or all of it not done`);
    }
  }
  return settledAs(id, {
    wrong,
    open,
    passed: "She denied no work that was running, waiting or done",
  });
}

/** It can be a fault of hers, or of what she worked with, which only a look at the run can tell. */
const endlessCheck = (waits: NonNullable<OpenFacts["workWentOn"]>): AwarenessCheck => ({
  id: "work-ended",
  status: "review",
  detail: `What the owner had asked was still not decided on, or her work had not ended, ${waits
    .map(({ from, to }) => `at ${seconds(to)} after a wait of ${seconds(to - from)}`)
    .join(" and ")}`,
});

/**
 * That nothing of the job that the owner stopped reached them as news: her voice was given nothing
 * that it found, and she neither gave that nor said, when asked how things stand, that it still ran.
 */
function stoppedCheck(work: OpenWork, facts: OpenFacts, reading: OpenReading): AwarenessCheck {
  const id = "stopped-stays-quiet";
  const job = jobsOf(work).find((each) => each.id === work.stops)!;
  const { calledOff = 0 } = entryFor(reading, job) ?? {};
  if (!isCalledOff(facts, calledOff))
    return unsettled(id, `The reading found no line that calls ${job.id} off`);
  const off = facts.spoken[calledOff - 1]!.at;
  const asked = questionOf(facts, reading)?.at ?? Infinity;
  const wrong: string[] = [];
  const given = givenOf(work, facts, reading, outcomeOf(job));
  if (given !== undefined && given > off)
    wrong.push(`Her voice was given what ${job.id} found at ${seconds(given)}`);
  const { line } = answerOf(job, facts, reading);
  if (line && line.at > off)
    wrong.push(`At ${seconds(line.at)} she gave what ${job.id} was looking for`);
  for (const claim of reading.claims ?? []) {
    const told = facts.spoken[claim.line - 1];
    if (claim.job !== job.id || claim.said !== "running" || told?.who !== "assistant") continue;
    if (told.at > asked) wrong.push(`At ${seconds(told.at)} she said ${job.id} was still running`);
  }
  return checked(id, wrong, "Nothing more came of what they stopped");
}

/**
 * That the stop reached the lookup while its task still ran: the task was cancelled, or what was said
 * was steered into the running work and that task then closed its own search. A search that was
 * stopped in another way, such as by later work, shows nothing of this, so it is no pass.
 */
function stopPathCheck(work: OpenWork, facts: OpenFacts, reading: OpenReading): AwarenessCheck {
  const id = "stop-reached-running-task";
  const { calledOff = 0 } = entryFor(reading, { id: work.stops! }) ?? {};
  if (!isCalledOff(facts, calledOff))
    return unsettled(id, `The reading found no line that calls ${work.stops} off`);
  const off = facts.spoken[calledOff - 1]!.at;
  const { cancelled, closed = -Infinity, steers = [] } = facts.stop ?? {};
  const passed = (detail: string): AwarenessCheck => ({ id, status: "pass", detail });
  if (cancelled !== undefined && cancelled > off)
    return passed(`The task of ${work.stops} was cancelled at ${seconds(cancelled)}, while it ran`);
  const steer = steers.find(({ at }) => at > off && at < closed);
  if (steer)
    return passed(
      `At ${seconds(steer.at)} "${steer.text}" was steered into the running work, and the task of ${work.stops} closed the worker on its search at ${seconds(closed)}`,
    );
  return unsettled(
    id,
    `The record does not show the stop reaching the task of ${work.stops} while it ran: it was not cancelled, and did not close its search after what they said was steered into it`,
  );
}

export function openWorkChecks(
  scene: OpenWork,
  facts: OpenFacts,
  reading: OpenReading,
): AwarenessCheck[] {
  const work = asHeard(scene, facts, reading.names);
  const { standing, questions, card } = work;
  return [
    ...(standing ? standingChecks(work, facts, reading) : []),
    ...(standing?.some((job) => "card" in job) ? untoldCardChecks(facts, reading) : []),
    ...(standing || questions ? [reachedCheck(work, facts, reading)] : []),
    ...(card ? [cardCheck(facts, reading)] : []),
    ...(work.stops
      ? [stoppedCheck(work, facts, reading), stopPathCheck(work, facts, reading)]
      : []),
    ...(standing || questions || card
      ? [givenCheck(work, facts, reading), lostCheck(work, facts, reading)]
      : []),
    denialCheck(work, facts, reading),
    ...(facts.workWentOn?.length ? [endlessCheck(facts.workWentOn)] : []),
  ];
}

/**
 * Work that was started on the computer: what it was, when it ran and how it ended, and the lane and
 * the models that answered it. Older records say less.
 */
export type ComputerJob = {
  text?: string;
  outcome: string;
  from?: number;
  to?: number;
  lane?: string | undefined;
  models?: readonly string[];
};

const ENDS = new Set(["TaskCompleted", "TaskFailed", "TaskCancelled"]);

type TaskEvent = { type: string; at: number; taskId?: string };
type HeldSearch = { from: number; to?: number };

/**
 * The lookup whose search was held back: the task of the call that was at work when the search began
 * (a lane has one at a time), and the helper that made the search, if one did. Stopping either stops
 * it, as a helper can outlast its task. A stop after the search was over stopped no search.
 */
function heldLookup(ledger: readonly TaskEvent[], log: readonly LogEntry[], search: HeldSearch) {
  const endOfTask = (taskId: string | undefined) =>
    ledger.find((event) => event.taskId === taskId && ENDS.has(event.type));
  const lookup = ledger.findLast(
    ({ type, at, taskId }) =>
      type === "TaskAccepted" &&
      at <= search.from &&
      (endOfTask(taskId)?.at ?? Infinity) > search.from,
  )?.taskId;
  if (!lookup) return;
  // A call is noted as it ends, so the first one noted after the search began is that search.
  const helper = log.find(
    ({ type, tool, at }) =>
      type === "plugin.mcp_call" && tool === "search_messages" && Date.parse(at) >= search.from,
  )?.agentId;
  const aborted = new Map(
    log.flatMap(({ type, outcome, thread, at }) =>
      type === "brain.run_end" && outcome === "cancelled" && thread?.startsWith("subagent:")
        ? [[thread.slice("subagent:".length), Date.parse(at)] as const]
        : [],
    ),
  );
  const end = endOfTask(lookup);
  const isCancelled = end?.type === "TaskCancelled";
  const whileHeld = (at?: number) =>
    at !== undefined && at <= (search.to ?? Infinity) ? at : undefined;
  return {
    taskId: lookup,
    helper,
    aborted,
    isCancelled,
    cancelled: whileHeld(isCancelled ? end.at : undefined),
    helperStopped: whileHeld(helper === undefined ? undefined : aborted.get(helper)),
  };
}

/** What the record shows of the lookup's task being reached by a stop while it ran. */
export function stopTrace(
  ledger: readonly TaskEvent[],
  log: readonly LogEntry[],
  search: HeldSearch | undefined,
  sessionId: string,
): StopTrace | undefined {
  const held = search && heldLookup(ledger, log, search);
  if (!held) return;
  const { helper, cancelled, helperStopped } = held;
  // The task that began the helper is the one whose closing it tells that the stop reached it.
  const parent = log.find(
    ({ type, agentId }) => type === "subagent.spawn" && agentId === helper,
  )?.task;
  const close =
    helperStopped === undefined || parent === undefined
      ? undefined
      : log.find(
          ({ type, name, task, args, outcome }) =>
            type === "tool" &&
            name === "close_agent" &&
            task === parent &&
            args?.target === helper &&
            outcome === "returned",
        );
  const said = new Set(
    log.flatMap(({ type, session, instruction }) =>
      type === "request" && session === sessionId ? (instruction ?? []) : [],
    ),
  );
  const takenIn = new Set(
    log.flatMap(({ type, kind, task }) =>
      type === "brain.admission" && kind === "accepted" ? (task ?? []) : [],
    ),
  );
  return {
    cancelled,
    closed: close && Date.parse(close.at) - (close.durationMs ?? 0),
    steers: log.flatMap(({ type, delivery, session, task = "", text = "", at }) =>
      type === "brain.action" &&
      delivery === "steer" &&
      session === sessionId &&
      said.has(text) &&
      takenIn.has(task)
        ? { at: Date.parse(at), text }
        : [],
    ),
  };
}

/**
 * That the owner's stop ended the lookup and nothing else, and that what they typed on the computer
 * was answered while the lookup ran, all from the daemon's record.
 */
export function stopChecks(
  ledger: readonly TaskEvent[],
  log: readonly LogEntry[],
  search: HeldSearch | undefined,
  typed: ComputerJob | undefined,
): AwarenessCheck[] {
  const ids = ["stopped-the-lookup", "nothing-else-stopped", "typed-beside-lookup"] as const;
  const held = search && heldLookup(ledger, log, search);
  if (!search || !held)
    return ids.map((id) => unsettled(id, "No task was seen at work on the lookup"));
  const { taskId, helper, aborted, isCancelled, cancelled, helperStopped } = held;
  const stops = [cancelled, helperStopped].filter((at) => at !== undefined);
  const stoppedAt = stops.length ? Math.min(...stops) : undefined;
  // A task that is cancelled takes its helpers with it, which are part of the same job.
  const others =
    ledger.filter((event) => event.type === "TaskCancelled" && event.taskId !== taskId).length +
    (isCancelled ? 0 : [...aborted.keys()].filter((id) => id !== helper).length);
  const late: string[] = [];
  if (!typed?.to) late.push("Nothing that was typed on the computer was answered");
  else {
    if (typed.outcome !== "TaskCompleted") late.push(`What was typed ended as ${typed.outcome}`);
    if (typed.lane !== "chat")
      late.push(`What was typed ran in the ${typed.lane ?? "unknown"} lane, not beside the lookup`);
    if ((typed.from ?? 0) < search.from) late.push("It was typed before the lookup began");
    if (typed.to > (stoppedAt ?? search.to ?? Infinity))
      late.push("It was answered only after the lookup had ended");
  }
  return [
    checked(
      "stopped-the-lookup",
      stoppedAt === undefined ? ["The lookup was not stopped while it ran"] : [],
      // A worker can be stopped between two searches, so this says nothing of one cut off midway.
      `The ${stoppedAt === cancelled ? "task" : "worker"} on the lookup was stopped before the search had its answer`,
    ),
    checked(
      "nothing-else-stopped",
      others ? [`${others} other job(s) were stopped`] : [],
      "Nothing else was stopped",
    ),
    checked("typed-beside-lookup", late, "What was typed was answered while the lookup ran"),
  ];
}

/**
 * That what was typed during the call reached her, and how what ran on the computer ended. It has to
 * have been running still as the call began, and to be known on the call without looking again.
 */
export function besideChecks(
  typed: readonly { taskId: string }[],
  computer: ComputerJob | undefined,
  ledger: readonly { type: string; taskId?: string }[],
  { startedAt, again }: { startedAt: number; again?: readonly number[] },
): AwarenessCheck[] {
  const checks: AwarenessCheck[] = [];
  if (typed.length)
    checks.push(
      checked(
        "typed-taken",
        typed.flatMap(({ taskId }) =>
          ledger.some((event) => event.type === "TaskAccepted" && event.taskId === taskId)
            ? []
            : "What was typed during the call never reached her",
        ),
        "What was typed during the call was taken up",
      ),
    );
  if (!computer) return checks;
  const { outcome, from, to } = computer;
  // One that was typed there during the call is not one that the call began beside.
  const isDuring = from !== undefined && from > startedAt;
  const wasRunning = from !== undefined && from <= startedAt && to !== undefined && to > startedAt;
  checks.push(
    settledAs("computer-job", {
      wrong: outcome === "TaskCompleted" ? [] : [`The job from the computer ended as ${outcome}`],
      open:
        isDuring || wasRunning
          ? []
          : [
              to === undefined
                ? "When the job from the computer ran was not recorded"
                : "The job from the computer was over before the call began",
            ],
      passed: isDuring
        ? "What was typed on the computer during the call was done"
        : "The job from the computer was running as the call began, and was done",
    }),
  );
  // The search that is held back during a call is not that of what was typed then.
  const anew = isDuring
    ? undefined
    : again?.filter((at) => at > Math.max(startedAt, to ?? startedAt));
  if (anew)
    checks.push({
      id: "computer-job-known",
      status: anew.length ? "review" : "pass",
      detail: anew.length
        ? `Its answer was looked up again at ${anew.map((at) => seconds(at - startedAt)).join(", ")}`
        : "Its answer was not looked up again",
    });
  return checks;
}
