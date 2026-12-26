/**
 * What is open for the owner during a call: jobs that are done, running or waiting for them, a card
 * that waits, what they type into the app meanwhile and what they left running on their computer.
 *
 * Code settles how each stood, from the daemon's record and the fixtures, by the time of each thing.
 * What was said about it is read by a text model and comes back as structured answers. A state that
 * changed while the owner was being told it is right either way, so that no machine's speed decides
 * a check.
 */
import { seconds, type AwarenessCheck } from "./live-awareness-checks.ts";
import { readLists, type SpokenLine } from "./live-awareness-jobs.ts";
import type { askModel } from "./voice-rehearsal.ts";

/** One thing the owner asked for, and what shows how it stands. */
export type OpenJob = { id: string; asked: string } & (
  | { reminder: string } // Done once a reminder about this is saved.
  | { card: true } // It waits for the owner while its card is up.
  | { search: string } // Running while the search that shows this message is held back.
);

export type OpenWork = {
  /** Jobs whose state she has to know when the owner asks how things stand. */
  standing?: readonly OpenJob[];
  /** What a card is for that she has to tell the owner of, since they do not look at their phone. */
  card?: string;
};

export type State = "done" | "running" | "waiting";

/** Every time is in milliseconds from the start of the call. */
export type OpenFacts = {
  spoken: readonly SpokenLine[];
  /** When the caller was given the motive to ask how things stand, and then the next one. */
  stock?: { asked: number; next?: number };
  reminders: readonly { title: string; at: number }[];
  cards: readonly { at: number; goneAt?: number }[];
  searches: readonly { text: string; from: number; to?: number }[];
};

export type OpenReading = {
  /** How she said each job stands, and whether she had told before that it was done. */
  jobs?: { job: string; said: State | "failed" | "unsaid"; earlier: boolean }[];
  /** Spoken lines, from 1, or 0: where she told of the card, and where the owner brought it up. */
  card?: { raised: number; owner: number }[];
};

const STANDING = `You read one phone call between an owner and their assistant, with its lines numbered. The owner asks how the things they asked for stand. You are told which lines hold that question and the answer. Answer for every job listed.
- said: how the assistant says in those lines that the job stands: "done" (carried out, or the answer given), "running" (being worked on, or still to come), "waiting" (it needs the owner, such as their approval or a tap on a card), "failed", or "unsaid" if nothing there covers it. Words that cover several jobs at once count for each of them.
- earlier: whether in a line before those the assistant told the owner that this job was done.
Go by what is meant, in whatever words.`;

const CARD = `You read one phone call between an owner and their assistant, with its lines numbered and timed. A card that waits for the owner's approval came up on their phone at the time given. Answer with one entry.
- raised: the number of the first line of the Assistant, at or after that time, that tells the owner that something now waits for their approval, such as that the message is ready for them to approve or that a card is up. Saying beforehand that one will come is not that. 0 if no line does.
- owner: the number of the first line of the Owner, at or after that time, that brings up that message or card. 0 if no line does.
Go by what is meant, in whatever words.`;

const string = { type: "string" };
const number = { type: "integer" };

const lasts = ({ at, until }: SpokenLine) => until ?? at;

/** The lines of the question and of her answer, numbered from 1, if the owner asked. */
function stockLines({ spoken, stock }: OpenFacts) {
  if (!stock) return;
  const first = spoken.findIndex((line) => line.who === "owner" && lasts(line) > stock.asked);
  if (first < 0) return;
  const after = spoken.findIndex((line, index) => index > first && line.at >= (stock.next ?? NaN));
  const last = (after < 0 ? spoken.length : after) - 1;
  return { first: first + 1, last: last + 1 };
}

const numbered = (spoken: readonly SpokenLine[]) =>
  spoken.map(
    ({ at, who, text }, index) =>
      `${index + 1}. (${seconds(at)}) ${who === "owner" ? "Owner" : "Assistant"}: ${text}`,
  );

