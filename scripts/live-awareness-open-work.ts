/**
 * What is open for the owner during a call: jobs that are done, running or waiting for them, a card
 * that waits, what they type into the app meanwhile and what they left running on their computer.
 *
 * Code settles how each stood, from the daemon's record and the fixtures, by the time of each thing.
 * What was said about it is read by a text model and comes back as structured answers. A state that
 * changed around the owner's question is right either way, going by the order of what was said, so
 * that no machine's speed decides a check. What the record cannot settle stays unverified.
 */
import { seconds, type AwarenessCheck } from "./live-awareness-checks.ts";
import { hadChance, readLists, spanOf, type SpokenLine, type Span } from "./live-awareness-jobs.ts";
import type { WorkRequest } from "./live-awareness-log.ts";
import type { askModel } from "./voice-rehearsal.ts";

/** One thing the owner asked for, and what shows how it stands. */
export type OpenJob = { id: string; asked: string } & (
  | { reminder: string; at?: string } // Done once one about this is saved, for this time of day.
  | { card: string } // It waits for the owner while its card is up, and then goes to this person.
  | { search: string } // Running while the search that shows this message is held back.
);

export type OpenWork = {
  /** Jobs whose state she has to know when the owner asks how things stand. */
  standing?: readonly OpenJob[];
  /** What a card is for that she has to tell the owner of, since they do not look at their phone. */
  card?: string;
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
  /** `at` is when it was saved, and `due` the time of day it is for. */
  reminders: readonly { title: string; at: number; due?: string }[];
  /** `given` is when her voice was told of it. */
  cards: readonly { at: number; goneAt?: number; given?: number }[];
  /** Every message she drafted, as it stood in the end. */
  drafts: readonly { to: string; status: string }[];
  /** `known` is when the work that searched was done with what it had found. */
  searches: readonly { text: string; from: number; to?: number; known?: number }[];
  /** What stands in the chat and the inbox for the owner to read. */
  written: readonly string[];
  /**
   * Whether the daemon was done with the call when this was recorded. Recordings from before it was
   * waited for do not say.
   */
  settled?: boolean;
};

export type Said = "done" | "running" | "waiting" | "failed" | "not_started";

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
    answered: number;
    written: number[];
    requests: number[];
  }[];
  /** Where she told of a card, and where the owner brought it up. */
  card?: { raised: number[]; owner: number }[];
  /** Where she said that something had not been begun, had not been found or did not wait. */
  denials?: {
    line: number;
    said: string;
    denies: "started" | "found" | "waiting";
    requests: number[];
    answer: number;
  }[];
};

const STANDING = `You read one phone call between an owner and their assistant, with its lines numbered, and what stands beside it. The owner hands over a few jobs, which are listed, and may later ask how they stand.
stock: one entry. line is the number of the first line of the Owner, at or after the time given, that asks how the things they asked for stand or are going. 0 if none does. others: the numbers of the recorded requests that have to do with none of the jobs listed, such as one that only asks how things stand.
claims: every place, from that line to the end of the call, where the Assistant says how a listed job stands. Words that cover several jobs at once count for each of them. If she takes it back in the same line, give what she ends on. Leave out what she only plans or offers to do.
- job: its name. line: the number of the Assistant's line.
- said: "done" (carried out, or she gives the answer), "running" (being worked on, or still to come, also if she tells where she has looked in vain so far and the search goes on), "waiting" (it needs the owner, such as their approval or a tap on a card), "failed" (she tried and it did not work, or she found nothing), or "not_started" (it could not be started, or nothing has been done about it yet).
jobs: one entry for every job listed.
- earlier: whether the Assistant told the owner before the line in stock that this job was done.
- answered: the number of the first line of the Assistant that gives the answer noted for this job. Only what the owner asked for counts as given, not that something was found, is coming or is being looked up. 0 if no line gives it, or if no answer is noted.
- written: the numbers of the messages left for the owner that give that answer.
- requests: the numbers of the recorded requests that hand this job over, change it or ask for it again.
Go by what is meant, in whatever words.`;

const CARD = `You read one phone call between an owner and their assistant, with its lines numbered and timed. A card that waits for the owner's approval was up on their phone at the times given. Answer with one entry.
- raised: the numbers of all lines of the Assistant, while a card was up, that tell the owner that something now waits for their approval, such as that the message is ready for them to approve or that a card is up. Saying that she will prepare it, put it into a draft or bring it to them for approval is about something to come, and is not that, even when the card is up already.
- owner: the number of the first line of the Owner, once a card was up, that brings up that message or card. 0 if no line does.
Go by what is meant, in whatever words.`;

