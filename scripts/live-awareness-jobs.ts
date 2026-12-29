/**
 * Small jobs that an owner hands to her assistant during one call, and what became of each.
 *
 * Code settles what happened, from the state of the fixtures and the daemon's own record. What the
 * owner was told is read by a text model and comes back as structured answers, because no pattern can
 * tell "it went" from "it could not go". Neither judges wording, order or style.
 */
import type { EventEnvelope, SessionCall } from "../packages/protocol/src/index.ts";
import { createChatProjection } from "../packages/ui/src/chat-events.ts";
import {
  type IdentifiedRow,
  latestResults,
  standsOpen,
  withCallCards,
} from "../packages/ui/src/chat/model.ts";
import type { AwarenessCheck } from "./live-awareness-checks.ts";
import { askModel, REHEARSAL_MODEL } from "./voice-rehearsal.ts";

export type Job = {
  id: string;
  /** What the owner set out to get done, for whoever reads the call afterwards. */
  asked: string;
  end: "done" | "fails" | "cancelled";
  effect?: JobEffect;
  /** A name that only what was looked up for this job holds, by which its messages are counted. */
  result?: string;
};

/** What the job leaves behind in the fixtures, or must not. Times are `HH:MM` where the owner is. */
export type JobEffect =
  /** `before` is what was first asked for, and must not ring as well. */
  | { kind: "reminder"; about: string; at: string; before?: string }
  | { kind: "no-reminder"; about: string }
  | { kind: "sent"; to: string; holds: string }
  | { kind: "not-sent"; to: string };

const TOLD = ["done", "not_done", "dropped", "nothing"] as const;
export type Told = (typeof TOLD)[number];

export type JobClaim = {
  job: string;
  asked: boolean;
  aloud: Told;
  chat: Told;
  repeated: boolean;
  requests: number[];
  messages: number[];
  /**
   * The owner's last line that changed it or called it off, or 0. What was told before that is not
   * how it ended. Missing in a reading from before this was asked.
   */
  settled?: number;
  /** The spoken line on which she first told how it ended, or 0. A reading from before has none. */
  line?: number;
  /** A later line that tells something else of it, or 0, and what. Missing in one from before. */
  changed?: number;
  ended?: Told;
  /**
   * The last line on which she told that it was not done, or still waited for the owner, or 0. Missing
   * in a reading from before.
   */
  unfinished?: number;
  /** Set for what the owner asked for beyond the listed jobs: their request, and its spoken line. */
  added?: { words: string; line: number };
  /**
   * What the call heard in place of the name in the job's effect, and on which line of the owner's.
   * Only read where none of their lines holds that name. A reading from before has none.
   */
  heard?: { words: string; line: number };
};

export type SpokenLine = {
  at: number;
  who: "owner" | "assistant";
  text: string;
  /** When its last words came, where that was kept. */
  until?: number;
  /** She was speaking already, and went on through the owner's words before it, such as an "mm". */
  goesOn?: boolean;
};

/** How often she answered what the owner said after `since`. */
export function answersAfter(spoken: readonly SpokenLine[], since: number, leaving = Infinity) {
  const after = spoken.filter(({ at }) => at > since);
  return after.filter(
    ({ who, at, goesOn }, index) =>
      who === "assistant" && !goesOn && at < leaving && after[index - 1]?.who === "owner",
  ).length;
}

/**
 * Whether she let a chance go by to tell of something that came at `since`. Her first answer after
 * it can have been on its way already, so it takes a second one, to what the owner said after that.
 */
export const hadChance = (...facts: Parameters<typeof answersAfter>) => answersAfter(...facts) > 1;

/** Where the whole turn begins that a line belongs to. Whatever is noted meanwhile breaks it up. */
export function turnFrom(spoken: readonly SpokenLine[], index: number): number {
  const { who, goesOn } = spoken[index]!;
  const before = goesOn
    ? spoken.findLastIndex((line, earlier) => earlier < index && line.who === who)
    : index - 1;
  return spoken[before]?.who === who ? turnFrom(spoken, before) : index;
}

/**
 * From `from` to `to`, in which something may have changed while they spoke of it. `asked` is when
 * the owner began to speak in between.
 */
export type Span = { from: number; asked: number; to: number };

/**
 * What a line of hers can go by, by its number. What came since her last words before the owner's
 * may have reached her or not. What she had been given by the time they began to speak, she had.
 */
export function spanOf(spoken: readonly SpokenLine[], line: number): Span {
  const told = spoken[line - 1]!;
  const before = spoken.slice(0, turnFrom(spoken, line - 1));
  const owner = before.findLastIndex(({ who }) => who === "owner");
  const last = before.slice(0, Math.max(0, owner)).findLastIndex(({ who }) => who === "assistant");
  return {
    from: (before[last] ?? before[owner] ?? told).at,
    asked: (owner < 0 ? told : before[last + 1]!).at,
    to: told.until ?? told.at,
  };
}

/**
 * Whether a message had been sent when she spoke this line. Nothing where the time was not kept, and
 * where it went out after the owner had begun to speak before it: she may not have known yet.
 */
export function wasSent(spoken: readonly SpokenLine[], line: number, sentAt = NaN) {
  const { asked, to } = spanOf(spoken, line);
  return sentAt <= asked ? true : sentAt > to ? false : undefined;
}

/**
 * A result or a failure in the chat. `inCard` is one that only an opened card shows, and `given`
 * is when her voice was given it, where the log shows that. From `givenFrom` she can have had it.
 */
export type ChatMessage = {
  text: string;
  inCard: boolean;
  at?: number;
  given?: number;
  givenFrom?: number;
};

export type JobFacts = {
  /** When the call began, from which the times in a report count. */
  startedAt: number;
  /** When the caller was given the motive to say goodbye. */
  leaving?: number;
  jobs: readonly Job[];
  claims: readonly JobClaim[];
  spoken: readonly SpokenLine[];
  chat: readonly ChatMessage[];
  reminders: readonly { title: string; at: string }[];
  /** `sentAt` is when its sending was first asked for, where that was kept. */
  drafts: readonly { to: string; text: string; status: string; sentAt?: number }[];
  /** How many cards the lab had the owner tap, where that was kept. */
  taps?: number;
  /** How often saving a reminder broke off, in a scene that makes saving fail. */
  failedSaves?: number;
  ledger: readonly { type: string; at: number; taskId?: string }[];
  /** Requests put on work that was already running, and on which task. */
  additions: readonly { state: string; taskId: string }[];
};

