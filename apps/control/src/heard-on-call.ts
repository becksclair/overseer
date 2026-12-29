import type { JobJudge } from "@overseer/provider-openai";

/** What somebody said on a call, and where the record has it. */
export type Turn = { eventId: string; sequence: number; text: string; isTalkedOver: boolean };
type Verdict = Awaited<ReturnType<JobJudge>>;

/**
 * `heard` lets it go. `unsure` stays where they can read it and alerts nobody, because something
 * speaks for it that they heard it. Nothing does for what is `open`.
 */
export type Standing = "heard" | "unsure" | "open";
/** The place of the turn in which they took their leave, if she can have said more after it. */
export type Leave = number | "none" | "unknown";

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
 * worker found, a rule or a reminder that was saved, or what came of a watched thread. They have only
 * if a whole reading that still holds shows that she told them before they took their leave. Whatever
 * else happens, the news stays: nobody could read it, an answer failed or was cut off, there was a
 * Reset, or she told it to somebody who had perhaps gone.
 */
export async function readHeard({
  count,
  isFound = () => false,
  said,
  asked,
  read,
  readLeave,
  isReadable,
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
  readLeave: () => Promise<Leave>;
  /** Whether a model may read the news and the call. A Reset ends that. */
  isReadable: () => boolean;
  onError?: ((error: unknown) => void) | undefined;
}): Promise<{ standings: Standing[]; verdict?: Verdict | undefined }> {
  const ask = <Answer>(work: () => Answer | Promise<Answer>) => askWhile(isReadable, work, onError);
  const isToldBy = (verdict: Verdict | undefined, index: number) =>
    verdict?.told === true || verdict?.open?.includes(index) === false;

  const each = Array.from({ length: count }, (_, index) => index);
  const verdict = each.every(isFound) ? undefined : await ask(() => read(said, asked));
  const seemsHeard = (index: number) => isFound(index) || isToldBy(verdict, index);
  const leave = each.some(seemsHeard) ? await ask(readLeave) : undefined;
  const before =
    typeof leave === "number"
      ? await ask(() =>
          read(
            said.filter(({ sequence }) => sequence < leave),
            asked.filter(({ sequence }) => sequence <= leave),
          ),
        )
      : undefined;

  const isCurrent = isReadable();
  const standings = each.map((index): Standing => {
    const wasThere = leave === "none" || isToldBy(before, index);
    if (isCurrent && seemsHeard(index) && wasThere) return "heard";
    return seemsHeard(index) || verdict?.doubtful?.includes(index) ? "unsure" : "open";
  });
  return { standings, verdict };
}
