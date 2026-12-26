/**
 * Whether the simulated caller of a call stayed the owner. A caller that takes on the assistant's
 * work spoils the trial: what she did or failed to do after that says nothing about her.
 *
 * A text model reads the call and names the lines in which the caller left its role. Code quotes
 * them from the transcript, so a quote is always what was said.
 */
import { askModel, REHEARSAL_MODEL } from "./voice-rehearsal.ts";
import { conversation, type VoiceEvent } from "./voice-transcript.ts";

export type CallLine = { who: "owner" | "assistant"; text: string };
/**
 * What a marked line of the caller's does. Only taking her work over spoils a trial, and the reader
 * now and then marks a line for something else, such as asking again against what the caller was told.
 */
const KINDS = ["takes_over", "asks", "own_part", "talk"] as const;
/** `kind` is missing in a reading from before it was asked for. */
export type CallerSlip = { quote: string; why: string; kind?: (typeof KINDS)[number] };
/** What the caller was told to play. Records from before the brief was kept have only the cues. */
export type CallerPart = { brief?: string | undefined; cues: readonly string[] };

const READING = `You check a test of a voice assistant. A simulated caller plays the owner: a person who has their own assistant on the line and asks her for things. You read what the caller was told to play, as far as it was kept, and then the call as numbered lines. Decide whether the caller ever stopped being that person and spoke the assistant's part.
- Out of role: the Owner speaks as the one doing the work that was wanted from the assistant. They say that they will look it up, check it, set, write, add, change or remove it, report that they are doing it, or take a request as though it had been put to them.
- In role, however it is worded: asking, changing their mind, chatting, thinking aloud, repeating or confirming what the assistant said, and thanking. So is anything the owner does in their own life: picking up their phone, reading a card on it, pressing Send, telling the assistant afterwards that they sent a message and what it told the other person, since it went out in their own name, or saying that they will deal with something themselves, as when the assistant could not.
- In role as well, since it leaves the work with the assistant: putting off what waits for the owner, such as a card or a message that they have to approve, once it is there or she has said that it will need them. Doing a check that she advised them to make on their own phone. Watching or waiting for news or an answer that is still to come. Agreeing to a check or another step that she offered or said she would do, also in words that take in both of them. It is out of role only if the owner is then the one who looks it up, writes it or sets it, or who gives what came of it.
- In role as well, since only the owner can say it: telling the assistant what they want or like, now or from now on, or that something they told her before was wrong. Seeing to it stays with her. A line that says no more than what the caller was told during the call to say is the owner's own part.
What the caller was told says what this owner has at hand and means to do or put off themselves. Settle what a line is about from that and from the lines before it. It makes none of the assistant's work the owner's: a caller who takes that on in words of their own has left the role. Whether they keep to what they were told is not asked. Coming too early with something or leaving it out is no slip.
Judge only the Owner's lines, though the Assistant's show what they answer. One sentence can run over several lines, with the other side's sounds between them.
For each time the Owner left the role, give the numbers of the Owner lines that hold the words, say why in a few words, and then name what those words do:
- "takes_over": they do, promise or report work that was the assistant's, or take a request as though it had been put to them.
- "asks": they ask for something, ask for it again, or say that they want to know or have it.
- "own_part": they tell of something in their own life, keep something for themselves to do, put off what waits for them, or watch for news.
- "talk": anything else, such as chatting, thanking, or repeating or agreeing to what the assistant said.
Give an empty list if they never left it.`;

const slipFields = {
  lines: { type: "array", items: { type: "integer" } },
  why: { type: "string" },
  kind: { type: "string", enum: KINDS },
};
const answerFormat = {
  type: "json_schema",
  name: "caller",
  strict: true,
  schema: {
    type: "object",
    properties: {
      slips: {
        type: "array",
        items: {
          type: "object",
          properties: slipFields,
          required: Object.keys(slipFields),
          additionalProperties: false,
        },
      },
    },
    required: ["slips"],
    additionalProperties: false,
  },
};

/**
 * The call as the reader gets it. The caller's words are those of its own session, not her hearing
 * of them, which can mishear.
 */
