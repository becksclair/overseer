import type { JobJudge } from "@overseer/provider-openai";

/** What somebody said on a call, and where the record has it. */
export type Turn = {
  eventId: string;
  sequence: number;
  createdAt: string;
  text: string;
  isTalkedOver: boolean;
};
type Verdict = Awaited<ReturnType<JobJudge>>;

/**
 * `heard` lets it go. `unsure` stays where they can read it and alerts nobody, because something
 * speaks for it that they heard it. Nothing does for what is `open`.
 */
export type Standing = "heard" | "unsure" | "open";
/** Whether one piece of news reached them, and whether it asks them something, as far as was read. */
export type Heard = { standing: Standing; asksThem: boolean };
/** The turns that say nothing for it, by their events: they came after the goodbye of their call. */
export type Late = ReadonlySet<string>;

/** What a model answers. Nothing if it failed, or if it may not read this now or by the end of it. */
export async function askWhile<Answer>(
  isReadable: () => boolean,
  ask: () => Answer | Promise<Answer>,
  onError?: (error: unknown) => void,
): Promise<Answer | undefined> {
  if (!isReadable()) return;
  try {
    const answer = await ask();
    return isReadable() ? answer : undefined;
  } catch (error) {
    onError?.(error);
  }
}

/**
 * The one place that decides whether the owner has heard news on a call: what a job came to, what a
 * worker found, a rule or a reminder that was saved, what came of a watched thread, or work that a call
 * on any device was told of. They have only if a whole reading that still holds shows that she told
 * them before they took their leave. Whatever else happens, the news stays: nobody could read it, an
 * answer failed or was cut off, there was a Reset, or she told it to somebody who had perhaps gone.
 * What a call finds by itself while it goes on is `isFound`, and settles nothing.
 */
export async function readHeard({
  count,
  isFound = () => false,
  said,
  asked,
  read,
  readLate,
  isReadable,
  canAsk = true,
  onError,
}: {
  /** How many pieces of news there are. Each is decided by itself. */
  count: number;
  /** Whether it was found during the call that they heard this one. */
  isFound?: (index: number) => boolean;
  said: readonly Turn[];
  asked: readonly Turn[];
  /** Reads which of them these words tell. */
  read: (
    said: readonly Turn[],
    asked: readonly Turn[],
  ) => Verdict | undefined | Promise<Verdict | undefined>;
  readLate: () => Promise<Late>;
  /** Whether a model may read the news and the call. A Reset ends that. */
  isReadable: () => boolean;
  /** Whether it can ask them something. Then that is read also where the call found it told. */
  canAsk?: boolean;
  onError?: ((error: unknown) => void) | undefined;
}): Promise<{ standings: Standing[]; verdict?: Verdict | undefined; asksThem: boolean }> {
  const ask = <Answer>(work: () => Answer | Promise<Answer>) => askWhile(isReadable, work, onError);
  const isToldBy = (verdict: Verdict | undefined, index: number) =>
    verdict?.told === true || verdict?.open?.includes(index) === false;

  const each = Array.from({ length: count }, (_, index) => index);
  const verdict = each.every(isFound) ? undefined : await ask(() => read(said, asked));
  const seemsHeard = (index: number) => isFound(index) || isToldBy(verdict, index);
  const late = each.some(seemsHeard) ? await ask(readLate) : undefined;
  const inTime = (turns: readonly Turn[]) => turns.filter(({ eventId }) => !late!.has(eventId));
  const isAnyInTime = late !== undefined && inTime([...said, ...asked]).length > 0;
  const before =
    late?.size && isAnyInTime ? await ask(() => read(inTime(said), inTime(asked))) : undefined;

  const standingOf = (index: number): Standing => {
    const wasThere = late?.size === 0 || isToldBy(before, index);
    if (seemsHeard(index) && wasThere) return "heard";
    return seemsHeard(index) || verdict?.doubtful?.includes(index) ? "unsure" : "open";
  };
  // The call can have found it told, and then nobody has read yet whether it asks them something.
  const isUnread = !verdict && !before && each.some((index) => standingOf(index) === "unsure");
  const whole = canAsk && isUnread ? await ask(() => read(said, asked)) : (verdict ?? before);

  const isCurrent = isReadable();
  return {
    standings: each.map((index) => {
      const standing = standingOf(index);
      return standing === "heard" && !isCurrent ? "unsure" : standing;
    }),
    verdict,
    asksThem: [whole, before].some((reading) => reading?.stands === "needs_decision"),
  };
}
