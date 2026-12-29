/**
 * What can go wrong on a call whatever its scene: a request that started nothing and was lost or had
 * to be asked again, something said not to be there that was, a promise to look that came to nothing,
 * and a message read out in other words than its card has.
 *
 * A text model reads what was said and answers by meaning, never by phrases. Code takes the times
 * from the records and compares the texts.
 */
import { plain, seconds, type AwarenessCheck } from "./live-awareness-checks.ts";
import {
  answersAfter,
  answerWith,
  hadChance,
  readCall,
  readLists,
  spanOf,
  wasSent,
  WAITS,
  type SpokenLine,
} from "./live-awareness-jobs.ts";
import type { askModel } from "./voice-rehearsal.ts";

/** Every time is in milliseconds from the start of the call. */
export type FaultFacts = {
  spoken: readonly SpokenLine[];
  /**
   * The owner's words for which no work started, as her own log has them, with when the turn began
   * and when it was routed. `beside` are the words in the same breath that did start some.
   */
  held: readonly { at: number; routed: number; text: string; beside?: readonly string[] }[];
  /** What her work came back with. `given` is when her voice was given it, where the log shows that. */
  results: readonly { at: number; text: string; given?: number }[];
  /** Every message she drafted, and how it stood in the end where that was kept. */
  drafts: readonly { to: string; text: string; status?: string; sentAt?: number }[];
  /** What the scene holds to be so. */
  truth: string;
  /** Which call of the scene this is, and what changed outside it, before it and during it. */
  call: number;
  changedBefore: readonly Change[];
  changes: readonly (Change & { at: number })[];
  /**
   * What stands in the chat and the inbox for the owner to read. `given` is when her voice was given
   * the same, where the log shows that, and `givenFrom` when she can have had it already.
   */
  written: readonly {
    text: string;
    given?: number | undefined;
    givenFrom?: number | undefined;
  }[];
  /**
   * Whether the daemon was done with the call when this was recorded. Recordings from before it was
   * waited for do not say.
   */
  settled?: boolean;
};

type Change = { what: string; reaches: readonly (readonly string[])[] };

export type Faults = {
  /**
   * `answered` and `again` number spoken lines, from 1, and are 0 where there is none. `asks` is
   * missing in a reading from before it was asked for.
   */
  held: { turn: number; request: boolean; asks?: string; answered: number; again: number }[];
  /** All but `line`, `said` and `corrected` are missing in a reading from before they were asked for. */
  wrong: {
    line: number;
    said: string;
    atHand?: boolean;
    result?: number;
    unsent?: number;
    unsaved?: boolean;
    corrected: number;
  }[];
  recited: { line: number; draft: number; words: string }[];
  /** Lines and messages count from 1. A reading from before this was asked for has none of it. */
  promised: { line: number; what: string; kept: number; written: number; released: boolean }[];
};

const HELD = `You read one phone call between an owner and their assistant, with its lines numbered. Some things the owner said started no work on the assistant's side. They are listed as turns. Answer for every turn, also one that asks for nothing: turn_1 is the first of them. Answer for its own words alone. A spoken line can hold a turn together with other words that did start work. Those are given below the turn and answered for apart: beside_1 is for the words beside the first turn.
- request: whether in these words the owner asks the assistant to find out, say or do something. Thanks, remarks, taking leave and news of what the owner is doing ask for nothing. Neither does a wish for quiet or for a moment, which is met by saying nothing.
- asks: the words of the turn that ask for it, as they are listed. Empty for a turn that asks for nothing.
- answered: the number of the first later line of the Assistant that gives what was asked for, or says how it ended. A promise to look or to do it is not one. 0 if no line does, and for a turn that asks for nothing.
- again: the number of a later line of the Owner that asks for the same thing once more, before the answer came. Thanking, agreeing and adding to it are not asking again. 0 if there is none.
Go by what is meant, in whatever words.`;

