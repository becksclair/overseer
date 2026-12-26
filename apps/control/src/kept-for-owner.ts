import { withoutCredentials } from "./context-pointers.ts";
import type { PromiseJudge } from "@overseer/provider-openai";
import type { Ledger } from "./ledger.ts";
import { clockIn } from "./said-elsewhere.ts";

/**
 * What is saved for the owner and acted on later, each as one line. Who hears a correction has to
 * know what it can be about, but no credential in it.
 */
export function keptForOwner(ledger: Ledger, timeZone: string | undefined): string[] {
  const clock = clockIn(timeZone);
  return [
    ...ledger.standingInstructions.list().map(({ text }) => text),
    ...ledger.reminders
      .scheduled()
      .map(
        ({ title, dueAt, kind }) =>
          `Reminder: ${title}, ${kind === "recurring" ? "again and again, next " : ""}${clock.day(dueAt)}, ${clock.time(dueAt)}`,
      ),
    ...ledger.reminders.paused().map(({ title }) => `Reminder, paused: ${title}`),
  ].map(withoutCredentials);
}

/** The judge of what she promised, which is given no credential either. */
export const withoutCredentialsIn =
  (judge: PromiseJudge): PromiseJudge =>
  ({ said, reply, askedEarlier }, owner) =>
    judge(
      {
        said: withoutCredentials(said),
        reply: withoutCredentials(reply),
        askedEarlier: askedEarlier.map(withoutCredentials),
      },
      owner,
    );