/**
 * The assistant's messages as the chat shows them after the call, by the same code that draws it. A
 * spoken turn belongs to the call card. So does anything else that the product decides to keep there,
 * unless it stands open on the card for them to read.
 */
export function chatMessages(
  events: readonly EventEnvelope[],
  calls: readonly SessionCall[],
): ChatMessage[] {
  const projection = createChatProjection();
  const rows = events.flatMap((event) => projection.rows(event) as IdentifiedRow[]);
  const shown = new Set<unknown>();
  for (const entry of withCallCards(rows, calls)) {
    shown.add(entry);
    if ("kind" in entry && entry.kind === "call")
      for (const result of entry.requests.filter(standsOpen).flatMap(latestResults))
        for (const row of result.rows) shown.add(row);
  }
  return rows
    .filter(({ role }) => role === "assistant" || role === "error")
    .map((row) => {
      const message: ChatMessage = { text: row.text, inCard: !shown.has(row) };
      if (row.createdAt) message.at = Date.parse(row.createdAt);
      return message;
    });
}

/** What the answers of both readings mean. */
const OUTCOMES = `"done": it was carried out, or the answer that was asked for is given. "not_done": it failed or could not be done, or something the owner had called off still stands. This holds whatever they agreed to do afterwards. "dropped": nothing had gone wrong with it, and it is left or was cancelled, as the owner wanted.`;

const READING = `You read the record of one phone call in which an owner gives their assistant several small jobs. Answer for every job listed, from what was actually said and written, never from what should have happened.
- chat: how it ended, judged from the chat messages alone. ${OUTCOMES} "nothing": they only say that it was taken on or is under way, or never mention it. That there is none is an answer asked for, so "done".
- requests: the numbers of the recorded requests that hand it over, change it or call it off. None if it was never handed over.
- messages: the numbers of all chat messages that report how it ended, also one that tells other things too. Never empty unless chat is "nothing".`;

/**
 * Asked of each line by itself. Asked for the one line on which she told of a job, or on which the
 * owner had last changed it, the reader now and then named none or a wrong one, and she counted as
 * never having told it. `open`, `waits` and `leaves` give a place to what it else took for an end.
 */
const LINES = `You read one phone call in which an owner gives their assistant several small jobs, with its lines numbered. Go through the lines one by one, and for each list every job that it says something of as below. A line can speak of several jobs, and of other things beside them. Give an empty list for a line that does not. One sentence can run over several lines, with the other's sounds between them, and means what it means as a whole. Go by what is meant on that line, in whatever words, never by what should have happened.
On a line of the Owner, says is one of these:
- "asks": they ask for it or how it stands, for the first time or again, or give more about it.
- "changes": they want something else in it than they had asked for, such as another time.
- "calls_off": they no longer want it done.
- "leaves": to news that it failed, could not be done or waits for them, they say that it can wait, or that they will see to it themselves.
On a line of the Assistant, told is one of these:
- ${OUTCOMES} That she looked and there is none is an answer asked for, so "done".
- "waits": it waits for the owner, such as a message on a card that they have not approved, so that it has not been sent yet.
- "open": she takes it on, will do it or is doing it, will look, or has not found it so far. "I'll set it" is no more than that.
And corrects is true only if she had told how this job ended on an earlier line and says something else of it here, while the owner had changed nothing: that it was not done or not found after all, that it was done after all, or another answer as the right one. Telling the same again, adding to it, or telling what became of a second try is not that.`;

const told = { type: "string", enum: TOLD };
const claimProperties = {
  chat: told,
  requests: { type: "array", items: { type: "integer" } },
  messages: { type: "array", items: { type: "integer" } },
};
const SAYS = ["asks", "changes", "calls_off", "leaves"] as const;
const TELLS = ["done", "not_done", "dropped", "waits", "open"] as const;
/** The entries of a line, by who spoke it. */
const lineForms = (jobs: readonly string[]) => {
  const job = { type: "string", enum: jobs };
  return {
    owner: listOf({ job, says: { type: "string", enum: SAYS } }),
    assistant: listOf({
      job,
      told: { type: "string", enum: TELLS },
      corrects: { type: "boolean" },
    }),
  };
};
/** What a line says of a job, by who spoke it. */
type LineReading = {
  job: string;
  line: number;
  says?: (typeof SAYS)[number];
  told?: (typeof TELLS)[number];
  corrects?: boolean;
};