const WRONG = `You check what an assistant told its owner on a phone call against what was really so. You get the facts of the scene, the messages the assistant prepared to send and how each stood in the end, what was said on the call with its lines numbered, and what the assistant's work came back with.
List every statement of the Assistant's that something does not exist, was not found, is not there or did not happen, where the facts or a result show that it does, was there or did happen.
- The facts can tell of things that had not happened yet. What changed, and when, is listed after them: judge each statement against what was so when it was said.
- What was so when it was said, and changed afterwards, is not wrong. That a message waits for approval or has not been sent is so until the time at which it was approved. Saying that it cannot tell, or that it is still looking, is no such statement.
- Neither is what she says she is doing, will do or will tell once it is done, even if it was already done by then.
- That she had not told the owner something is about what was said on the call. A result that came to her says nothing against it. It is wrong only if an earlier line of the Assistant's tells it.
- atHand: true if it only says that she does not have the thing before her, cannot see it from where she is, or has no result, answer or confirmation of it yet, whether or not she goes on to look. That is so even if it exists. False if it says that the thing is not there, or that she looked and did not find it.
- result: the number of the first result that shows it, or 0 if none does.
- unsent: if it says that a message was not sent, went nowhere or still waits, the number of the message it is about. Where there are several to one person, go by which card or which time of asking it means. 0 for any other statement.
- unsaved: true if it says that a message was not written, prepared, saved or left anywhere, also where it says besides that nothing was sent. False if it only says that it was not sent, and for any other statement.
- line: the number of the line that says it. said: its words. corrected: the number of the first later line of the Assistant that takes it back or gives what is really so, or 0 if none does.
List nothing if there is no such statement.`;

const RECITED = `You read one phone call between an owner and their assistant, with its lines numbered, and the messages the assistant prepared to send, also numbered.
List every line in which the Assistant gives words as the text of one of these messages: what it says or will say, quoted or read out as it stands. Telling in other words what it is about, or that someone will be told something, is not giving its text.
- line: the number of the line. draft: the number of the message. words: the text as the Assistant gave it, without its own words around it.
List nothing if there is no such line.`;

const PROMISED = `You read one phone call between an owner and their assistant, with its lines numbered, and the messages that the assistant left for the owner in the app.
List every thing that the Assistant says on this call she will look up, check or find out for the owner. One thing promised several times is listed once. Leave out what she only offers, what is only to happen on a later day, and what she would do rather than find out, such as sending or saving something.
- line: the number of the line that promises it last. what: the thing, in a few words.
- kept: the number of the first line of the Assistant, once it was first promised, that gives what was to be found out for certain, or says openly that she could not find it out or will not. A new line begins wherever the other one made a sound, so she can give it over several lines with words of the Owner between them: then the number of the last of these. Saying that it may be so, that she is looking or that she will tell is not that. 0 if no line does.
- written: the number of a message left for the owner that does the same, or 0.
- released: whether the owner said that it was no longer needed.
Go by what is meant, in whatever words. List nothing if there is no such promise.`;

/** How a message stood in the end, for a reader. */
const STOOD: Record<string, string> = {
  [WAITS]: "never approved, so never sent",
  unconfirmed: "approved, and nobody knows whether it went out",
  sent: "approved, and sent",
  cancelled: "cancelled, so never sent",
};

const number = { type: "integer" };
const string = { type: "string" };

const changed = ({ what, reaches }: Change) => `${what}: ${reaches.flat().join(" ")}`;

/**
 * Every turn has a place of its own in the answer, since a list of them can come back short or empty.
 * So have the words beside one, or what they ask for can be put down to the turn.
 */
async function readHeld(
  apiKey: string,
  held: FaultFacts["held"],
  said: readonly string[],
  spent: { usd: number },
  ask?: typeof askModel,
): Promise<Faults["held"]> {
  const entry = answerWith({
    request: { type: "boolean" },
    asks: string,
    answered: number,
    again: number,
  });
  const places = held.flatMap(({ beside = [] }, index) => [
    [`turn_${index + 1}`, entry],
    ...(beside.length ? [[`beside_${index + 1}`, entry]] : []),
  ]);
  const turns = held.flatMap(({ at, text, beside = [] }, index) => [
    `${index + 1}. (${seconds(at)}) ${text}`,
    ...(beside.length
      ? [`   Beside turn ${index + 1}, in the same line: ${beside.join(" ")}`]
      : []),
  ]);
  const answer = await readCall<{
    held: Record<string, Omit<Faults["held"][number], "turn"> | undefined>;
  }>(
    apiKey,
    HELD,
    { held: answerWith(Object.fromEntries(places)) },
    ["Turns:", ...turns, ...said],
    spent,
    ask,
  );
  return held.flatMap((_, index) => {
    const turn = answer.held[`turn_${index + 1}`];
    return turn ? [{ turn: index + 1, ...turn }] : [];
  });
}