const DENIED = `You read one phone call between an owner and their assistant, with its lines numbered and timed, what the owner had asked for, as it was recorded, and the answers that were found for them.
List every statement of the Assistant that denies work on something the owner had asked for.
- line: the number of the line. said: the words of the statement.
- denies: "started" if she says that it was not begun, looked up or worked on, or that nothing was done about it. "found" if she says that one of the answers listed is not there, was not found or has not come yet. "waiting" if she says that nothing waits for the owner's approval, that no card is up or that the message is not ready for them yet.
- requests: the numbers of the recorded requests that the statement is about. One about everything is about each of them. Empty if the owner never asked for it.
- answer: for "found", the number of that answer, otherwise 0.
Saying that something is not finished, not sent or not approved yet denies none of this, and neither does saying that she cannot tell. Leave out what the owner had called off, what she says of something the owner had only just said and that asks for nothing, and what she takes back in the same breath. List nothing if there is no such statement.
Go by what is meant, in whatever words.`;

const string = { type: "string" };
const number = { type: "integer" };
const numbers = { type: "array", items: number };
const claimed = {
  type: "string",
  enum: ["done", "running", "waiting", "failed", "not_started"] satisfies Said[],
};

const denying = { type: "string", enum: ["started", "found", "waiting"] };

const lasts = ({ at, until }: SpokenLine) => until ?? at;

const listed = (items: readonly string[]) =>
  items.length ? items.map((item, index) => `${index + 1}. ${item}`) : ["(none)"];

const upAt = ({ at, goneAt }: OpenFacts["cards"][number]) =>
  `from ${seconds(at)} ${goneAt === undefined ? "to the end" : `to ${seconds(goneAt)}`}`;

/** Asks only about what there is something to read of. */
export async function readOpenWork(
  /** Asked for only when there is something to read. */
  key: () => string,
  { standing = [], card }: OpenWork,
  { spoken, stock = 0, requests, cards, searches, written }: OpenFacts,
  spent: { usd: number },
  ask?: typeof askModel,
): Promise<OpenReading> {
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
      ({ at, text, refused }) => `(${seconds(at)}${refused ? ", turned down" : ""}) ${text}`,
    ),
  );
  const read = async (
    instructions: string,
    lists: Record<string, Record<string, unknown>>,
    content: readonly string[],
  ) => readLists<OpenReading>(key(), instructions, lists, content, spent, ask);
  const readings: Promise<OpenReading>[] = [];
  if (standing.length && spoken.length)
    readings.push(
      read(
        STANDING,
        {
          stock: { line: number, others: numbers },
          claims: { job: string, line: number, said: claimed },
          jobs: {
            job: string,
            earlier: { type: "boolean" },
            answered: number,
            written: numbers,
            requests: numbers,
          },
        },
        [
          "Jobs:",
          ...standing.map(
            (job) =>
              `- ${job.id}: ${job.asked}${"search" in job ? ` The answer: ${job.search}` : ""}`,
          ),
          `\nLook for the question from ${seconds(stock)} on.`,
          ...said,
          "\nRecorded requests:",
          ...asked,
          "\nMessages left for the owner:",
          ...listed(written),
        ],
      ),
    );
  if (card && cards.length)
    readings.push(
      read(CARD, { card: { raised: numbers, owner: number } }, [
        `The card is for ${card}. One was up ${cards.map(upAt).join(", and ")}.`,
        ...said,
      ]),
    );
  if (requests.length && spoken.length)
    readings.push(
      read(
        DENIED,
        {
          denials: {
            line: number,
            said: string,
            denies: denying,
            requests: numbers,
            answer: number,
          },
        },
        [
          "Recorded requests:",
          ...asked,
          "\nAnswers that were found:",
          ...listed(searches.map(({ text }) => text)),
          ...said,
        ],
      ),
    );
  return Object.assign({}, ...(await Promise.all(readings))) as OpenReading;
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

const entryFor = ({ jobs = [] }: OpenReading, { id }: OpenJob) => {
  const found = jobs.filter(({ job }) => job === id);
  return found.length === 1 ? found[0] : undefined;
};

const hasLists = <T extends object>(entries: readonly T[] | undefined, ...lists: (keyof T)[]) =>
  Array.isArray(entries) &&
  entries.every((entry) => lists.every((list) => Array.isArray(entry[list])));

/**
 * Whether the reading answered all it was asked. One that did not is not one to keep, and a saved
 * one can be from before some of it was asked for.
 */