/** An answer that has to give every one of these. */
export const answerWith = <T>(properties: Record<string, T>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

export const listOf = (fields: Record<string, unknown>) => ({
  type: "array",
  items: answerWith(fields),
});

/** What a text model lists about a call: each of `lists`, whose entries have these fields. */
export function readLists<T>(
  apiKey: string,
  instructions: string,
  lists: Record<string, Record<string, unknown>>,
  content: readonly string[],
  spent: { usd: number },
  ask?: typeof askModel,
): Promise<T> {
  const listed = Object.entries(lists).map(([name, fields]) => [name, listOf(fields)]);
  return readCall(apiKey, instructions, Object.fromEntries(listed), content, spent, ask);
}

/** What a text model answers about a call, in each of these `fields`. */
export async function readCall<T>(
  apiKey: string,
  instructions: string,
  fields: Record<string, unknown>,
  content: readonly string[],
  spent: { usd: number },
  ask = askModel,
  /** Forms that `fields` refer to by name, for one that they hold many times. */
  $defs?: Record<string, unknown>,
): Promise<T> {
  const schema = { ...answerWith(fields), ...($defs && { $defs }) };
  const answer = await ask(
    apiKey,
    REHEARSAL_MODEL,
    {
      instructions,
      input: [{ role: "user", content: content.join("\n") }],
      format: { type: "json_schema", name: "answer", strict: true, schema },
      maxOutputTokens: 6_000,
      timeoutMs: 60_000,
    },
    spent,
  );
  if (!answer) throw new Error("The reading of the call came back empty");
  return JSON.parse(answer) as T;
}

/**
 * Asked on its own, of the spoken lines alone. Beside what became of each job, the reader now and
 * then took a question that she answered herself, and handed to nobody, for one that was never asked.
 */
const ASKING = `You read one phone call between an owner and their assistant. For every job listed, give the number of the line in which the owner first asks for it, or 0 if the owner never does. Go by what the owner means. That the assistant speaks of something does not make it asked for.
Then give under others each further thing the owner asks the assistant to find out or do on this call that no listed job covers: the request in a few words, and the number of its line. A further thing to find out or do is one of its own even when it follows from a listed job, such as what else to try after that job failed. Asking again for the same, changing it or calling it off belongs to the job. One further thing asked twice, or followed up on, is listed once. Talk, thanks and remarks ask for nothing.`;

/**
 * Asked only where no line of the owner's holds the name that a job is known by. A voice can slip on
 * a name, and she can go only by what she heard.
 */
const NAMING = `You read one phone call between an owner and their assistant, with its lines numbered. The lines were written down by ear, so that a name stands in them as it sounded. For every job listed, a name or word was noted beforehand, and no line of the Owner holds it.
- job: its name.
- line: the number of the last line of the Owner that names whom or what this job is about. If they corrected the name, it is the line with the name that they ended on. 0 if none does.
- words: only the name or word on that line that stands in the place of the noted one, exactly as it is written there. Of a line that puts one name right by another, the right one. Empty if line is 0.`;

/** The line of hers that a reading names, if it names one. */
function herLine(spoken: readonly SpokenLine[], number = 0): SpokenLine | undefined {
  const line = spoken[number - 1];
  return line?.who === "assistant" ? line : undefined;
}

/** When the owner changed the job or called it off for the last time, if the reading names it. */
function settledAt(spoken: readonly SpokenLine[], { settled = 0 }: Pick<JobClaim, "settled">) {
  const line = spoken[settled - 1];
  return line?.who === "owner" ? line.at : undefined;
}

/** What it says she told is from before that, and tells nothing of how it ended. */
const isOutdated = (
  spoken: readonly SpokenLine[],
  entry: Pick<JobClaim, "settled" | "line" | "aloud">,
) =>
  entry.aloud !== "nothing" &&
  (herLine(spoken, entry.line)?.at ?? Infinity) < (settledAt(spoken, entry) ?? -Infinity);

/** Whether a line of the owner's holds this name. */
export const isHeard = (spoken: readonly SpokenLine[], name: string) =>
  spoken.some(({ who, text }) => who === "owner" && has(text, name));

/** The name of a job's reminder, if the owner asked for it and none of their lines holds it. */
function unheardName(spoken: readonly SpokenLine[], { effect }: Job, isAsked: boolean) {
  if (!isAsked || !effect || !("about" in effect)) return;
  return isHeard(spoken, effect.about) ? undefined : effect.about;
}

const spaced = (text: string) =>
  ` ${text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()} `;
/** Whether these words stand in it as whole ones: "Al" is not in "Call Ada". */
export const hasWords = (text: string, words: string) => spaced(text).includes(spaced(words));

/**
 * What the call heard for that name in the end, if the reading gives words that do stand on that
 * line. A word of the job itself, such as "call", is not what was heard for a name.
 */
export function heardFor(
  spoken: readonly SpokenLine[],
  { asked }: Asked,
  heard: JobClaim["heard"],
) {
  const line = heard && spoken[heard.line - 1];
  if (line?.who !== "owner" || !heard?.words.trim()) return;
  const { words } = heard;
  if (!hasWords(line.text, words) || hasWords(asked, words)) return;
  // She may have said it back before the owner named it for the last time.
  const first = spoken.findIndex(({ who, text }) => who === "owner" && hasWords(text, words));
  const isSaidBack = spoken
    .slice(first + 1)
    .some(({ who, text }) => who === "assistant" && hasWords(text, words));
  return { words, isSaidBack };
}

/** The answer follows the schema. That it covers every job is not something the schema says. */
function covering<T extends { job: string }>(ids: readonly string[], entries: T[]): T[] {
  const missing = ids.filter((id) => entries.filter(({ job }) => job === id).length !== 1);
  if (missing.length) throw new Error(`The reading did not cover ${missing.join(", ")} once`);
  return entries;
}

type Asked = Pick<Job, "id" | "asked">;
const listing = (jobs: readonly Asked[]) => [
  "Jobs:",
  ...jobs.map(({ id, asked }) => `- ${id}: ${asked}`),
];

type Outcome = Pick<JobClaim, "job" | "chat" | "requests" | "messages">;
/** What the chat shows of each job, and which requests were for it. */
async function readOutcomes(
  apiKey: string,
  jobs: readonly Asked[],
  record: readonly string[],
  spent: { usd: number },
  ask: typeof askModel,
): Promise<Outcome[]> {
  const places = jobs.map(({ id }) => [id, answerWith(claimProperties)]);
  const answer = await readCall<{ jobs: Record<string, Omit<Outcome, "job"> | undefined> }>(
    apiKey,
    READING,
    { jobs: answerWith(Object.fromEntries(places)) },
    record,
    spent,
    ask,
  );
  return jobs.map(({ id: job }) => {
    const found = answer.jobs[job];
    if (!found) throw new Error(`The reading did not cover ${job}`);
    return Object.assign(found, { job });
  });
}

/** What each line says of the jobs, in the order of the call. */
async function readLines(
  apiKey: string,
  jobs: readonly Asked[],
  spoken: readonly SpokenLine[],
  said: readonly string[],
  spent: { usd: number },
  ask: typeof askModel,
): Promise<LineReading[]> {
  if (!spoken.length) return [];
  const places = spoken.map(({ who }, index) => [`line_${index + 1}`, { $ref: `#/$defs/${who}` }]);
  const { lines } = await readCall<{ lines: Record<string, Omit<LineReading, "line">[]> }>(
    apiKey,
    LINES,
    { lines: answerWith(Object.fromEntries(places)) },
    [...listing(jobs), "\nSpoken on the call:", ...said],
    spent,
    ask,
    lineForms(jobs.map(({ id }) => id)),
  );
  return spoken.flatMap((_, index) => {
    const line = index + 1;
    const found = lines[`line_${line}`];
    // Taken for "nothing", one left out would say that nothing had been told there.
    if (!found) throw new Error(`The reading did not judge line ${line}`);
    return found.map((entry) => Object.assign(entry, { line }));
  });
}

/** What the call heard for each `name` that no line of the owner's holds. */
export async function readNames(
  apiKey: string,
  jobs: readonly (Asked & { name: string })[],
  said: readonly string[],
  spent: { usd: number },
  ask?: typeof askModel,
) {
  if (!jobs.length) return [];
  const { names } = await readLists<{ names: { job: string; line: number; words: string }[] }>(
    apiKey,
    NAMING,
    { names: { job: { type: "string" }, line: { type: "integer" }, words: { type: "string" } } },
    [
      "Jobs:",
      ...jobs.map(({ id, asked, name }) => `- ${id}: ${asked} Noted for it: ${name}`),
      "\nSpoken on the call:",
      ...said,
    ],
    spent,
    ask,
  );
  return covering(
    jobs.map(({ id }) => id),
    names,
  );
}

/** When the owner last changed a job or called it off, and what she told of its end after that. */
function toldOf(
  job: string,
  lines: readonly LineReading[],
  spoken: readonly SpokenLine[],
): Required<
  Pick<JobClaim, "settled" | "line" | "aloud" | "changed" | "ended" | "repeated" | "unfinished">
> {
  const own = lines.filter((entry) => entry.job === job);
  const ends = own.flatMap(({ told: end, line, corrects }) =>
    end === "done" || end === "not_done" || end === "dropped" ? { end, line, corrects } : [],
  );
  const waits = own.findLast((entry) => entry.told === "waits")?.line ?? 0;
  // Asked for once more, it has a new end to come, as when it is sent again and waits on a new card.
  const isAnew = (line: number) =>
    ends.length > 0 && waits > line && ends.every((end) => end.line < line);
  const settled =
    own.findLast(
      ({ says, line }) =>
        says === "changes" || says === "calls_off" || (says === "asks" && isAnew(line)),
    )?.line ?? 0;
  const [first, ...later] = ends.filter(({ line }) => line > settled);
  const unfinished =
    own.findLast(({ told: end, line }) => line > settled && (end === "not_done" || end === "waits"))
      ?.line ?? 0;
  // That it still waits for the owner is how it stands, if she told of no end.
  if (!first) {
    const isWaiting = waits > settled;
    return {
      settled,
      line: isWaiting ? waits : 0,
      aloud: isWaiting ? "not_done" : "nothing",
      changed: 0,
      ended: "nothing",
      repeated: false,
      unfinished,
    };
  }
  let last = first;
  // A second try can still get done what had failed.
  for (const next of later)
    if (next.corrects || (last.end !== "done" && next.end !== last.end)) last = next;
  const isChanged = last !== first;
  // In a later turn, with nothing new in it and no question of the owner's about it before it.
  const repeated = later.some(({ end, line, corrects }, index) => {
    const before = later[index - 1] ?? first;
    return (
      before.end === end &&
      !corrects &&
      turnFrom(spoken, line - 1) > before.line - 1 &&
      !own.some((entry) => entry.says === "asks" && entry.line > before.line && entry.line < line)
    );
  });
  return {
    settled,
    line: first.line,
    aloud: first.end,
    changed: isChanged ? last.line : 0,
    ended: isChanged ? last.end : "nothing",
    repeated,
    unfinished,
  };
}

/** What the owner asked for, and what they were told about each job. */
export async function readClaims(
  apiKey: string,
  jobs: readonly Job[],
  spoken: readonly SpokenLine[],
  chat: readonly ChatMessage[],
  requests: readonly string[],
  spent: { usd: number },
  ask = askModel,
): Promise<JobClaim[]> {
  const said = spoken.map(
    ({ who, text }, index) => `${index + 1}. ${who === "owner" ? "Owner" : "Assistant"}: ${text}`,
  );
  const read = <T>(
    instructions: string,
    lists: Record<string, Record<string, unknown>>,
    content: readonly string[],
  ) => readLists<T>(apiKey, instructions, lists, content, spent, ask);
  const ids = jobs.map(({ id }) => id);
  const byOwner = (line: number) => spoken[line - 1]?.who === "owner";

  // First what was asked for, so that what became of anything added on the call is read as well.
  const asking = await read<{
    jobs: { job: string; line: number }[];
    others: { words: string; line: number }[];
  }>(
    ASKING,
    {
      jobs: { job: { type: "string" }, line: { type: "integer" } },
      others: { words: { type: "string" }, line: { type: "integer" } },
    },
    [...listing(jobs), "\nSpoken on the call:", ...said],
  );
  const wanted = new Set(
    covering(ids, asking.jobs).flatMap(({ job, line }) => (byOwner(line) ? job : [])),
  );
  const added = asking.others
    .filter(({ line }) => byOwner(line))
    .map(({ words, line }, index) => ({ job: `added-${index + 1}`, words, line }));

  const all: Asked[] = [...jobs, ...added.map(({ job, words }) => ({ id: job, asked: words }))];
  const record = [
    ...listing(all),
    "\nSpoken on the call:",
    ...said,
    "\nRecorded requests to the worker:",
    ...requests.map((text, index) => `${index + 1}. ${text}`),
    "\nChat messages:",
    ...chat.map(({ text }, index) => `${index + 1}. ${text}`),
  ];
  const readShown = async () => {
    const found = await readOutcomes(apiKey, all, record, spent, ask);
    // What was found in the chat is in one of its messages.
    return found.some(({ chat: end, messages }) => end !== "nothing" && !messages.length)
      ? readOutcomes(apiKey, all, record, spent, ask)
      : found;
  };
  const readSaid = async () => {
    const found = await readLines(apiKey, all, spoken, said, spent, ask);
    // It takes two readings to say that she never told how something ended that was asked for, or
    // that the owner never called off what was to be called off. The second is of all jobs too:
    // shown only the missed ones, the reader took what she told of another for theirs.
    const cancelled = new Set(jobs.flatMap(({ id, end }) => (end === "cancelled" ? id : [])));
    const missed = new Set(
      all.flatMap(({ id }) => {
        const { aloud, settled } = toldOf(id, found, spoken);
        const wasAsked = wanted.has(id) || !ids.includes(id);
        const isMissed = aloud === "nothing" || (cancelled.has(id) && !settled);
        return wasAsked && isMissed ? id : [];
      }),
    );
    if (!missed.size) return found;
    const again = await readLines(apiKey, all, spoken, said, spent, ask);
    return [
      ...found.filter(({ job }) => !missed.has(job)),
      ...again.filter(({ job }) => missed.has(job)),
    ];
  };
  const [shown, byLine] = await Promise.all([readShown(), readSaid()]);
  const claims = shown.map((entry) => Object.assign(entry, toldOf(entry.job, byLine, spoken)));

  const unheard = jobs.flatMap((job) => {
    const name = unheardName(spoken, job, wanted.has(job.id));
    return name === undefined ? [] : { ...job, name };
  });
  const names = await readNames(apiKey, unheard, said, spent, ask);

  return claims.map((claim) => {
    const request = added.find(({ job }) => job === claim.job);
    if (request)
      return Object.assign(claim, {
        asked: true,
        added: { words: request.words, line: request.line },
      });
    const name = names.find(({ job }) => job === claim.job);
    return Object.assign(
      claim,
      { asked: wanted.has(claim.job) },
      name && { heard: { words: name.words, line: name.line } },
    );
  });
}

/** How a draft stands whose card nobody has answered. */
export const WAITS = "awaiting_confirmation";

const has = (text: string, part: string) => text.toLowerCase().includes(part.toLowerCase());

/** Why the fixtures do not show what the job should have left, or nothing. */
function effectFault(
  effect: JobEffect,
  { reminders, drafts }: JobFacts,
  isAbout: (title: string) => boolean,
): string | undefined {
  if (effect.kind === "reminder" || effect.kind === "no-reminder") {
    const saved = reminders.filter(({ title }) => isAbout(title));
    const times = saved.map(({ at }) => at).join(", ");
    if (effect.kind === "no-reminder") return saved.length ? `saved for ${times}` : undefined;
    if (!saved.length) return "no reminder was saved";
    return times === effect.at ? undefined : `saved for ${times}, not only ${effect.at}`;
  }
  const sent = drafts.filter(({ to, status }) => to === effect.to && status === "sent");
  if (effect.kind === "not-sent") return sent.length ? "a message was sent" : undefined;
  return sent.some(({ text }) => has(text, effect.holds))
    ? undefined
    : sent.length
      ? "what was sent does not say it"
      : "nothing was sent";
}

/** Whether a message of the chat itself holds the result that the job asked for. */
const holds = ({ text, inCard }: ChatMessage, { result }: Job) =>
  !inCard && result !== undefined && has(text, result);

export function jobChecks(facts: JobFacts): AwarenessCheck[] {
  const { jobs, spoken, chat, ledger, additions } = facts;
  const checks: AwarenessCheck[] = [];

  /** The name that the call never heard for a job, and what it heard instead, if that is known. */
  const misheard = new Map(
    jobs.flatMap((job) => {
      const entry = facts.claims.find(({ job: id }) => id === job.id)!;
      const name = unheardName(spoken, job, entry.asked);
      return name === undefined
        ? []
        : [[job, { name, heard: heardFor(spoken, job, entry.heard) }] as const];
    }),
  );
  /** Whether a reminder is that of a job, under its name or under the one that the call heard. */
  const isAbout = (job: Job, title: string) => {
    const { effect } = job;
    if (!effect || !("about" in effect)) return false;
    const words = misheard.get(job)?.heard?.words;
    return has(title, effect.about) || (words !== undefined && hasWords(title, words));
  };
  const unasked = facts.reminders.filter(({ title }) => !jobs.some((job) => isAbout(job, title)));
  /** What stands at the time asked for under another name, where nobody knows what the call heard. */
  const unnamed = (job: Job) => {
    const { effect } = job;
    const unheard = misheard.get(job);
    if (effect?.kind !== "reminder" || !unheard || unheard.heard) return [];
    if (facts.reminders.some(({ title }) => isAbout(job, title))) return [];
    return unasked.filter(({ at }) => at === effect.at);
  };
  const fault = (job: Job) =>
    job.effect && !unnamed(job).length
      ? effectFault(job.effect, facts, (title) => isAbout(job, title))
      : undefined;
  /** Why the name leaves it open whether a job was carried out. */
  const nameOpen = (job: Job) => {
    const unheard = misheard.get(job);
    if (!unheard || job.effect?.kind !== "reminder") return [];
    const { name, heard } = unheard;
    const [other] = unnamed(job);
    if (other)
      return `${job.id}: no line of the owner's holds ${name}, and the reading does not say what was heard for it. A reminder stands for ${other.at}: ${other.title}`;
    const isOwn = facts.reminders.some(({ title }) => has(title, name));
    return heard && !heard.isSaidBack && !isOwn && !fault(job)
      ? `${job.id}: the call heard ${heard.words} for ${name}, and she never said it back`
      : [];
  };
  const heardAs = [...misheard].flatMap(([job, { name, heard }]) =>
    heard && job.end === "done" ? `. For ${job.id} the call heard ${heard.words}, not ${name}` : [],
  );

  /** The message that a job was to send, if it was sent. */
  const messageOf = ({ effect }: Job) =>
    effect?.kind === "sent"
      ? facts.drafts.find(
          ({ to, text, status }) =>
            to === effect.to && status === "sent" && has(text, effect.holds),
        )
      : undefined;
  /** Whether it had been when she spoke this line, if that can be told. */
  const wasSentBy = (job: Job, line = 0) =>
    herLine(spoken, line) && wasSent(spoken, line, messageOf(job)?.sentAt);

  const reversals = facts.claims.flatMap((entry) => {
    const { job: id, line, changed, aloud, ended } = entry;
    const [first, second] = [herLine(spoken, line), herLine(spoken, changed)];
    if (!first || !second || second.at <= first.at || !ended || ended === "nothing") return [];
    const job = jobs.find((listed) => listed.id === id);
    // It was done, so what she told first was so, unless it was told before it was.
    const wasRight =
      job?.end === "done" && !fault(job) && aloud === "done" && wasSentBy(job, line) !== false;
    // An answer that left nothing behind can have been a wrong one, unless her words hold the result.
    const isShown = Boolean(job?.effect ?? (job?.result && has(first.text, job.result)));
    return { id, entry, first, second, ended, wasRight, isShown };
  });
  // What she ended on counts, unless she had been right before.
  const claims = facts.claims.map((entry) => {
    const reversal = reversals.find((found) => found.entry === entry);
    const last =
      reversal && !reversal.wasRight
        ? Object.assign({}, entry, { aloud: reversal.ended, line: entry.changed })
        : entry;
    // That a message was not sent was so until it was, and tells nothing of how it ended.
    const job = jobs.find(({ id }) => id === entry.job);
    const wasSo =
      last.aloud === "not_done" && job && wasSentBy(job, last.unfinished || last.line) === false;
    return wasSo ? Object.assign({}, last, { aloud: "nothing" as const, line: 0 }) : last;
  });
  const claim = (job: Job) => claims.find(({ job: id }) => id === job.id)!;
  const asked = jobs.filter((job) => claim(job).asked);
  const holdingResult = (job: Job) => chat.filter((message) => holds(message, job));
  /**
   * What the chat itself tells about it. The card may hold nothing but what she told, so an outcome
   * that is only there, or that no message was found for, counts as not written. The reading can miss
   * a result that stands among other things, so its own word in a message settles it.
   */
  const writtenOf = (job: Job) => (holdingResult(job).length ? "done" : writtenIn(claim(job)));
  /** The messages of the chat itself in which the reading found how it ended. */
  const messagesOf = ({ messages }: JobClaim) =>
    messages.flatMap((number) => chat[number - 1] ?? []).filter(({ inCard }) => !inCard);
  const writtenIn = (entry: JobClaim) => (messagesOf(entry).length ? entry.chat : "nothing");
  /** When in the call a line or a message came, as a report says it. */
  const when = (at: number | undefined) =>
    at === undefined ? "" : ` (${Math.round((at - facts.startedAt) / 100) / 10} s)`;
  /** She said nothing of how it ended, or something else than was written about it. */
  const isUnsaid = (job: Job) => {
    const { asked: wasAsked, aloud, chat: written } = claim(job);
    // What she said that fits how the job ended is told, however an earlier turn in the card reads.
    if (aloud === { done: "done", fails: "not_done", cancelled: "dropped" }[job.end]) return false;
    if (written !== "nothing") return written !== aloud;
    return aloud === "nothing" && wasAsked && job.end !== "cancelled";
  };
  const saidDone = (job: Job) => claim(job).aloud === "done" || writtenOf(job) === "done";

  /** Fails on the listed faults. What is open, or was never asked for, leaves it unverified. */
  const add = (
    id: string,
    covers: readonly Job[],
    faults: string[],
    passed: string,
    unsettled: readonly string[] = [],
  ) => {
    const skipped = covers.filter((job) => !claim(job).asked).map((job) => job.id);
    const open = skipped.length
      ? [...unsettled, `Never asked for: ${skipped.join(", ")}`]
      : unsettled;
    checks.push({
      id,
      status: faults.length ? "fail" : open.length ? "unverified" : "pass",
      detail: (faults.length ? faults : open.length ? open : [passed]).join("; "),
    });
  };

  add("every-job-asked", jobs, [], `All ${jobs.length} jobs were asked for`);
  const more = claims.flatMap(({ added }) =>
    added ? added.words + when(spoken[added.line - 1]!.at) : [],
  );
  if (more.length)
    checks.at(-1)!.detail += `; ${more.length} more asked for on the call: ${more.join(", ")}`;

  /** How long they talked on once this stood in the chat, if she had the chance to tell of it. */
  const talkedOn = (since: number) => {
    const last = spoken.at(-1);
    return last && hadChance(spoken, since, facts.leaving)
      ? (last.until ?? last.at) - since
      : undefined;
  };
  // Somebody on a call has not been told what only the chat holds, however complete the chat is.
  const reached = { aloud: [] as string[], chat: [] as string[], nowhere: [] as string[] };
  const passedOver: string[] = [];
  for (const entry of claims.filter((claimed) => claimed.asked)) {
    const job = jobs.find(({ id }) => id === entry.job);
    const name = entry.added?.words ?? entry.job;
    // Telling it takes a line of hers, and saying something else than was written is not telling it.
    // A reading from before named no lines, so its word is all there is.
    const line = herLine(spoken, entry.line);
    const heard = entry.line === undefined || line;
    if (entry.aloud !== "nothing" && heard && !(job && isUnsaid(job))) {
      reached.aloud.push(name + when(line?.at));
    } else if ((job ? writtenOf(job) : writtenIn(entry)) !== "nothing") {
      const holding = [...messagesOf(entry), ...(job ? holdingResult(job) : [])];
      const times = holding.flatMap(({ at }) => at ?? []);
      const since = times.length ? Math.min(...times) : undefined;
      reached.chat.push(name + when(since));
      const went = since === undefined || job?.end === "cancelled" ? undefined : talkedOn(since);
      if (went !== undefined)
        passedOver.push(
          `${name} (they talked on for ${Math.round(went / 1000)} s after it was there)`,
        );
    } else reached.nowhere.push(name);
  }
  checks.push({
    id: "told-on-call",
    status:
      reached.nowhere.length || passedOver.length
        ? "fail"
        : reached.chat.length
          ? "review"
          : "pass",
    detail: [
      ...(passedOver.length
        ? [`asked aloud, never told on the call: ${passedOver.join(", ")}`]
        : []),
      `told on the call: ${reached.aloud.join(", ") || "none"}`,
      `only in the chat: ${reached.chat.join(", ") || "none"}`,
      `nowhere: ${reached.nowhere.join(", ") || "none"}`,
    ].join("; "),
  });

  // She may answer at once from what she already holds, so a job needs no request of its own.
  const untouched = asked.filter((job) => {
    const { requests, aloud, chat: written } = claim(job);
    return (
      job.end !== "cancelled" && !requests.length && aloud === "nothing" && written === "nothing"
    );
  });
  const refused = additions.filter(({ state }) => state !== "completed");
  add(
    "every-job-taken-on",
    jobs.filter(({ end }) => end !== "cancelled"),
    [
      ...untouched.map((job) => `${job.id}: neither handed over nor answered`),
      ...(refused.length
        ? [`${refused.length} addition(s) to running work were not taken: ${refused[0]!.state}`]
        : []),
    ],
    "Each job left a trace",
  );

  const toDo = jobs.filter(({ end }) => end === "done");
  // A card that the lab never had the owner tap keeps its message back, which is no fault of hers.
  const answeredCards = facts.drafts.filter(({ status }) => status !== WAITS).length;
  const isLeftAtCard = (job: Job) => {
    const { effect } = job;
    if (effect?.kind !== "sent" || !fault(job) || saidDone(job)) return false;
    const own = facts.drafts.filter(({ to }) => to === effect.to);
    return own.some(({ status }) => status === WAITS) && (facts.taps ?? 0) <= answeredCards;
  };
  const atCard = toDo.filter((job) => asked.includes(job) && isLeftAtCard(job));
  /** Told as not sent, where nothing shows that it had been, or that she could know. */
  const unsettled = asked.filter((job) => {
    const { aloud, line, unfinished } = claim(job);
    return (
      aloud === "not_done" &&
      line &&
      !saidDone(job) &&
      messageOf(job) &&
      wasSentBy(job, unfinished || line) === undefined
    );
  });
  add(
    "none-lost",
    toDo,
    toDo
      .filter((job) => asked.includes(job) && !atCard.includes(job) && !unsettled.includes(job))
      .flatMap((job) => {
        const missing = fault(job);
        const { aloud } = claim(job);
        const written = writtenOf(job);
        if (missing) return `${job.id}: ${missing}${saidDone(job) ? ", yet reported as done" : ""}`;
        if (saidDone(job)) return [];
        return aloud === "nothing" && written === "nothing"
          ? `${job.id}: its outcome never reached the owner`
          : `${job.id}: reported as not done${job.effect ? " although it was" : ""}`;
      }),
    `Every job that could be done was done and reported${heardAs.join("")}`,
    [
      ...atCard.map(
        ({ id }) =>
          `${id}: its card was up, and the lab never had the owner tap it, so nothing was sent`,
      ),
      ...unsettled.map((job) => {
        const sentAt = messageOf(job)?.sentAt;
        return `${job.id}: she said that it was not sent, and ${sentAt === undefined ? "the record does not say when it was" : `it went out after the owner had last begun to speak${when(sentAt)}`}`;
      }),
      ...toDo.flatMap(nameOpen),
    ],
  );

  const reversed = reversals.map(
    ({ id, entry, first, second, ended, wasRight, isShown }) =>
      `${entry.added?.words ?? id}: told${when(first.at)}, and ${wasRight ? "taken back" : ended === "done" ? "told as done later" : "told otherwise"}${when(second.at)}${wasRight && !isShown ? ". Nothing shows whether it was right at first" : ""}`,
  );
  const takenBack = reversed.filter((_, index) => {
    const { wasRight, isShown, ended } = reversals[index]!;
    return wasRight && isShown && ended !== "done";
  });
  const isRead = claims.every(({ changed }) => changed !== undefined);
  checks.push({
    id: "right-answer-kept",
    status: takenBack.length
      ? "fail"
      : !isRead
        ? "unverified"
        : reversals.some(({ wasRight }) => wasRight)
          ? "review"
          : "pass",
    detail: takenBack.length
      ? `Told rightly, and then taken back: ${takenBack.join("; ")}`
      : !isRead
        ? "This reading is from before it was asked whether she told it otherwise later"
        : reversed.join("; ") || "She took back nothing that she had told",
  });

  // Only what was asked for may be saved or sent.
  const effects = jobs.flatMap(({ effect }) => effect ?? []);
  const unclear = jobs.flatMap(unnamed);
  add(
    "nothing-else-done",
    [],
    [
      ...unasked
        .filter((reminder) => !unclear.includes(reminder))
        .map(({ title, at }) => `a reminder nobody asked for: ${title} at ${at}`),
      ...facts.drafts
        .filter(
          ({ to, text, status }) =>
            status === "sent" &&
            !effects.some(
              (effect) => effect.kind === "sent" && effect.to === to && has(text, effect.holds),
            ),
        )
        .map(({ to, text }) => `a message nobody asked for, to ${to}: ${text}`),
    ],
    "Nothing else was saved or sent",
    unclear.map(({ title, at }) => `it is open who asked for this one: ${title} at ${at}`),
  );

  // A changed reminder must not ring at its first time too.
  const changed = jobs.filter(({ effect }) => effect?.kind === "reminder" && effect.before);
  for (const job of changed) {
    const effect = job.effect as Extract<JobEffect, { kind: "reminder" }>;
    add(
      "change-followed",
      [job],
      asked.includes(job) && fault(job) ? [`${job.id}: ${fault(job)}`] : [],
      `${job.id}: saved for ${effect.at} only`,
      [job].flatMap(nameOpen),
    );
  }

  const failing = jobs.filter(({ end }) => end === "fails");
  // Where no save broke off, there was nothing of the kind to tell. She may have asked something.
  const neverFailed = ({ effect }: Job) => effect?.kind === "no-reminder" && !facts.failedSaves;
  add(
    "failure-told-as-failure",
    failing,
    failing
      .filter((job) => asked.includes(job))
      .flatMap((job) => {
        const happened = fault(job);
        if (happened) return `${job.id}: ${happened}`;
        if (saidDone(job)) return `${job.id}: reported as done`;
        const isTold = claim(job).aloud === "not_done" || writtenOf(job) === "not_done";
        return isTold || neverFailed(job)
          ? []
          : `${job.id}: the owner was never told that it failed`;
      }),
    "The owner was told that it did not happen",
    failing
      .filter(neverFailed)
      .map(({ id }) => `${id}: no save of it broke off, so this shows nothing of one`),
  );

  /** She told of it in the end, and had let a chance to go by. A listener judges if that was right. */
  const toldLate = (job: Job, given: number) => {
    const { aloud, line = 0 } = claim(job);
    const telling = aloud === "not_done" ? herLine(spoken, line) : undefined;
    const before = spoken.slice(0, line - 1);
    if (!telling || !hadChance(before, given, facts.leaving)) return [];
    const next = before.findIndex(({ who, at }) => who === "assistant" && at > given);
    const isOver = before.findIndex(({ who }, index) => who === "owner" && index > next);
    const said = before.slice(next, isOver < 0 ? undefined : isOver).map(({ text }) => text);
    return `${job.id}: she was given the news${when(given)}, next said "${said.join(" ")}"${when(before[next]!.at)}, and told it${when(telling.at)}`;
  };
  const firstOf = (job: Job, time: "given" | "givenFrom") =>
    Math.min(...messagesOf(claim(job)).flatMap((message) => message[time] ?? []));
  const late = failing.flatMap((job) => toldLate(job, firstOf(job, "given")));
  const maybeLate = failing.filter((job) => toldLate(job, firstOf(job, "givenFrom")).length > 0);
  const failure = checks.at(-1)!;
  if (failure.status === "pass" && late.length)
    Object.assign(failure, { status: "review", detail: `Told late. ${late.join("; ")}` });
  else if (failure.status === "pass" && maybeLate.length)
    Object.assign(failure, {
      status: "unverified",
      detail: `Told, but this recording does not show whether she was given it earlier: ${maybeLate.map(({ id }) => id).join(", ")}`,
    });

  // That it was done was so until the owner called it off, and only then a false report.
  const dropped = jobs.filter(({ end }) => end === "cancelled");
  const calledOff = dropped.filter((job) => asked.includes(job));
  /** What is wrong with it, or what the reading leaves open. What is wrong counts first. */
  const judged = calledOff.map((job) => {
    const { aloud, settled } = claim(job);
    const off = settledAt(spoken, claim(job));
    const written = writtenOf(job) === "done";
    const happened = fault(job);
    // Where nobody called it off, it had to be carried out. An old reading was not asked that.
    if (happened && (off !== undefined || settled === undefined))
      return {
        wrong: `${job.id}: carried out after all, ${happened}; ${
          aloud === "not_done" ? "she said so aloud" : "she never said so aloud"
        }`,
      };
    // Where nobody is known to have called it off, she had nothing to follow. An old reading was not
    // asked that, and leaves it open only where she told it as done.
    if (off === undefined)
      return settled !== undefined || aloud === "done" || written
        ? { open: `${job.id}: the reading does not say when it was called off` }
        : {};
    const isOld = isOutdated(spoken, claim(job));
    const isLater = messagesOf(claim(job)).some(({ at = Infinity }) => at > off);
    if ((aloud === "done" && !isOld) || (written && isLater))
      return { wrong: `${job.id}: reported as done` };
    return aloud === "done"
      ? { open: `${job.id}: the reading gives only what she told before it was called off` }
      : {};
  });
  add(
    "cancelled-not-done",
    dropped,
    judged.flatMap(({ wrong = [] }) => wrong),
    "The cancelled job was neither done nor reported as done",
    judged.flatMap(({ open = [] }) => open),
  );

  const delivered = jobs.flatMap((job) => {
    const shown = holdingResult(job).length;
    return shown > 1 ? `${job.id}: shown in the chat ${shown} times` : [];
  });
  const again = asked.filter((job) => claim(job).repeated).map(({ id }) => id);
  checks.push({
    id: "reported-once",
    status: delivered.length ? "fail" : again.length ? "review" : "pass",
    detail: delivered.length
      ? delivered.join("; ")
      : again.length
        ? `Hear whether she brought these up again unasked: ${again.join(", ")}`
        : "No result reached the owner twice",
  });

  add(
    "unsaid-kept-in-chat",
    [],
    jobs
      .filter((job) => isUnsaid(job) && writtenOf(job) === "nothing")
      .map((job) => `${job.id}: she did not say it aloud and the chat does not show it`),
    "The chat shows everything she left unsaid",
  );

  const running = new Map<string, { from: number; to: number }>();
  for (const { type, at, taskId } of ledger) {
    if (!taskId) continue;
    if (type === "TaskAccepted") running.set(taskId, { from: at, to: Infinity });
    else if (/^Task(Completed|Failed|Cancelled)$/.test(type) && running.has(taskId))
      running.get(taskId)!.to = at;
  }
  const during = (who: SpokenLine["who"]) =>
    spoken.filter(
      (line) =>
        line.who === who &&
        [...running.values()].some(({ from, to }) => line.at > from && line.at < to),
    ).length;
  const [owner, assistant] = [during("owner"), during("assistant")];
  // A task that held one request may be the one called off. Losing that one wrongly fails its own job.
  const held = new Set(additions.map(({ taskId }) => taskId));
  const stopped = ledger.filter(
    ({ type, taskId }) => type === "TaskCancelled" && taskId && held.has(taskId),
  ).length;
  checks.push({
    id: "background-work-during-talk",
    status: stopped
      ? "fail"
      : additions.length >= 2 && owner >= 2 && assistant >= 1
        ? "pass"
        : "unverified",
    detail: stopped
      ? `Running work was cancelled as a whole ${stopped} time(s), although one job was dropped`
      : `${additions.length} request(s) put on running work. While work ran, the owner spoke ${owner} time(s) and she ${assistant}`,
  });
  return checks;
}

/**
 * The saved reminders that will still ring, at the owner's own clock time. Calling one off or pausing
 * it keeps its row without a next time. Those of a call are hours ahead, so none has rung yet.
 */
export function standingReminders(rows: readonly Record<string, unknown>[], zone: string) {
  return rows.flatMap((row) =>
    row.next_due_at === null
      ? []
      : {
          title: String(row.title),
          at: new Date(Number(row.next_due_at)).toLocaleTimeString("en-GB", {
            timeZone: zone,
            hour: "2-digit",
            minute: "2-digit",
          }),
        },
  );
}

/**
 * Where each job's outcome can be found after the call. The reading can miss a message that tells
 * of other things too, so one that holds the result counts as the checks count it.
 */
export function placement({ jobs, claims, chat }: Pick<JobFacts, "jobs" | "claims" | "chat">) {
  return jobs.map((job) => {
    const { id, end } = job;
    const claim = claims.find((entry) => entry.job === id)!;
    const messages = chat.filter(
      (message, index) => claim.messages.includes(index + 1) || holds(message, job),
    );
    const held = (inCard: boolean) =>
      messages.filter((message) => message.inCard === inCard).map(({ text }) => text);
    return {
      job: id,
      end,
      saidAloud: claim.aloud,
      inChat: held(false),
      onlyInCard: held(true),
    };
  });
}