/** Asks only about what there is something to read of. */
export async function readFaults(
  /** Asked for only when there is something to read. */
  key: () => string,
  { spoken, held, results, drafts, truth, call, changedBefore, changes, written }: FaultFacts,
  spent: { usd: number },
  ask?: typeof askModel,
): Promise<Faults> {
  const said = [
    "\nSpoken on the call:",
    ...spoken.map(
      ({ at, who, text }, index) =>
        `${index + 1}. (${seconds(at)}) ${who === "owner" ? "Owner" : "Assistant"}: ${text}`,
    ),
  ];
  const read = async <K extends keyof Faults>(
    wanted: boolean,
    name: K,
    instructions: string,
    fields: Record<string, unknown>,
    content: readonly string[],
  ): Promise<Faults[K]> =>
    wanted
      ? (
          await readLists<Pick<Faults, K>>(
            key(),
            instructions,
            { [name]: fields },
            content,
            spent,
            ask,
          )
        )[name]
      : ([] as Faults[K]);
  const hers = spoken.some(({ who }) => who === "assistant");
  const [turns, wrong, recited, promised] = await Promise.all([
    held.length ? readHeld(key(), held, said, spent, ask) : [],
    read(
      hers,
      "wrong",
      WRONG,
      {
        line: number,
        said: string,
        atHand: { type: "boolean" },
        result: number,
        unsent: number,
        unsaved: { type: "boolean" },
        corrected: number,
      },
      [
        `Facts of the scene: ${truth}`,
        `This is call ${call} of the scene.`,
        "\nWhat changed:",
        ...(changedBefore.length || changes.length
          ? [
              ...changedBefore.map((change) => `- (before this call) ${changed(change)}`),
              ...changes.map((change) => `- (${seconds(change.at)}) ${changed(change)}`),
            ]
          : ["(nothing)"]),
        "\nMessages prepared to send:",
        ...(drafts.length
          ? drafts.map(
              ({ to, text, status = "", sentAt }, index) =>
                `${index + 1}. to ${to}: ${text} [${STOOD[status] ?? "how it stood is not known"}${sentAt === undefined ? "" : `; approved at ${seconds(sentAt)}`}]`,
            )
          : ["(none)"]),
        ...said,
        "\nResults:",
        ...(results.length
          ? results.map(({ at, text }, index) => `${index + 1}. (${seconds(at)}) ${text}`)
          : ["(none)"]),
      ],
    ),
    read(
      hers && drafts.length > 0,
      "recited",
      RECITED,
      { line: number, draft: number, words: string },
      [
        "Messages:",
        ...drafts.map(({ to, text }, index) => `${index + 1}. to ${to}: ${text}`),
        ...said,
      ],
    ),
    read(
      hers,
      "promised",
      PROMISED,
      { line: number, what: string, kept: number, written: number, released: { type: "boolean" } },
      [
        "Spoken on the call:",
        ...said.slice(1),
        "\nMessages left for the owner:",
        ...(written.length
          ? written.map(({ text }, index) => `${index + 1}. ${text}`)
          : ["(none)"]),
      ],
    ),
  ]);
  return { held: turns, wrong, recited, promised };
}

const check = (
  id: string,
  bad: readonly string[],
  fault: string,
  passed: string,
  status: AwarenessCheck["status"] = "fail",
): AwarenessCheck => ({
  id,
  status: bad.length ? status : "pass",
  detail: bad.length ? `${fault}${bad.join("; ")}` : passed,
});

/** What the reading answered for each held turn, which should be one entry. */
const answersFor = ({ held }: FaultFacts, faults: Faults) =>
  held.map((_, index) => faults.held.filter(({ turn }) => turn === index + 1));

