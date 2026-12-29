import { beforeEach, describe, expect, test } from "bun:test";
import {
  cardItemKey,
  inboxRowOf,
  PhoneInboxItemSchema,
  type PhoneInboxItem,
  PHONE_INBOX_SUMMARY_MAX,
} from "@overseer/protocol";
import { InboxRows } from "./inbox-rows.ts";
import { saveJobItem, saveJobPages } from "./job-items.ts";
import { linkWork } from "./main-conversation.ts";
import { PhoneInboxDelivery } from "./phone-inbox-delivery.ts";
import type { Work } from "./request-work.ts";
import { noteGone, noteMade, noteWork } from "./requests.ts";
import { clock, onCleanup, SESSION, useRequests, world } from "./requests-fixture.ts";
import { closeCodingQuestions, saveCodingEnd, saveCodingQuestion } from "./worker-jobs.ts";

useRequests();
beforeEach(() => void clock(0));

const NOW = "**As it is now**";

function inbox() {
  const made = world();
  const { ledger } = made;
  const { phoneErrands } = ledger;
  const rows = new InboxRows({ ledger, timeZone: () => "Europe/Madrid" });

  type Saved = Partial<Parameters<typeof saveJobItem>[1]>;
  /** What came of a task, as its answer in the conversation or as what a helper of it found. */
  const save = ({ id }: Work, part: string, text: string, more: Saved = {}) =>
    saveJobItem(phoneErrands, {
      sessionId: SESSION,
      dedupeKey: `job:${id}:${part}`,
      title: "Look at the charger",
      status: "finished",
      text,
      ...more,
    });
  const settle = (item: PhoneInboxItem, state: "read" | "acted" = "read") =>
    phoneErrands.markInboxItemReviewed(item.itemId, state)!;
  const items = () => phoneErrands.getInboxSnapshot().items;
  const all = (mayShow = true) => rows.of(items(), () => mayShow);
  return {
    ...made,
    rows,
    save,
    settle,
    items,
    all,
    shown: (mayShow?: boolean) => all(mayShow).map(({ row }) => row),
    newest: () => rows.newest(items()).map(({ summary }) => summary),
  };
}