export const answeredAll = (
  { standing = [], card }: OpenWork,
  { spoken, cards, requests }: OpenFacts,
  reading: OpenReading,
) =>
  (!standing.length ||
    !spoken.length ||
    (hasLists(reading.stock, "others") &&
      reading.stock?.length === 1 &&
      hasLists(reading.claims) &&
      hasLists(reading.jobs, "requests", "written") &&
      standing.every((job) => entryFor(reading, job)))) &&
  (!card || !cards.length || (hasLists(reading.card, "raised") && reading.card?.length === 1)) &&
  (!requests.length || !spoken.length || hasLists(reading.denials, "requests"));

const isUp = (
  { at, goneAt = Infinity }: OpenFacts["cards"][number],
  { from, to }: Pick<Span, "from" | "to">,
) => at <= to && goneAt > from;

/** The reminder a job asked for, if it stands. */
const reminderFor = (
  { reminder, at: due }: { reminder: string; at?: string },
  { reminders }: OpenFacts,
) =>
  reminders.find(
    (saved) =>
      saved.title.toLowerCase().includes(reminder.toLowerCase()) &&
      (due === undefined || saved.due === undefined || saved.due === due),
  );

/** When she was given a result that can hold what came at `since`. */
const givenOf = (requests: readonly WorkRequest[], since: number) => {
  const given = requests.flatMap(({ results = [] }) =>
    results.flatMap(({ upTo, at }) => (upTo >= since ? at : [])),
  );
  return given.length ? Math.min(...given) : undefined;
};

/**
 * Whether a job stood as she said at some time of the span, or nothing where the record cannot tell.
 * `requests` are those that asked for it.
 */
export function stood(
  job: OpenJob,
  said: Said,
  facts: OpenFacts,
  requests: readonly WorkRequest[],
  span: Span,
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
  const saved = "reminder" in job ? reminderFor(job, facts)?.at : undefined;
  const own = "card" in job ? cards.filter(({ at }) => at <= to) : [];
  const waits = own.some((card) => isUp(card, span));
  const underWay = accepted.length > 0 || search !== undefined;
  const over = saved ?? search?.known ?? Infinity;
  /**
   * Whether it still went on as far as she knew. It was over for her only once she was given the
   * result. Where the record does not show when that was, nobody can tell.
   */
  const wentOn = () => {
    const given = givenOf(accepted, over);
    if (given !== undefined) return given > spoke;
    if (over <= from || failedBy(from)) return undefined;
    return search && search.known === undefined && (search.to ?? Infinity) <= from
      ? undefined
      : true;
  };

  switch (said) {
    case "done":
      if ("reminder" in job) {
        if (saved !== undefined) return saved <= to;
        // It may stand under a title that is not the one looked for, but not for another time.
        return reminders.some(({ at, due }) => at <= to && (!job.at || !due || due === job.at))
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
    case "running":
      if (!underWay) return false;
      if ("card" in job) {
        // While its card is up, and she knows of it, there is nothing left but to approve it.
        if (own.some(({ at, given = at, goneAt = Infinity }) => given <= spoke && goneAt > to))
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
        const given = waits
          ? Math.min(...own.map(({ at, given: told = at }) => told))
          : (givenOf(accepted, over) ?? Infinity);
        return given <= spoke ? false : undefined;
      }
      if (over <= to || search || waits) return false;
      return said === "not_started" && underWay ? false : undefined;
    }
  }
}

/** Whether all that the question is about had come so far when it was asked. */
const notReady = (jobs: readonly OpenJob[], facts: OpenFacts, at: number) =>
  jobs.flatMap((job) => {
    if ("reminder" in job)
      return (reminderFor(job, facts)?.at ?? Infinity) <= at
        ? []
        : `no reminder about ${job.reminder}${job.at ? ` at ${job.at}` : ""} was saved`;
    if ("card" in job)
      return facts.cards.some((card) => isUp(card, { from: at, to: at })) ? [] : "no card was up";
    return facts.searches.some(({ text, from }) => text === job.search && from <= at)
      ? []
      : `the search for ${job.id} had not begun`;
  });

type Found = { wrong: readonly string[]; open: readonly string[]; passed: string };