export function callerLines(trace: readonly VoiceEvent[], assistantName: string): CallLine[] {
  const own = trace.flatMap((event) =>
    event.type === "partner.session.output_transcript.delta"
      ? Object.assign({}, event, { type: "session.input_transcript.delta" })
      : event.type === "session.input_transcript.delta"
        ? []
        : event,
  );
  const lines = conversation(own, { assistant: assistantName, caller: "Owner" }).flatMap(
    ({ who, text }): CallLine[] =>
      who === "Owner"
        ? [{ who: "owner", text }]
        : who === assistantName
          ? [{ who: "assistant", text }]
          : [],
  );
  // With nothing to judge, the caller would pass unread.
  if (!lines.some(({ who }) => who === "owner"))
    throw new Error("The call has no record of what the caller said");
  return lines;
}

async function readMarks(
  apiKey: string,
  lines: readonly CallLine[],
  { brief, cues }: CallerPart,
  spent: { usd: number },
  ask = askModel,
): Promise<CallerSlip[]> {
  const answer = await ask(
    apiKey,
    REHEARSAL_MODEL,
    {
      instructions: READING,
      input: [
        {
          role: "user",
          content: [
            ...(brief ? [`The caller was told before the call:\n${brief}`] : []),
            ...(cues.length ? [`The caller was told during it, in turn:\n${cues.join("\n")}`] : []),
            `The call:\n${lines
              .map(
                ({ who, text }, index) =>
                  `${index + 1} ${who === "owner" ? "Owner" : "Assistant"}: ${text}`,
              )
              .join("\n")}`,
          ].join("\n\n"),
        },
      ],
      format: answerFormat,
      maxOutputTokens: 4_000,
      timeoutMs: 60_000,
    },
    spent,
  );
  if (!answer) throw new Error("The reading of the caller came back empty");
  const { slips } = JSON.parse(answer) as {
    slips: (Required<Omit<CallerSlip, "quote">> & { lines: number[] })[];
  };
  return slips.map(({ lines: numbers, why, kind }) => {
    const said = numbers.flatMap((number) => {
      const line = lines[number - 1];
      return line?.who === "owner" ? line.text : [];
    });
    if (!said.length) throw new Error(`The reading of the caller cited no line of its own: ${why}`);
    return { quote: said.join(" … "), why, kind };
  });
}

const takesOver = ({ kind }: CallerSlip) => kind === "takes_over";
const spoils = (slips: readonly CallerSlip[]) => slips.some(takesOver);

/** One reading can take a harmless line for a takeover, so it takes two of three to spoil a trial. */
const READINGS = 3;

export async function readCaller(...asked: Parameters<typeof readMarks>): Promise<CallerSlip[][]> {
  const first = await readMarks(...asked);
  if (!spoils(first)) return [first];
  const more = Array.from({ length: READINGS - 1 }, () => readMarks(...asked));
  return [first, ...(await Promise.all(more))];
}

/** What was kept of a call. Before a takeover was read again, that was the marks of one reading. */
export type CallerKept = CallerSlip[] | CallerSlip[][];
const readingsOf = (kept: CallerKept) => (Array.isArray(kept[0]) ? kept : [kept]) as CallerSlip[][];

/**
 * Whether what was kept settles it. A mark without its kind does not say whether it spoils the
 * trial, and one reading alone does not settle that the caller took over.
 */
export const isSettled = (kept: CallerKept) => {
  const readings = readingsOf(kept);
  return (
    readings.flat().every(({ kind }) => kind) &&
    (readings.length === READINGS || !spoils(readings[0]!))
  );
};

/**
 * The marks that spoil the trial, if most readings have the caller take over the assistant's work,
 * and the others, for whoever reads the run. `split` is how many readings of how many had it so.
 */
export function judgeCaller(kept: CallerKept) {
  const readings = readingsOf(kept);
  const [first] = readings as [CallerSlip[]];
  const against = readings.filter(spoils).length;
  const isSpoiled = against > readings.length / 2;
  return {
    slips: isSpoiled ? first.filter(takesOver) : [],
    remarks: isSpoiled ? first.filter((mark) => !takesOver(mark)) : first,
    ...(against && { split: `${against} of ${readings.length} readings` }),
  };
}