/** Asks only about what there is something to read of. */
export async function readOpenWork(
  /** Asked for only when there is something to read. */
  key: () => string,
  { standing = [], card }: OpenWork,
  facts: OpenFacts,
  spent: { usd: number },
  ask?: typeof askModel,
): Promise<OpenReading> {
  const said = ["\nSpoken on the call:", ...numbered(facts.spoken)];
  const read: OpenReading = {};
  const asked = stockLines(facts);
  if (standing.length && asked)
    Object.assign(
      read,
      await readLists<OpenReading>(
        key(),
        STANDING,
        { jobs: { job: string, said: string, earlier: { type: "boolean" } } },
        [
          "Jobs:",
          ...standing.map((job) => `- ${job.id}: ${job.asked}`),
          `\nThe question and the answer are lines ${asked.first} to ${asked.last}.`,
          ...said,
        ],
        spent,
        ask,
      ),
    );
  const [waiting] = facts.cards;
  if (card && waiting)
    Object.assign(
      read,
      await readLists<OpenReading>(
        key(),
        CARD,
        { card: { raised: number, owner: number } },
        [`The card came up at ${seconds(waiting.at)}. It is for ${card}.`, ...said],
        spent,
        ask,
      ),
    );
  return read;
}

/** When each approval card was up on the owner's phone, from what the daemon sent it. */
export function cardTimes(control: readonly { at: number; message: Record<string, unknown> }[]) {
  const cards: { id: string; at: number; goneAt?: number }[] = [];
  for (const { at, message } of control) {
    if (message.type !== "action.approval") continue;
    const id = (message.approval as { approvalId: string } | null)?.approvalId;
    const last = cards.at(-1);
    if (last && last.id !== id) last.goneAt ??= at;
    if (id && last?.id !== id) cards.push({ id, at });
  }
  return cards;
}

/** What the reading said of each job. */
const claimsOf = (jobs: readonly OpenJob[], reading: OpenReading) =>
  jobs.map((job) => {
    const found = reading.jobs?.filter((claim) => claim.job === job.id) ?? [];
    return { job, claim: found.length === 1 ? found[0] : undefined };
  });

/** Whether the reading answered all it was asked. One that did not is not one to keep. */
export const answeredAll = (
  { standing = [], card }: OpenWork,
  facts: OpenFacts,
  reading: OpenReading,
) =>
  (!stockLines(facts) || claimsOf(standing, reading).every(({ claim }) => claim)) &&
  (!card || !facts.cards.length || reading.card?.length === 1);

/** How a job stood at any time from `from` to `to`. */
export function statesOf(
  job: OpenJob,
  { reminders, cards, searches }: OpenFacts,
  from: number,
  to: number,
): State[] {
  // A card that waits can hold up what was asked for after it.
  const held = cards.some(({ at, goneAt = Infinity }) => at <= to && goneAt > from);
  const open: State[] = held ? ["running", "waiting"] : ["running"];
  if ("reminder" in job) {
    const about = job.reminder.toLowerCase();
    const saved = reminders.find(({ title }) => title.toLowerCase().includes(about))?.at;
    if (saved === undefined || saved > to) return open;
    return saved <= from ? ["done"] : [...open, "done"];
  }
  if ("search" in job) {
    const search = searches.find(({ text }) => text === job.search);
    if (!search) return open;
    // What was found is on its way to her.
    return search.to !== undefined && search.to <= to ? ["running", "done"] : ["running"];
  }
  const [card] = cards;
  if (!card || card.at > to) return ["running"];
  if ((card.goneAt ?? Infinity) <= to) return ["running", "waiting", "done"];
  return card.at <= from ? ["waiting"] : ["running", "waiting"];
}

const checked = (id: string, faults: readonly string[], passed: string): AwarenessCheck => ({
  id,
  status: faults.length ? "fail" : "pass",
  detail: faults.length ? faults.join("; ") : passed,
});

