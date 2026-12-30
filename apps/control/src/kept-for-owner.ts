import { withoutCredentials } from "./context-pointers.ts";
import type { PromiseJudge, TurnClassifier } from "@overseer/provider-openai";
import { joinSources } from "@overseer/protocol";
import { ThreadObjectives } from "./objective-access.ts";
import type { Ledger } from "./ledger.ts";
import { clockIn } from "./owner-clock.ts";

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

/** What can outlive a request on the owner's call. Use the same tracked view as a closer look. */
export function savedOnCall(
  ledger: Ledger,
  sessionId: string,
  timeZone: string | undefined,
  withObjectives: boolean,
) {
  const lines = keptForOwner(ledger, timeZone);
  const clock = clockIn(timeZone);
  const routines = ledger.reminders.foregroundRoutines();
  for (const routine of routines.entries)
    lines.push(
      routine.state === "active"
        ? `Routine, next run ${clock.full(routine.nextDueAt)}`
        : "Routine, paused",
    );
  if (routines.hasMore) lines.push("Other routines not shown");
  const thread = new ThreadObjectives(ledger, { sessionId, lane: "work" });
  // Ending an objective withdraws permission. An earlier order can still owe a receipt.
  const pending = new Set(
    withObjectives ? ledger.objectives.purchases.outstanding().map(({ id }) => id) : [],
  );
  const open = new Set(
    withObjectives ? ledger.objectives.list({ isOpen: true }).map(({ id }) => id) : [],
  );
  const searches = [...new Set([...open, ...pending])].flatMap((id) => thread.read(id) ?? []);
  for (const { objective } of searches) {
    const { id, title, goal, limits, state, nextWakeAt } = objective;
    if (pending.has(id) && !objective.isUnconfirmed)
      lines.push(
        withoutCredentials(
          "Checking an earlier order, outcome unknown: " + JSON.stringify({ title, state }),
        ),
      );
    if (!open.has(id)) continue;
    lines.push(
      withoutCredentials(
        "Ongoing objective " +
          JSON.stringify({
            title,
            goal,
            limits: limits.map(({ text }) => text),
            state,
            nextLook: nextWakeAt && clock.full(nextWakeAt),
          }),
      ),
    );
  }
  return {
    lines,
    sources: joinSources(searches.map(({ sources }) => sources)),
    pieces: searches.flatMap(
      ({ objective: { id } }) => ledger.contextPointers.getByRef(id, "objective", id) ?? [],
    ),
  };
}

/** The judge of what she promised, which is given no credential either. */
export const withoutCredentialsIn =
  (judge: PromiseJudge): PromiseJudge =>
  ({ said, reply, askedEarlier, done, ...rest }, owner) =>
    judge(
      {
        ...rest,
        said: withoutCredentials(said),
        reply: withoutCredentials(reply),
        askedEarlier: askedEarlier.map(withoutCredentials),
        ...(done && { done: done.map(withoutCredentials) }),
      },
      owner,
    );

/** The judge of the turns, which finds none in how the requests stand. */
export const withoutCredentialsListed =
  (classify: TurnClassifier): TurnClassifier =>
  ({ standing, ...turn }, owner) =>
    classify({ ...turn, ...(standing && { standing: withoutCredentials(standing) }) }, owner);
