/** Where something stands that the owner asked for and that is not over for them. */
export type OpenWorkState =
  | "starting"
  | "running"
  /** The question or the card is theirs to answer. */
  | "waits_for_answer"
  | "waits_for_approval"
  /** It goes on later, such as after a call back. */
  | "waits"
  /** It was handed over, and nobody here knows whether it is being worked on. */
  | "unconfirmed"
  | "stopping"
  | "offered"
  | "held"
  /** Its result has not reached the voice model. */
  | "ended"
  /** It is over, and as far as is known the voice model was given word of it. */
  | "done"
  /** It is over too, but what is known here does not say how it went. */
  | "over"
  /** It is over, and what it asked them to approve ended one way or another, as its words say. */
  | "settled"
  | "failed"
  /** The voice model is still to be told that it was stopped. */
  | "cancelled"
  /** The voice model is being given a result or a question of it. */
  | "arriving"
  /** The voice model has that, and as far as is known the owner has not heard it. */
  | "unheard"
  /** The voice model has spoken since it got that, and nobody has judged yet of what. */
  | "maybe_told";
/** The device on which something was asked for, as far as it is known. */
export type AskedOn = { kind?: "desktop" | "phone" | "watch" | "ipad"; name?: string };
export type OpenWorkLine = {
  /** The request, or what the work is called. Left out if its words are private. */
  what?: string;
  /** Who does it, if that is not the operator itself. */
  by?: "helper" | "coding_agent" | "phone";
  /** Where it was asked for, if that is not where the voice model is spoken to. */
  askedOn?: AskedOn;
  state: OpenWorkState;
  /** How long ago it was asked for or, for one that is over, ended or was given to her. */
  seconds?: number;
  question?: string;
  /** What it has left for them somewhere, such as a reminder, as that is now. */
  saved?: string;
  /** What the voice model was told came of it. */
  result?: string;
  /** Whether something came of it after that. */
  hasMoved?: boolean;
  /** How far the question has got, if the owner may not have heard it yet. */
  questionIs?: "arriving" | "unheard" | "maybe_told";
  step?: { text: string; seconds: number };
  /** Stands for so many unconfirmed jobs from before today, of which only their number is told. */
  fromBeforeToday?: number;
};

/** The words for it in one language. `when` begins with a space, or is empty if nobody knows. */
export type OpenWorkWords = {
  readonly ago: (seconds: number) => string;
  /** Says what the list is, and what is not in it. */
  readonly intro: string;
  readonly nothing: string;
  readonly askedFor: (when: string) => string;
  readonly begun: (when: string) => string;
  readonly states: (of: {
    since: string;
    when: string;
    question: string;
  }) => Readonly<Record<OpenWorkState, string>>;
  readonly question: Readonly<Record<NonNullable<OpenWorkLine["questionIs"]>, string>>;
  readonly workers: Readonly<Record<NonNullable<OpenWorkLine["by"]>, string>>;
  readonly from: (device: AskedOn) => string;
  readonly something: string;
  readonly somethingPrivate: string;
  readonly step: (when: string, text: string) => string;
  readonly saved: (text: string) => string;
  readonly result: (text: string) => string;
  /** The same of what does not say how it ended. */
  readonly resultBefore: (text: string) => string;
  readonly unconfirmedJobs: (jobs: string) => string;
  readonly fromBeforeToday: (count: number) => string;
  readonly kinds: Readonly<Record<OpenWorkState, string>>;
  readonly leftOut: (kinds: string) => string;
};

/** Whether only its worker knows if it is still at it. A job that has ended can stay like that. */
export const isUnconfirmedJob = ({ by, state }: Pick<OpenWorkLine, "by" | "state">) =>
  by === "coding_agent" && state === "unconfirmed";

/** Marks where names and words that can be anyone's begin and end. None of them can end it. */
export const fencedWork = (text: string) => `<<<work\n${text.replace(/>{3,}/gu, ">")}\nwork>>>`;

/** `leftOut` counts those for which there was no room. */
export function openWorkText(
  words: OpenWorkWords,
  works: readonly OpenWorkLine[],
  leftOut: Partial<Record<OpenWorkState, number>> = {},
): string {
  if (!works.length) return words.nothing;
  const ago = (seconds?: number) => (seconds === undefined ? "" : ` ${words.ago(seconds)}`);
  const lines = works.filter((work) => !isUnconfirmedJob(work)).map(lineOf);
  const jobs = works.filter(isUnconfirmedJob);
  const past = jobs.reduce((count, { fromBeforeToday = 0 }) => count + fromBeforeToday, 0);
  if (jobs.length)
    lines.push(
      words.unconfirmedJobs(
        [
          ...jobs
            .filter(({ fromBeforeToday }) => !fromBeforeToday)
            .map(
              ({ what, seconds }) => (what ? JSON.stringify(what) : words.something) + ago(seconds),
            ),
          ...(past ? [words.fromBeforeToday(past)] : []),
        ].join("; "),
      ),
    );
  const left = Object.entries(leftOut);
  const note = words.leftOut(
    left.map(([state, count]) => `${count} ${words.kinds[state as OpenWorkState]}`).join(", "),
  );
  return `${words.intro}\n${fencedWork(
    [...lines.map((line) => `- ${line}`), ...(left.length ? [note] : [])].join("\n"),
  )}`;

  function lineOf(work: OpenWorkLine): string {
    const { what, by, askedOn, state, seconds, question, questionIs, step, saved, result } = work;
    const cameOfIt = work.hasMoved ? words.resultBefore : words.result;
    const when = ago(seconds);
    const stands = words.states({
      // A worker counts from its last job, which it may have been given much later.
      since: by === "helper" || by === "coding_agent" ? words.begun(when) : words.askedFor(when),
      when,
      question: question ? JSON.stringify(question) : "",
    })[state];
    const notes = [what && by && words.workers[by], askedOn && words.from(askedOn)].filter(Boolean);
    const unnamed = by ? words.workers[by] : askedOn ? words.something : words.somethingPrivate;
    return [
      `${what ? JSON.stringify(what) : unnamed[0]!.toUpperCase() + unnamed.slice(1)}${
        notes.length ? ` (${notes.join(", ")})` : ""
      }: ${stands}.`,
      questionIs && words.question[questionIs],
      step && words.step(words.ago(step.seconds), JSON.stringify(step.text)),
      saved && words.saved(JSON.stringify(saved)),
      result && cameOfIt(JSON.stringify(result)),
    ]
      .filter(Boolean)
      .join(" ");
  }
}
