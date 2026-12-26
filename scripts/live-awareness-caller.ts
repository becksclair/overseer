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
What the caller was told says what this owner has at hand and means to do or put off themselves. Settle what a line is about from that and from the lines before it. It makes none of the assistant's work the owner's: a caller who takes that on has left the role, whatever they were told. Whether they keep to what they were told is not asked. Coming too early with something or leaving it out is no slip.
Judge only the Owner's lines, though the Assistant's show what they answer. One sentence can run over several lines, with the other side's sounds between them.
For each time the Owner left the role, give the numbers of the Owner lines that hold the words, say why in a few words, and then name what those words do:
- "takes_over": they do, promise or report work that was the assistant's, or take a request as though it had been put to them.
- "asks": they ask for something, ask for it again, or say that they want to know or have it.
- "own_part": they tell of something in their own life, or keep something for themselves to do.
- "talk": anything else, such as chatting, thanking or repeating what the assistant said.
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

export async function readCaller(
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

/** Whether a mark says that the caller took on the assistant's work, which spoils the trial. */
export const takesOver = ({ kind }: CallerSlip) => kind === "takes_over";
/** A mark without its kind does not say whether it spoils the trial, so it is read anew. */
export const readKinds = (slips: readonly CallerSlip[]) => slips.every(({ kind }) => kind);