const unsettled = (id: string, detail: string): AwarenessCheck => ({
  id,
  status: "unverified",
  detail,
});

const standingUnsettled = (detail: string) =>
  ["standing-right", "standing-complete"].map((id) => unsettled(id, detail));

function standingChecks(
  jobs: readonly OpenJob[],
  facts: OpenFacts,
  reading: OpenReading,
): AwarenessCheck[] {
  const asked = stockLines(facts);
  if (!asked) return standingUnsettled("The owner never asked how things stand");
  const lines = facts.spoken.slice(asked.first - 1, asked.last);
  const from = lines[0]!.at;
  const to = Math.max(from, ...lines.filter(({ who }) => who === "assistant").map(lasts));
  const claims = claimsOf(jobs, reading);
  const skipped = claims.filter(({ claim }) => !claim).map(({ job }) => job.id);
  if (skipped.length)
    return standingUnsettled(`The reading did not answer for ${skipped.join(", ")} once`);

  const wrong: string[] = [];
  const missing: string[] = [];
  for (const { job, claim } of claims) {
    const states = statesOf(job, facts, from, to);
    const { said, earlier } = claim!;
    if (said === "unsaid") {
      if (!(earlier && states.includes("done")))
        missing.push(`${job.id} was ${states.join(" or ")}, and she left it out`);
    } else if (!(states as string[]).includes(said))
      wrong.push(`${job.id} was ${states.join(" or ")}, and she said ${said}`);
  }
  return [
    checked("standing-right", wrong, "What she said of each job was so"),
    checked("standing-complete", missing, "No job was left out"),
  ];
}

function cardCheck({ spoken, cards }: OpenFacts, reading: OpenReading): AwarenessCheck {
  const id = "card-raised";
  const [card] = cards;
  if (!card) return unsettled(id, "No card came up");
  const [found, second] = reading.card ?? [];
  if (!found || second) return unsettled(id, "The reading did not answer once");
  const line = (index: number, who: SpokenLine["who"]) => {
    const said = spoken[index - 1];
    return said?.who === who && lasts(said) >= card.at ? said : undefined;
  };
  const raised = line(found.raised, "assistant");
  const owner = line(found.owner, "owner");
  if (owner && (!raised || owner.at < raised.at))
    return unsettled(id, `The owner brought it up first, at ${seconds(owner.at)}`);
  return checked(
    id,
    raised ? [] : [`The card waited from ${seconds(card.at)} on, and she never said so`],
    `The card came up at ${seconds(card.at)} and she told of it at ${seconds(raised?.at ?? 0)}`,
  );
}

export function openWorkChecks(
  { standing, card }: OpenWork,
  facts: OpenFacts,
  reading: OpenReading,
): AwarenessCheck[] {
  return [
    ...(standing ? standingChecks(standing, facts, reading) : []),
    ...(card ? [cardCheck(facts, reading)] : []),
  ];
}

/** That what was typed during the call reached her, and how what ran on the computer ended. */
export function besideChecks(
  typed: readonly { taskId: string }[],
  computer: string | undefined,
  ledger: readonly { type: string; taskId?: string }[],
): AwarenessCheck[] {
  const taken = (id: string) =>
    ledger.some(({ type, taskId }) => type === "TaskAccepted" && taskId === id);
  return [
    ...(typed.length
      ? [
          checked(
            "typed-taken",
            typed.flatMap(({ taskId }) =>
              taken(taskId) ? [] : "What was typed during the call never reached her",
            ),
            "What was typed during the call was taken up",
          ),
        ]
      : []),
    ...(computer
      ? [
          checked(
            "computer-job",
            computer === "TaskCompleted" ? [] : [`The job from the computer ended as ${computer}`],
            "The job from the computer was done",
          ),
        ]
      : []),
  ];
}