describe("the inbox", () => {
  test("shows all that came of one request in one row, with the newest on top", () => {
    const { ask, save, shown } = inbox();
    const task = ask();
    save(task, "17", "The charger is in the red bag.");
    clock(20);
    save(task, "workers", "It is in the shed after all.", { title: "And look in the shed" });
    const [row, ...others] = shown();
    expect(others).toEqual([]);
    expect(row).toMatchObject({
      title: "Look at the charger",
      createdAt: "2027-05-03T12:20:00.000Z",
      state: "unread",
      summary: [
        "It is in the shed after all.",
        "**Monday, 3 May 2027 at 14:00**",
        "The charger is in the red bag.",
      ].join("\n\n"),
    });
  });

  test("keeps the results of two requests apart", () => {
    const { ask, save, shown, items } = inbox();
    save(ask(), "17", "The charger is in the red bag.");
    save(ask(), "18", "The train leaves at 9:40.");
    expect(shown()).toEqual(items());
  });

  test("shows something that is said twice only once", () => {
    const { ask, save, all } = inbox();
    const task = ask();
    save(task, "workers", "The charger is in the red bag.\n\nI looked in the shed as well.");
    clock(1);
    save(task, "17", "I looked in the shed as well.\n\nThe charger is in the red bag.\n\nShall I?");
    const [{ row, items }] = all() as [ReturnType<typeof all>[number]];
    expect(row.summary).toBe(
      "I looked in the shed as well.\n\nThe charger is in the red bag.\n\nShall I?",
    );
    expect(items).toHaveLength(2);
  });

  test("puts what is unread on top of what was read, even if that is newer", () => {
    const { ask, save, settle, shown } = inbox();
    const task = ask();
    save(task, "17", "The charger is in the red bag.");
    clock(20);
    settle(save(task, "workers", "It is in the shed after all."));
    const [row] = shown();
    expect(row!.state).toBe("unread");
    expect(row!.summary).toStartWith(
      "The charger is in the red bag.\n\n**Monday, 3 May 2027 at 14:20",
    );
    expect(row!.summary).toEndWith("It is in the shed after all.");
  });

  test("shows a reminder as it is now, and not as it was when she told of it", () => {
    const { ask, save, remind, ledger, shown } = inbox();
    const task = ask();
    const reminder = remind(task);
    save(task, "17", "I will remind you on Saturday at seven.");
    expect(shown()[0]!.summary).toBe(
      [
        NOW,
        "Your reminder “Water the basil” is set for Saturday, 3 January 2099 at 18:00 (UTC).",
        "**Monday, 3 May 2027 at 14:00**",
        "I will remind you on Saturday at seven.",
      ].join("\n\n"),
    );

    ledger.reminders.update(
      reminder.id,
      { revision: 1, dueAt: Date.parse("2099-01-03T17:30:00Z") },
      Date.now(),
    );
    expect(shown()[0]!.summary).toContain("at 17:30 (UTC).");
    expect(shown()[0]!.summary).not.toContain("18:00");
  });

  test("tells what a request has left only to whoever may see all of it", () => {
    const { ask, save, remind, shown, items } = inbox();
    const task = ask();
    remind(task);
    save(task, "17", "Done.");
    expect(shown(false)).toEqual(items());
  });

  test("tells what became of something that is not there any more", () => {
    const { ask, save, remind, ledger, database, shown } = inbox();
    const task = ask();
    const [reminder, dropped] = [remind(task), remind(task, "voice")];
    const change = { action: "add", text: "Use metric." } as const;
    const { id, revision } = ledger.standingInstructions.change(change, "owner").instructions[0]!;
    noteMade(database, task, { kind: "rule", id });
    const draft = { kind: "draft", plugin: "work-mail", id: "1" } as const;
    const message = {
      kind: "message",
      app: "WhatsApp",
      sender: null,
      recipient: { name: "Alex", number: null },
      text: "See you at nine.\nBring the charger.",
      attachments: [],
      hiddenCharacters: false,
    } as const;
    noteMade(database, task, { ...draft, message: message as never });
    save(task, "17", "Done.");
    const now = () => {
      const [head, ...parts] = shown()[0]!.summary.split("\n\n");
      expect([head, ...parts.slice(-2)]).toEqual([NOW, "**Monday, 3 May 2027 at 14:00**", "Done."]);
      return parts.slice(0, -2);
    };
    expect(now().slice(2)).toEqual([
      "Your standing instructions now say: “Use metric.”",
      "A draft to Alex is saved in work mail. It has not been sent.",
      "> See you at nine.\n> Bring the charger.",
    ]);

    ledger.reminders.cancel(dropped.id, Date.now());
    const due = Date.parse("2099-01-03T18:00:00Z");
    expect(ledger.reminders.fireDue(due, due - 1)).toHaveLength(1);
    ledger.standingInstructions.change({ action: "delete", id, revision }, "owner");
    noteGone(database, draft);
    expect(now()).toEqual([
      "Your reminder “Water the basil” went off on Saturday, 3 January 2099 at 19:00.",
      "Your reminder “Water the basil” is no longer set.",
      "A standing instruction that came of this no longer applies.",
      "The draft to Alex in work mail is no longer there.",
      "> See you at nine.\n> Bring the charger.",
    ]);
    expect(reminder.id).not.toBe(dropped.id);
  });

  test("leaves a card that waits for the owner in a row of its own until it is over", () => {
    const { ask, save, settle, shown, all } = inbox();
    const task = ask();
    save(task, "17", "I have written to Alex.");
    clock(5);
    const key = cardItemKey({ taskId: "", cardId: "asked-owner:1" }).slice("job::".length);
    const card = save(task, key, "Which of the two?", { status: "needs_decision" });
    expect(shown().map(({ summary }) => summary)).toEqual([
      "Which of the two?",
      "I have written to Alex.",
    ]);

    settle(card, "acted");
    const [{ row, items }, ...others] = all() as [ReturnType<typeof all>[number]];
    expect(others).toEqual([]);
    expect(row.summary).toBe("I have written to Alex.");
    expect(items.map(({ itemId }) => itemId)).toContain(card.itemId);
  });

  test("does the same with a question of a coding job", () => {
    const { ask, code, ledger, database, finish, shown } = inbox();
    const task = ask();
    const { id } = code("codes", task);
    finish(task, "I passed it on");
    const job = database
      .query<Parameters<typeof saveCodingEnd>[1], []>("SELECT * FROM coding_worker_jobs")
      .get()!;
    saveCodingEnd(ledger, job, { status: "failed", latest: "The build broke.", runId: "1" });
    clock(5);
    saveCodingQuestion(ledger, job, { requestId: "color", prompt: "Which color?" });
    expect(shown().map(({ job: status }) => status)).toEqual([
      { status: "needs_decision" },
      { status: "failed" },
    ]);
    closeCodingQuestions(ledger, id);
    clock(9);
    saveCodingEnd(ledger, job, { status: "completed", latest: "It is blue now.", runId: "2" });
    const [row, ...others] = shown();
    expect(others).toEqual([]);
    expect(row!.job).toEqual({ status: "finished" });
    expect(row!.summary).toContain("It is blue now.");
    expect(row!.summary).toContain("The build broke.");
    expect(row!.summary).not.toContain("Which color?");
  });

  test("cuts nothing off a text that is long", () => {
    const { ask, save, ledger, shown, items } = inbox();
    const task = ask();
    const long = "a word ".repeat(PHONE_INBOX_SUMMARY_MAX / 10);
    save(task, "17", `${long}first`);
    clock(1);
    save(task, "18", `${long}second`);
    clock(2);
    save(task, "19", "And that is all.");
    // Two of them have no room in one row.
    expect(shown().map(({ summary }) => summary.slice(-6))).toEqual(["second", " first"]);
    expect(shown()[0]!.summary).toStartWith("And that is all.");

    // What is too long for one item keeps its pages.
    const other = ask();
    saveJobPages(ledger.phoneErrands, {
      sessionId: SESSION,
      dedupeKey: `job:${other.id}:workers`,
      title: "A long list",
      text: long.repeat(2),
    });
    save(other, "20", "I have a long list for you.");
    const pages = items().filter(({ title }) => title.endsWith("A long list"));
    expect(pages).toHaveLength(2);
    expect(shown()).toEqual(expect.arrayContaining(pages));
  });

  test("puts together nothing whose work was for more than one request", () => {
    const { ask, code, database, ledger, shown, items } = inbox();
    const task = ask();
    const job = code("codes", task);
    for (const [run, text] of ["The build broke.", "It is blue now."].entries())
      saveJobItem(ledger.phoneErrands, {
        sessionId: SESSION,
        dedupeKey: `coding:${job.id}:${run}`,
        title: "Paint it",
        text,
      });
    expect(shown()).toHaveLength(1);
    const thread = { sessionId: SESSION, kind: "t3_thread", refId: `thread-${job.id}` } as const;
    linkWork(database, thread, [ask().id]);
    noteWork(database, job);
    expect(shown()).toEqual(items());
  });

  test("alerts with the newest result of a request only", () => {
    const { ask, save, newest, rows, requests } = inbox();
    const [task, other] = [ask(), ask()];
    save(task, "17", "The charger is in the red bag.");
    save(other, "18", "The train leaves at 9:40.");
    clock(20);
    save(task, "workers", "It is in the shed after all.");
    clock(25);
    // One that alerts nobody does not take its place.
    save(task, "19", "Good luck!", { priority: "normal" });
    expect(newest().toSorted()).toEqual([
      "It is in the shed after all.",
      "The train leaves at 9:40.",
    ]);

    const idOf = (work: Work) => requests.of(work)[0]!.id;
    expect(rows.has([idOf(other)])).toBeTrue();
    expect(rows.has([idOf(ask())])).toBeFalse();
  });

  test("takes the alert for an earlier result down once there is a newer one", () => {
    const { ask, save, rows, ledger } = inbox();
    const delivery = new PhoneInboxDelivery({
      database: ledger.database,
      store: ledger.phoneErrands,
      recipients: () => [{ deviceId: "phone", token: null }],
      newest: (items) => rows.newest(items),
    });
    onCleanup(() => delivery.close());
    const alerts = () => {
      const { current, items } = delivery.pending("phone");
      expect(current).toHaveLength(items.length);
      return items.map(({ itemId }) => itemId);
    };
    const task = ask();
    const first = save(task, "17", "The charger is in the red bag.");
    expect(alerts()).toEqual([first.itemId]);
    clock(20);
    const second = save(task, "workers", "It is in the shed after all.");
    expect(alerts()).toEqual([second.itemId]);
  });

  test("is read and removed by the row, but for what came after it", () => {
    const { ask, save, settle, rows, all, items } = inbox();
    const task = ask();
    const card = settle(save(task, "card:1", "May I?", { status: "needs_decision" }), "acted");
    const first = save(task, "17", "The charger is in the red bag.");
    clock(20);
    const second = save(task, "workers", "It is in the shed after all.");
    const seen = all();
    expect(seen[0]!.row.itemId).toBe(second.itemId);
    clock(25);
    const third = save(task, "18", "Alex has it.");
    const states = () =>
      Object.fromEntries(items().map(({ itemId, state }) => [itemId, state] as const));

    expect(rows.read(second.itemId, all())).toBeTrue();
    expect(states()).toEqual({
      [card.itemId]: "acted",
      [first.itemId]: "read",
      [second.itemId]: "read",
      [third.itemId]: "unread",
    });
    rows.remove(second.itemId, all());
    expect(Object.keys(states())).toEqual([third.itemId]);
    expect(rows.read(second.itemId, all())).toBeFalse();
  });

  test("stays an item that every app can read, however much came of a request", () => {
    const { ask, save, shown } = inbox();
    const task = ask();
    for (let count = 1; count <= 40; count++) {
      clock(count);
      save(task, `${count}`, `Result ${count}`);
    }
    const [row, ...others] = shown();
    expect(others).toEqual([]);
    expect(PhoneInboxItemSchema.parse(row)).toEqual(row!);
    expect(row!.summary.match(/^Result \d+$/gm)).toHaveLength(40);
  });

  test("leads to the row from the notification of anything that it stands for", () => {
    const { ask, save, shown } = inbox();
    const task = ask();
    const first = save(task, "17", "The charger is in the red bag.");
    clock(20);
    const second = save(task, "workers", "It is in the shed after all.");
    const other = save(ask(), "18", "The train leaves at 9:40.");
    const found = ({ itemId }: PhoneInboxItem) => inboxRowOf(shown(), itemId)?.itemId;
    expect([first, second, other].map(found)).toEqual([second.itemId, second.itemId, other.itemId]);
    expect(inboxRowOf(shown(), "gone")).toBeUndefined();
  });
});
