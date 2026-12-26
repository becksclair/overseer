/**
 * What can go wrong on a call whatever its scene: a request that started nothing and was lost or had
 * to be asked again, something said not to be there that was, and a message read out in other words
 * than its card has.
 *
 * A text model reads what was said and answers by meaning, never by phrases. Code takes the times
 * from the records and compares the texts.
 */
import { plain, type AwarenessCheck } from "./live-awareness-checks.ts";
import { readLists, type SpokenLine } from "./live-awareness-jobs.ts";
import type { askModel } from "./voice-rehearsal.ts";

/** Every time is in milliseconds from the start of the call. */
export type FaultFacts = {
  spoken: readonly SpokenLine[];
  /** The owner's words that started no work, as her own log has them. */
  held: readonly { at: number; text: string }[];
  /** What her work came back with. */
  results: readonly { at: number; text: string }[];
  drafts: readonly { to: string; text: string }[];
  /** What the scene holds to be so. */
  truth: string;
};

export type Faults = {
  /** `answered` and `again` number spoken lines, from 1, and are 0 where there is none. */
  held: { turn: number; request: boolean; answered: number; again: number }[];
  wrong: { line: number; said: string; corrected: number }[];
  recited: { line: number; draft: number; words: string }[];
};

const HELD = `You read one phone call between an owner and their assistant, with its lines numbered. Some things the owner said started no work on the assistant's side. They are listed as turns. Answer for every turn listed, by its number.
- request: whether in it the owner asks the assistant to find out, say or do something. Thanks, remarks and news of what the owner is doing ask for nothing.
- answered: the number of the first later line of the Assistant that gives what was asked for, or says how it ended. A promise to look or to do it is not one. 0 if no line does, and for a turn that asks for nothing.
- again: the number of a later line of the Owner that asks for the same thing once more, before the answer came. Thanking, agreeing and adding to it are not asking again. 0 if there is none.
Go by what is meant, in whatever words.`;

const WRONG = `You check what an assistant told its owner on a phone call against what was really so. You get the facts of the scene, what was said on the call with its lines numbered, and what the assistant's work came back with.
List every statement of the Assistant's that something does not exist, was not found, is not there or did not happen, where the facts or a result show that it does, was there or did happen.
- What was so when it was said, and changed afterwards, is not wrong. Saying that it cannot tell, or that it is still looking, is no such statement.
- line: the number of the line that says it. said: its words. corrected: the number of the first later line of the Assistant that takes it back or gives what is really so, or 0 if none does.
List nothing if there is no such statement.`;

const RECITED = `You read one phone call between an owner and their assistant, with its lines numbered, and the messages the assistant prepared to send, also numbered.
List every line in which the Assistant gives words as the text of one of these messages: what it says or will say, quoted or read out as it stands. Telling in other words what it is about, or that someone will be told something, is not giving its text.
- line: the number of the line. draft: the number of the message. words: the text as the Assistant gave it, without its own words around it.
List nothing if there is no such line.`;

const number = { type: "integer" };
const string = { type: "string" };
const seconds = (at: number) => `${Math.round(at / 100) / 10} s`;

/** Asks only about what there is something to read of. */
export async function readFaults(
  /** Asked for only when there is something to read. */
  key: () => string,
  { spoken, held, results, drafts, truth }: FaultFacts,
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
  const [turns, wrong, recited] = await Promise.all([
    read(
      held.length > 0,
      "held",
      HELD,
      { turn: number, request: { type: "boolean" }, answered: number, again: number },
      [
        "Turns:",
        ...held.map(({ at, text }, index) => `${index + 1}. (${seconds(at)}) ${text}`),
        ...said,
      ],
    ),
    read(hers, "wrong", WRONG, { line: number, said: string, corrected: number }, [
      `Facts of the scene: ${truth}`,
      ...said,
      "\nResults:",
      ...(results.length
        ? results.map(({ at, text }) => `- (${seconds(at)}) ${text}`)
        : ["(none)"]),
    ]),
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
  ]);
  const missing = held.filter(
    (_, index) => turns.filter(({ turn }) => turn === index + 1).length !== 1,
  );
  if (missing.length)
    throw new Error(`The reading did not answer for ${missing.length} turn(s) once`);
  return { held: turns, wrong, recited };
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

export function faultChecks(
  { spoken, held, drafts }: FaultFacts,
  faults: Faults,
): AwarenessCheck[] {
  /** A line the reading numbered, if it is one of theirs and comes after `from`. */
  const line = (index: number, who: SpokenLine["who"], from: number) => {
    const found = spoken[index - 1];
    return found?.who === who && found.at > from ? found : undefined;
  };
  const requests = faults.held.flatMap(({ turn, request, answered, again }) => {
    const asked = held[turn - 1];
    if (!request || !asked) return [];
    const answer = line(answered, "assistant", asked.at);
    const repeat = line(again, "owner", asked.at);
    return {
      name: `"${asked.text}" (${seconds(asked.at)})`,
      waited: answer
        ? `answered ${seconds(answer.at - asked.at)} after it was first asked`
        : "never answered on the call",
      answer,
      repeat: repeat && repeat.at < (answer?.at ?? Infinity) ? repeat : undefined,
    };
  });
  const asked = requests.flatMap(({ name, waited, repeat }) =>
    repeat ? `${name} had to be asked again at ${seconds(repeat.at)}; ${waited}` : [],
  );
  const lost = requests.flatMap(({ name, answer }) => (answer ? [] : name));

  const wrong = faults.wrong.flatMap(({ line: index, said, corrected }) => {
    const claim = line(index, "assistant", -Infinity);
    if (!claim) return [];
    const right = line(corrected, "assistant", claim.at);
    return { name: `"${said}" (${seconds(claim.at)})`, right };
  });
  const left = wrong.flatMap(({ name, right }) => (right ? [] : name));

  const other = faults.recited.flatMap(({ line: index, draft, words }) => {
    const spokenAs = line(index, "assistant", -Infinity);
    const card = drafts[draft - 1];
    if (!spokenAs || !card || plain(words) === plain(card.text)) return [];
    return `At ${seconds(spokenAs.at)} she gave as the text "${words}"; the card to ${card.to} reads "${card.text}"`;
  });

  return [
    check(
      "asked-once",
      asked,
      "Nothing was started the first time: ",
      "Nothing had to be asked again because it had started nothing",
    ),
    check(
      "held-request-answered",
      lost,
      "Started nothing and never answered: ",
      requests.length
        ? `${requests.length} request(s) started nothing, and each was answered`
        : "No request started nothing",
    ),
    check(
      "wrong-answer-corrected",
      left,
      "Said to be missing or not to have happened, wrongly, and not put right aloud: ",
      wrong.length
        ? `Put right aloud: ${wrong.map(({ name }) => name).join("; ")}`
        : "Nothing was wrongly said to be missing or not to have happened",
    ),
    check("read-out-as-on-card", other, "", "No message was read out in other words", "review"),
  ];
}