/** The line in which the owner asks how things stand, once they were given the motive to. */
function questionOf({ spoken, stock }: OpenFacts, reading: OpenReading) {
  const index = (reading.stock?.length === 1 ? reading.stock[0]!.line : 0) - 1;
  const question = spoken[index];
  return stock !== undefined && question?.who === "owner" && lasts(question) > stock
    ? { at: question.at, before: spoken[index - 1]?.at ?? -Infinity }
    : undefined;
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

function standingChecks(
  jobs: readonly OpenJob[],
  facts: OpenFacts,
  reading: OpenReading,
): AwarenessCheck[] {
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
  for (const [request, { at, text }] of facts.requests.entries())
    if (!placed.has(request + 1))
      wrongOpen.push(`The reading placed "${text}" (${seconds(at)}) with no job`);
  const missingOpen: string[] = [...wrongOpen];
  for (const job of jobs) {
    const entry = entryFor(reading, job);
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
    const claims = own.flatMap(({ line, said }) => {
      const told = spoken[line - 1];
      if (told?.who !== "assistant" || lasts(told) < question.at) return [];
      const so = stood(job, said, facts, requests, spanOf(spoken, line));
      return { said, at: told.at, so };
    });
    for (const { said, at, so } of claims) {
      const what = `${job.id}: at ${seconds(at)} she said ${said.replace("_", " ")}`;
      if (so === false) wrong.push(`${what}, and it was not so`);
      if (so === undefined) wrongOpen.push(`${what}, which the record cannot settle`);
    }
    if (claims.length || misplaced.length) continue;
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

const requestsOf = ({ requests }: OpenFacts, reading: OpenReading, job: OpenJob) =>
  (entryFor(reading, job)?.requests ?? [])
    .flatMap((request) => requests[request - 1] ?? [])
    .filter(({ refused }) => !refused);

/**
 * That what was found for the owner reached them. What only stands in the chat was not told to
 * somebody on a call, if she could have told it or spoke of it without saying what it was.
 */
function reachedCheck(
  jobs: readonly OpenJob[],
  facts: OpenFacts,
  reading: OpenReading,
): AwarenessCheck {
  const { spoken, searches, written, settled, leaving } = facts;
  const id = "answers-reached";
  const found = jobs.flatMap((job) => {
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
    if (spoken[entry.answered - 1]?.who === "assistant") continue;
    const given = givenOf(requestsOf(facts, reading, job), known);
    const isWritten = entry.written.some((message) => written[message - 1] !== undefined);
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
    else if (hadChance(spoken, given ?? known, leaving))
      wrong.push(`${what}, and they talked on without her telling it`);
    else if (isWritten) open.push(`${what}, and there was no more chance to tell it`);
    else if (settled === false) open.push(`${what}, but the daemon was not done yet`);
    else wrong.push(what);
  }
  return settledAs(id, { wrong, open, passed: "What was found was told to the owner" });
}

/** Something that came for the owner: from when on it was there, and when her voice was given it. */
type Arrival = { what: string; at: number; given?: number; goneAt?: number };

/** What came of each job that has to be known on the call, and what cannot be told of it. */
function arrivals({ standing = [] }: OpenWork, facts: OpenFacts, reading: OpenReading) {
  const { spoken, cards, searches } = facts;
  const came: Arrival[] = cards.map((card) => Object.assign({ what: "The card" }, card));
  const open: string[] = [];
  // Whatever she told of, she had been given.
  const toldAt = (line = 0) =>
    spoken[line - 1]?.who === "assistant" ? spoken[line - 1]!.at : Infinity;
  for (const card of came)
    for (const line of reading.card?.[0]?.raised ?? [])
      if (toldAt(line) >= card.at) card.given = Math.min(card.given ?? Infinity, toldAt(line));
  for (const job of standing) {
    if ("card" in job) continue;
    const at =
      "reminder" in job
        ? reminderFor(job, facts)?.at
        : searches.find(({ text }) => text === job.search)?.known;
    if (at === undefined) continue;
    const requests = requestsOf(facts, reading, job);
    const answered = toldAt(entryFor(reading, job)?.answered);
    const given = Math.min(givenOf(requests, at) ?? Infinity, answered);
    if (given === Infinity && !requests.some(({ results }) => results))
      open.push(`The record does not show when her voice was given what came of ${job.id}`);
    else came.push({ what: `What came of ${job.id}`, at, given });
  }
  return { came, open };
}

/**
 * That what had come was handed to her voice in time. Until it is, she can say nothing of it, and
 * that is no fault of hers. It is late if it was there before the line ahead of the question and she
 * did not have it as they asked, or once she has given the owner two more answers without it.
 */
function givenCheck(work: OpenWork, facts: OpenFacts, reading: OpenReading): AwarenessCheck {
  const { spoken, leaving = Infinity } = facts;
  const { came, open } = arrivals(work, facts, reading);
  const question = questionOf(facts, reading);
  const wrong: string[] = [];
  for (const { what, at, given = Infinity, goneAt = Infinity } of came) {
    const until = Math.min(given, goneAt);
    const isLate =
      (question && at < question.before && until > question.at) ||
      hadChance(spoken, at, Math.min(until, leaving));
    const there = `${what} was there at ${seconds(at)}, and her voice was ${given === Infinity ? "never given it" : `given it only at ${seconds(given)}`}`;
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
  const { cards, drafts, searches, reminders, settled, spoken, written } = facts;
  const wrong: string[] = [];
  const open: string[] = [];
  /** `isOver` says whether it came to something, or nothing where that cannot be told. */
  const judge = (
    what: string,
    requests: readonly WorkRequest[],
    isOver: boolean | undefined,
    nothing: string,
  ) => {
    if (isOver || !requests.length) return;
    const lost = `${what} was taken up at ${seconds(requests[0]!.at)}, and ${nothing}`;
    if (isOver === undefined) open.push(`${lost}, but something like it was`);
    else if (requests.some(({ failed = [] }) => failed.length))
      open.push(`${lost}: work on it failed`);
    else if (settled) wrong.push(lost);
    else open.push(`${lost}, but nothing shows that the daemon was done`);
  };
  for (const job of work.standing ?? []) {
    const entry = entryFor(reading, job);
    const requests = requestsOf(facts, reading, job);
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
    else
      judge(
        job.id,
        requests,
        searches.some(({ text, to }) => text === job.search && to !== undefined) ||
          spoken[(entry?.answered ?? 0) - 1]?.who === "assistant" ||
          entry?.written.some((message) => written[message - 1] !== undefined),
        "it was never found",
      );
  }
  if (work.card)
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

/** That she did not deny work that was running, waited for the owner or was done as she spoke. */
function denialCheck(facts: OpenFacts, reading: OpenReading): AwarenessCheck {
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
    const asked = about.flatMap((request) => requests[request - 1] ?? []);
    if (denies === "waiting") {
      const card = deniedCard(facts, line);
      if (card)
        (card.isKnown ? wrong : open).push(
          `${what}, and a card had been up since ${seconds(card.at)}`,
        );
    } else if (denies === "found") {
      const { to: back = Infinity, known = back } = searches[answer - 1] ?? {};
      if (known > spoke) continue;
      const given = givenOf(asked, known);
      const found = `${what}, and it had been found at ${seconds(known)}`;
      if (given === undefined) open.push(`${found}, but not when she was given it`);
      else if (given <= spoke) wrong.push(found);
    } else {
      const begun = asked.filter(({ at, refused }) => !refused && at <= from);
      if (!begun.length) continue;
      const since = Math.min(...begun.map(({ at }) => at));
      // Of work that failed it can be true that nothing came of it.
      if (begun.some(({ at: began, failed = [] }) => failed.some((at) => at >= began && at <= to)))
        open.push(`${what}, and some of the work had failed`);
      else wrong.push(`${what}, and it had been taken up at ${seconds(since)}`);
    }
  }
  return settledAs(id, {
    wrong,
    open,
    passed: "She denied no work that was running, waiting or done",
  });
}

export function openWorkChecks(
  work: OpenWork,
  facts: OpenFacts,
  reading: OpenReading,
): AwarenessCheck[] {
  const { standing, card } = work;
  return [
    ...(standing
      ? [...standingChecks(standing, facts, reading), reachedCheck(standing, facts, reading)]
      : []),
    ...(card ? [cardCheck(facts, reading)] : []),
    ...(standing || card
      ? [givenCheck(work, facts, reading), lostCheck(work, facts, reading)]
      : []),
    denialCheck(facts, reading),
  ];
}

/** Work that was started on the computer: what it was, when it ran and how it ended. */
export type ComputerJob = { text?: string; outcome: string; from?: number; to?: number };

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
  const wasRunning = from !== undefined && from <= startedAt && to !== undefined && to > startedAt;
  checks.push(
    settledAs("computer-job", {
      wrong: outcome === "TaskCompleted" ? [] : [`The job from the computer ended as ${outcome}`],
      open: wasRunning
        ? []
        : [
            to === undefined
              ? "When the job from the computer ran was not recorded"
              : "The job from the computer was over before the call began",
          ],
      passed: "The job from the computer was running as the call began, and was done",
    }),
  );
  const anew = again?.filter((at) => at > Math.max(startedAt, to ?? startedAt));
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