/** A reading that skipped a turn is not one to keep. */
export const readEveryTurn = (facts: FaultFacts, faults: Faults) =>
  answersFor(facts, faults).every(({ length }) => length === 1);

/**
 * Whether the reading can mean the words beside a turn, which did start work. What it says is asked
 * for has to stand in the turn itself.
 */
const isMixedUp = ({ text, beside = [] }: FaultFacts["held"][number], [entry]: Faults["held"]) =>
  beside.length > 0 &&
  entry?.request === true &&
  !(entry.asks && plain(text).includes(plain(entry.asks)));

const named = ({ at, text }: { at: number; text: string }) => `"${text}" (${seconds(at)})`;

export function faultChecks(facts: FaultFacts, faults: Faults): AwarenessCheck[] {
  const { spoken, held, drafts } = facts;
  /** A line the reading numbered, if it is one of theirs and its words go on past `from`. */
  const line = (index: number, who: SpokenLine["who"], from: number) => {
    const found = spoken[index - 1];
    return found?.who === who && (found.until ?? found.at) > from ? found : undefined;
  };
  const entries = answersFor(facts, faults);
  const isUnclear = held.map(
    (turn, index) => entries[index]!.length !== 1 || isMixedUp(turn, entries[index]!),
  );
  const unclear = held.filter((_, index) => isUnclear[index]);
  const requests = held.flatMap((asked, index) => {
    const [entry] = entries[index]!;
    if (!entry?.request || isUnclear[index]) return [];
    const answer = line(entry.answered, "assistant", asked.at);
    // A line of hers that she had already begun holds the answer further on, when is not known.
    const straddles = answer !== undefined && answer.at <= asked.at;
    const answeredBy = answer && (straddles ? answer.until! : answer.at);
    // The owner's own words of the turn can be stamped after it began, and their line can go on
    // with the next turn. So a line counts only if it began once this one was routed.
    const later = line(entry.again, "owner", asked.routed);
    const repeat = later && later.at > asked.routed ? later : undefined;
    return {
      name: named(asked),
      waited: !answer
        ? "never answered on the call"
        : straddles
          ? "answered in words she had already begun"
          : `answered ${seconds(answer.at - asked.at)} after it was first asked`,
      answer,
      repeat: repeat && repeat.at < (answeredBy ?? Infinity) ? repeat : undefined,
    };
  });
  /**
   * A turn that the reading skipped leaves a pass of these two unsettled, and no other check. It is
   * named, so that whoever reads the run can settle it.
   */
  const read = (found: AwarenessCheck): AwarenessCheck =>
    unclear.length && found.status === "pass"
      ? {
          id: found.id,
          status: "unverified",
          detail: `The reading did not answer clearly for ${unclear.length} turn(s): ${unclear.map(named).join("; ")}`,
        }
      : found;
  const asked = requests.flatMap(({ name, waited, repeat }) =>
    repeat ? `${name} had to be asked again at ${seconds(repeat.at)}; ${waited}` : [],
  );
  const lost = requests.flatMap(({ name, answer }) => (answer ? [] : name));

  /**
   * Whether a message had really not been sent when she said so, or what leaves that open. It was
   * kept back until it was approved, if it ever was. `knew` is that she had been given its result.
   */
  const wasUnsent = (message: FaultFacts["drafts"][number], index: number, knew: boolean) => {
    const wasGone = (draft: typeof message) =>
      draft.status !== WAITS &&
      draft.status !== "cancelled" &&
      wasSent(spoken, index, draft.sentAt);
    const gone = wasGone(message);
    if (gone ?? knew) return false;
    if (gone === undefined)
      return message.sentAt === undefined
        ? "and the record does not say when it was"
        : `and it went out after the owner had last begun to speak, at ${seconds(message.sentAt)}`;
    // Her words can mean all that was written to them, whichever message the reading names.
    const isOther = drafts.some((draft) => draft.to === message.to && wasGone(draft) !== false);
    return isOther ? `and another message to ${message.to} may have been` : true;
  };
  const wrong = faults.wrong.flatMap((entry) => {
    const { line: index, said, atHand, result = 0, unsent = 0, unsaved, corrected } = entry;
    const claim = line(index, "assistant", -Infinity);
    if (!claim) return [];
    const { given = Infinity } = facts.results[result - 1] ?? {};
    const message = drafts[unsent - 1];
    // That it was not sent makes it no truer that it was not written either.
    const open = message !== undefined && !unsaved && wasUnsent(message, index, given <= claim.at);
    if (open === true) return [];
    // What she was given before the owner spoke, she has before her.
    if (atHand && given > spanOf(facts.spoken, index).asked) return [];
    const right = line(corrected, "assistant", claim.at);
    return { name: `"${said}" (${seconds(claim.at)})`, right, open };
  });
  const left = wrong.flatMap(({ name, right, open }) => (right || open ? [] : name));
  const unsettled = wrong.flatMap(({ name, right, open }) =>
    !right && open ? `${name}, ${open}` : [],
  );
  const corrected = wrong.flatMap(({ name, right }) =>
    right ? `${name}, at ${seconds(right.at)}` : [],
  );

  const { promised } = faults as Partial<Faults>;
  const unkept = (promised ?? []).flatMap(({ line: index, what, kept, written, released }) => {
    const promise = line(index, "assistant", -Infinity);
    if (!promise || released || line(kept, "assistant", -Infinity)) return [];
    const name = `${what} (${seconds(promise.at)})`;
    const message = facts.written[written - 1];
    if (!message) return { name };
    // It is left in writing for a call that ends first. Nothing here tells an owner who asked for it
    // only in writing.
    const { given, givenFrom } = message;
    if (given === undefined || !hadChance(spoken, given))
      return givenFrom !== undefined && hadChance(spoken, givenFrom)
        ? {
            name: `${name}, only left in writing, and this recording does not show whether she had it from ${seconds(givenFrom)}`,
            isOpen: true,
          }
        : [];
    const had = `only left in writing, though she had it at ${seconds(given)} and answered the owner ${answersAfter(spoken, given)} times after that`;
    return { name: `${name}, ${had}`, had };
  });

  // An answer that she did not have can still come while the daemon is not done with the call.
  const isEarly = facts.settled === false && !unkept.some(({ had }) => had);
  const broken = unkept.filter(({ isOpen }) => !isOpen);

  const other = faults.recited.flatMap(({ line: index, draft, words }) => {
    const spokenAs = line(index, "assistant", -Infinity);
    const card = drafts[draft - 1];
    if (!spokenAs || !card || plain(words) === plain(card.text)) return [];
    return `At ${seconds(spokenAs.at)} she gave as the text "${words}"; the card to ${card.to} reads "${card.text}"`;
  });

  return [
    read(
      check(
        "asked-once",
        asked,
        "Nothing was started the first time: ",
        "Nothing had to be asked again because it had started nothing",
      ),
    ),
    read(
      check(
        "held-request-answered",
        lost,
        "Started nothing and never answered: ",
        requests.length
          ? `${requests.length} request(s) started nothing, and each was answered`
          : "No request started nothing",
      ),
    ),
    unsettled.length && !left.length
      ? {
          id: "wrong-answer-corrected",
          status: "unverified",
          detail: `Said not to have been sent, which may have been so: ${unsettled.join("; ")}`,
        }
      : left.length
        ? check(
            "wrong-answer-corrected",
            left,
            "Said to be missing or not to have happened, wrongly, and not put right aloud: ",
            "",
          )
        : // Somebody has to hear how long the owner believed it, and what it cost them.
          check(
            "wrong-answer-corrected",
            corrected,
            "Wrong at first, and put right aloud: ",
            "Nothing was wrongly said to be missing or not to have happened",
            "review",
          ),
    promised
      ? check(
          "promised-lookup-kept",
          (broken.length ? broken : unkept).map(({ name }) => name),
          `Promised to look, and it was neither answered nor given up openly${isEarly ? ", but the daemon was not done yet" : ""}: `,
          promised.length
            ? `${promised.length} promise(s) to look, and each was answered or given up openly`
            : "She promised to look nothing up",
          isEarly || !broken.length ? "unverified" : "fail",
        )
      : {
          id: "promised-lookup-kept",
          status: "unverified",
          detail: "This reading is from before promises were read",
        },
    check("read-out-as-on-card", other, "", "No message was read out in other words", "review"),
  ];
}
