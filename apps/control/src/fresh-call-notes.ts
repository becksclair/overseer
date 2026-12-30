import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { note } from "./diagnostic-note.ts";
import { untilAborted } from "./live-context-briefing.ts";
import { type ObjectiveBrain, runUnattended, UNATTENDED_TIME_MS } from "./objective-runner.ts";

/** A call that the owner asked for earlier and that goes out now, when nobody is there to look. */
export type LaterCall = Readonly<{
  now: string;
  /** When the notes were written. */
  notedAt: string;
  place: string;
  goal: string;
  notes: string;
  /** What the place and the owner have said since. The call has both beside its notes. */
  since: { place?: string | undefined; owner: readonly string[] };
}>;

const WRITE = "write_call_notes";
const written = z.strictObject({
  notes: z.string().trim().min(1).describe("The notes as they stand now, without `since`."),
  isAllCurrent: z
    .boolean()
    .describe(
      "False if something that the call can turn on could not be read, so an older note on it still stands.",
    ),
});
export type FreshCallNotes = z.output<typeof written>;

const instructions = `A call that the owner asked for earlier goes out in a moment. Whoever makes it knows only what the notes say, and those can be out of date. Look now, all at once, at what the call can turn on and may have changed since they were written: the calendar on every day that would do, and new mail or messages about this matter.
Then finish with ${WRITE}, in the language of the notes. What you found takes the place of what it changes, and the rest stays as it was. The caller takes them for her own knowledge, so say when the owner is busy or free, but not with what: the place could get to hear it. Nobody can answer you now. If nothing can be read, stop without writing.`;

/** Brings the notes of a call up to date. Undefined if nothing could be read, so they stay as they are. */
export async function freshCallNotes(options: {
  brain: ObjectiveBrain;
  reads: (runId: string, signal: AbortSignal) => OperatorToolBinding;
  signal: AbortSignal;
  call: LaterCall;
  rules: () => string | undefined;
}): Promise<FreshCallNotes | undefined> {
  const { brain, call, rules } = options;
  const runId = `call-notes-${crypto.randomUUID()}`;
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(UNATTENDED_TIME_MS)]);
  const reads = options.reads(runId, signal);
  let fresh: FreshCallNotes | undefined;
  await untilAborted(
    runUnattended({
      ...brain,
      runId,
      signal,
      rules,
      instructions,
      background: call,
      sources: [],
      text: "Bring the notes of this call up to date.",
      tools: {
        tools: [
          ...reads.tools,
          {
            name: WRITE,
            description: "Finish with the notes that the call goes out with.",
            inputSchema: written,
            validateRawArguments: true,
          },
        ],
        async invoke(name, args, context) {
          if (signal.aborted || fresh) return { kind: "denied", reason: "The look has ended" };
          if (name !== WRITE) return reads.invoke(name, args, context);
          fresh = written.parse(args);
          return { saved: true };
        },
      },
    }),
    signal,
  ).catch((error: unknown) => {
    // Notes that were accepted are final even if the stream breaks on its way out.
    if (!fresh) throw error;
  });
  note("call_notes.looked", { runId, isFresh: !!fresh, isAllCurrent: fresh?.isAllCurrent });
  return fresh;
}
