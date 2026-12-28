import { createHash } from "node:crypto";
import type { StandingInstruction } from "@overseer/protocol";
import { deleteReminderTool, changeReminderTool } from "./reminder-changes.ts";
import type { ReminderClock, ReminderDefinition } from "./reminders.ts";
import type { StandingInstructionStore } from "./standing-instructions.ts";
import type { T3ThreadWatcher } from "./t3-thread-watcher.ts";
import { stopWatchingT3ThreadTool, watchT3ThreadTool } from "./t3-watch-tools.ts";
import { saveReminderTool } from "./voice-reminders.ts";

/** Something that a tool has verifiably saved, changed or removed for the owner, or refused to. */
export type DoneThing =
  | { kind: "reminder"; did: "saved" | "changed" | "deleted"; reminder: ReminderDefinition }
  | { kind: "rule"; did: "saved" | "changed" | "deleted"; id: string; text: string }
  /**
   * `text` is the rule that stays as it is. A new one has none here: it can be what others wrote,
   * and this is told as Overseer's own word.
   */
  | { kind: "rule"; did: "refused"; id: string; text?: string }
  | { kind: "thread"; did: "watched" | "unwatched"; id: string; title?: string | undefined };

/** What became of a standing rule. */
export type RuleChange = Exclude<Extract<DoneThing, { kind: "rule" }>, { did: "refused" }>;

/** What a request has done so far. It may go on, as while a card of it waits for an answer. */
export type WorkDone = {
  sessionId: string;
  taskId: string;
  commandId: string;
  what: DoneThing;
  /** Whether the records still say so. The owner can have changed it since, as in the app. */
  stillHolds: () => boolean;
};

/** How many things a request in which a lasting wish was heard has saved, changed or removed. */
export type KeptForWish = {
  rules: number;
  reminders: number;
  /** Those of them that were changed or removed again since. */
  replaced: number;
};

type Records = {
  reminders: Pick<ReminderClock, "list">;
  rules: Pick<StandingInstructionStore, "list">;
  watcher: Pick<T3ThreadWatcher, "listWatches"> | undefined;
};

/** One for each thing, so that what becomes of it later replaces what was done to it before. */
export function doneKey({ what }: Pick<WorkDone, "what">) {
  const id = what.kind === "reminder" ? what.reminder.id : what.id;
  // Another program chooses the ID of a thread, and it can be as long as a whole key.
  return `done:${what.kind}:${createHash("sha256").update(id).digest("hex")}`;
}

const fields = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

const allReminders = ({ reminders }: Records): ReminderDefinition[] => {
  const { reminders: scheduled, pausedReminders } = reminders.list();
  return [...scheduled, ...pausedReminders];
};

type Change = "saved" | "changed" | "deleted";
const aboutReminder = (did: Change, reminder: ReminderDefinition | undefined) =>
  reminder && ({ kind: "reminder", did, reminder } as const);
const aboutRule = (did: Change, rule: StandingInstruction | undefined) =>
  rule && ({ kind: "rule", did, id: rule.id, text: rule.text } as const);

/** Reads a result that says with `field` whether anything was done. */
const ifDone =
  (field: string, done: (result: Record<string, unknown>) => DoneThing | undefined) =>
  (result: unknown) => {
    const said = fields(result);
    return said[field] === true ? done(said) : undefined;
  };

/** Whether the rule is still as this left it. */
export function ruleStillHolds(
  rules: Records["rules"],
  what: Extract<DoneThing, { kind: "rule" }>,
): boolean {
  if (what.did === "refused" && what.text === undefined) return true;
  const now = rules.list().find(({ id }) => id === what.id);
  return what.did === "deleted" ? !now : now?.text === what.text;
}

/** Whether the thing is still as this left it. */
export function stillHolds(records: Records, what: DoneThing): boolean {
  switch (what.kind) {
    case "reminder": {
      const now = allReminders(records).find(({ id }) => id === what.reminder.id);
      return what.did === "deleted" ? !now : Bun.deepEquals(now, what.reminder);
    }
    case "rule":
      return ruleStillHolds(records.rules, what);
    case "thread": {
      const watches = records.watcher?.listWatches() ?? [];
      return watches.some(({ threadId }) => threadId === what.id) === (what.did === "watched");
    }
  }
}

/** The voice hears of a refused rule only from the model that was refused, and it can say "saved". */
const orRefused =
  (
    stays: { id: string; text?: string } | undefined,
    read: (result: unknown) => DoneThing | undefined,
  ) =>
  (result: unknown): DoneThing | undefined =>
    fields(result).kind === "denied"
      ? stays && { kind: "rule", did: "refused", id: stays.id, text: stays.text }
      : read(result);

/**
 * Looks at a tool call before it runs, and returns what reads its result: what was done, or nothing
 * if it was refused or changed nothing. Only of a rule is the refusal told too. It goes by the
 * tool's own outcome and the records, never by what the model says of it. Tools that ask on a card
 * of their own are told with that card. Work that was only started, as a coding job, is listed as
 * open instead.
 */
export function watchForDone(
  records: Records,
  name: string,
  args: unknown,
): ((result: unknown) => DoneThing | undefined) | undefined {
  const { reminderId, dueAt, id, ...given } = fields(args);
  const threadId = typeof given.threadId === "string" ? given.threadId.trim() : "";
  const text = typeof given.text === "string" ? given.text.trim() : "";
  const reminderNow = () => allReminders(records).find((one) => one.id === reminderId);
  const ruleNow = () => records.rules.list().find((one) => one.id === id);
  const titleNow = () => {
    const watch = records.watcher?.listWatches().find((one) => one.threadId === threadId);
    return watch?.label ?? watch?.title;
  };

  switch (name) {
    case saveReminderTool.name:
      return ifDone("saved", ({ title }) =>
        aboutReminder(
          "saved",
          allReminders(records).find(
            (one) =>
              one.kind === "once" &&
              one.title === title &&
              Date.parse(one.dueAt ?? "") === Date.parse(String(dueAt)),
          ),
        ),
      );
    case changeReminderTool.name:
      return ifDone("changed", () => aboutReminder("changed", reminderNow()));
    case deleteReminderTool.name: {
      const before = reminderNow();
      return ifDone("deleted", () => aboutReminder("deleted", before));
    }
    case "add_standing_instruction":
      return orRefused(
        { id: crypto.randomUUID() },
        ifDone("saved", () =>
          aboutRule(
            "saved",
            records.rules.list().find((one) => one.text === text),
          ),
        ),
      );
    case "update_standing_instruction":
      return orRefused(
        ruleNow(),
        ifDone("saved", () => aboutRule("changed", ruleNow())),
      );
    case "delete_standing_instruction": {
      const before = ruleNow();
      return orRefused(
        before,
        ifDone("saved", () => aboutRule("deleted", before)),
      );
    }
    case watchT3ThreadTool.name: {
      const read = ifDone("isWatched", () => ({
        kind: "thread",
        did: "watched",
        id: threadId,
        title: titleNow(),
      }));
      return (result) => read(fields(result).data);
    }
    case stopWatchingT3ThreadTool.name: {
      const title = titleNow();
      return ifDone("stopped", () => ({ kind: "thread", did: "unwatched", id: threadId, title }));
    }
  }
}
