import { beforeEach, describe, expect, test } from "bun:test";
import {
  cardItemKey,
  inboxEntries,
  inboxRef,
  inboxRowOf,
  isUnreadEntry,
  PhoneInboxItemSchema,
  type PhoneInboxItem,
  PHONE_INBOX_SUMMARY_MAX,
} from "@overseer/protocol";
import { InboxRows } from "./inbox-rows.ts";
import { JOB_TEXT_MAX, saveJobItem, saveJobPages } from "./job-items.ts";
import { linkWork } from "./main-conversation.ts";
import { startSession } from "./main-conversation-fixture.ts";
import { PhoneInboxDelivery } from "./phone-inbox-delivery.ts";
import type { Work } from "./request-work.ts";
import { noteGone, noteMade, noteReceipt, noteWork } from "./requests.ts";
import { clock, onCleanup, SESSION, useRequests, world } from "./requests-fixture.ts";
import { closeCodingQuestions, saveCodingEnd, saveCodingQuestion } from "./worker-jobs.ts";

useRequests();
beforeEach(() => void clock(0));

const NOW = "**As it is now**";

const SET = "Your reminder “Water the basil” is set for Saturday, 3 January 2099 at 18:00 (UTC).";
const NOON = "**Monday, 3 May 2027 at 14:00**";
/** What a draft to Alex says. */
const written = (text: string) =>
  ({
    kind: "message",
    app: "WhatsApp",
    sender: null,
    recipient: { name: "Alex", number: null },
    text,
    attachments: [],
    hiddenCharacters: false,
  }) as never;
const at = (minutes: number) =>
  new Date(Date.parse("2027-05-03T12:00:00.000Z") + minutes * 60_000).toISOString();
const cardKey = (id: string) => cardItemKey({ taskId: "", cardId: id }).slice("job::".length);

function inbox(appName?: (plugin: string) => string | undefined) {
  const made = world();
  const { ledger } = made;
  const { phoneErrands } = ledger;
  const rows = new InboxRows({ ledger, timeZone: () => "Europe/Madrid", appName });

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
    /** What the app shows as one entry each: what stands on top of it, and what below that. */
    entries: () =>
      inboxEntries(all().map(({ row }) => row)).map(({ item, below }) =>
        below ? [item.summary, below.summary] : [item.summary],
      ),
    /** What each device is alerted to, and with which item. */
    alerts() {
      const delivery = new PhoneInboxDelivery({
        database: ledger.database,
        store: phoneErrands,
        recipients: () => [{ deviceId: "phone", token: null }],
        rowsFor: () => all().map(({ row }) => row),
      });
      onCleanup(() => delivery.close());
      const { current, items: alerting } = delivery.pending("phone");
      expect(current).toHaveLength(alerting.length);
      return alerting;
    },
  };
}

/** With a request whose coding job can fail. */
const failing = () => {
  const made = inbox();
  const task = made.ask();
  made.code("codes", task);
  const job = made.database
    .query<Parameters<typeof saveCodingEnd>[1], []>("SELECT * FROM coding_worker_jobs")
    .get()!;
  const fail = () => {
    saveCodingEnd(made.ledger, job, { status: "failed", latest: "The build broke." });
    return made.items().find(({ dedupeKey }) => dedupeKey.startsWith("coding:"))!;
  };
  const upgrade = (item: PhoneInboxItem) =>
    made.ledger.phoneErrands.upsertInboxItem({ ...item, priority: "high" });
  return { ...made, task, fail, upgrade };
};

/** With a request that has two results and a card that is over, as a device shows them. */
const opened = () => {
  const made = inbox();
  const { ask, save, settle, all, items } = made;
  const task = ask();
  const question = { status: "needs_decision" } as const;
  const card = settle(save(task, "card:1", "May I?", question), "acted");
  const first = save(task, "17", "The charger is in the red bag.");
  clock(20);
  const second = save(task, "workers", "It is in the shed after all.", { priority: "normal" });
  const [{ row }] = all() as [ReturnType<typeof all>[number]];
  expect(inboxRef(row)).toStartWith(`${row.itemId}?also=`);
  const stateOf = ({ itemId }: PhoneInboxItem) =>
    items().find((item) => item.itemId === itemId)?.state;
  return { ...made, task, ref: inboxRef(row), first, second, card, stateOf };
};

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

  test("goes by when things happened, and not by what is loud, read or saved late", () => {
    const { ask, save, settle, shown, alerts } = inbox();
    const task = ask();
    const loud = save(task, "17", "The charger is in the red bag.");
    clock(20);
    const quiet = save(task, "workers", "It is in the shed after all.", { priority: "normal" });
    clock(25);
    const happenedAt = "2027-05-03T11:50:00.000Z";
    save(task, "16", "I am looking for it.", { happenedAt, priority: "normal" });
    const texts = [
      "It is in the shed after all.",
      `${NOON}\n\nThe charger is in the red bag.`,
      "**Monday, 3 May 2027 at 13:50**\n\nI am looking for it.",
    ];
    expect(shown()).toMatchObject([{ summary: texts.join("\n\n"), state: "unread" }]);
    // The quiet one alerts nobody, and does not take the alert of the other one away.
    expect(shown()[0]).toMatchObject({ itemId: loud.itemId, priority: "high" });
    expect(alerts()).toMatchObject([{ itemId: loud.itemId }]);

    settle(loud);
    expect(shown()).toMatchObject([
      { itemId: quiet.itemId, state: "unread", priority: "normal", summary: texts.join("\n\n") },
    ]);
    expect(shown()[0]).not.toHaveProperty("reviewedAt");
    expect(alerts()).toEqual([]);
  });

  test("never has on top what was found out of date, unless it is all that there is", () => {
    const { ask, save, settle, shown } = inbox();
    const task = ask();
    save(task, "17", "Tuesday is free.");
    clock(5);
    settle(save(task, "workers:aside", "Wednesday is free.", { priority: "normal" }));
    expect(shown()).toMatchObject([
      {
        summary: "Tuesday is free.\n\n**Monday, 3 May 2027 at 14:05**\n\nWednesday is free.",
        state: "unread",
      },
    ]);
    const other = ask();
    for (const [minute, text] of ["The water is on.", "The water is off."].entries()) {
      clock(6 + minute);
      settle(save(other, `${minute}:aside`, text, { priority: "normal" }));
    }
    expect(shown().map(({ summary }) => summary)).toContain(
      "The water is off.\n\n**Monday, 3 May 2027 at 14:06**\n\nThe water is on.",
    );
  });

  test("keeps on top what she still asks them in words, until the request goes on", () => {
    const { ask, save, database, requests, shown } = inbox();
    const task = ask();
    save(task, "17", "Which hotel?", { status: "needs_decision" });
    clock(5);
    save(task, "workers", "The Alba has a pool.");
    expect(shown()).toMatchObject([
      { summary: expect.stringMatching(/^Which hotel\?/), job: { status: "needs_decision" } },
    ]);
    clock(9);
    noteReceipt(database, requests.of(task)[0]!.id, "change", { to: task, turn: "said" });
    expect(shown()).toMatchObject([
      { summary: expect.stringMatching(/^The Alba has a pool\./), job: { status: "finished" } },
    ]);
  });

  describe("of a request whose coding job failed", () => {
    const BROKE = expect.stringMatching(/^The coding job failed\.\n\nThe build broke\./);

    test("says so, though the text before it was louder", () => {
      const { task, fail, finish, save, shown } = failing();
      finish(task, "I started it");
      save(task, "17", "I started a coding job on it.");
      clock(10);
      fail();
      expect(shown()).toMatchObject([
        { summary: BROKE, job: { status: "failed" }, state: "unread", priority: "high" },
      ]);
    });

    test("says so, though the text from before it was saved after it", () => {
      const { task, fail, upgrade, finish, save, shown, alerts } = failing();
      finish(task, "I started it");
      const happenedAt = new Date().toISOString();
      clock(1);
      const failure = upgrade(fail());
      clock(2);
      save(task, "17", "I started a coding job on it.", { happenedAt });
      expect(shown()).toMatchObject([{ summary: BROKE, job: { status: "failed" } }]);
      expect(alerts()).toMatchObject([{ itemId: failure.itemId, job: "failed" }]);
    });

    test("says so, though the answer was written after it by somebody who had not heard", () => {
      const { task, fail, upgrade, finish, save, shown, alerts } = failing();
      clock(1);
      upgrade(fail());
      clock(2);
      finish(task, "I started it");
      const answer = save(task, "17", "I started a coding job on it.");
      expect(shown()).toMatchObject([
        {
          summary: BROKE,
          job: { status: "failed" },
          lockScreenSummary: "A job could not be finished.",
        },
      ]);
      expect(alerts()).toMatchObject([{ itemId: answer.itemId, job: "failed" }]);
    });

    test("does not call an answer finished, though the failure itself is gone", () => {
      const { task, fail, finish, save, shown, ledger } = failing();
      finish(task, "I started it");
      save(task, "17", "I started a coding job on it.");
      clock(1);
      ledger.phoneErrands.removeInboxItem(fail().itemId);
      expect(shown()).toMatchObject([
        {
          summary: "I started a coding job on it.",
          job: { status: "failed" },
          lockScreenSummary: "A job could not be finished.",
        },
      ]);
      // How it went on may not be for everybody who sees the answer.
      expect(shown(false)).toMatchObject([{ job: { status: "finished" } }]);
    });
  });

  test("shows a reminder as it is now, and not as it was when she told of it", () => {
    const { ask, save, remind, ledger, shown } = inbox();
    const task = ask();
    const reminder = remind(task);
    save(task, "17", "I will remind you on Saturday at seven.");
    expect(shown()[0]!.summary).toBe(
      [NOW, SET, "**Monday, 3 May 2027 at 14:00**", "I will remind you on Saturday at seven."].join(
        "\n\n",
      ),
    );

    ledger.reminders.update(
      reminder.id,
      { revision: 1, dueAt: Date.parse("2099-01-03T17:30:00Z") },
      Date.now(),
    );
    expect(shown()[0]!.summary).toContain("at 17:30 (UTC).");
    expect(shown()[0]!.summary).not.toContain("18:00");

    ledger.reminders.update(reminder.id, { revision: 2, enabled: false }, Date.now());
    expect(shown()[0]!.summary).toContain("Your reminder “Water the basil” is paused.");
  });

  test("says that in the language of the conversation", () => {
    const { ledger, ask, save, remind, shown } = inbox();
    startSession(ledger, "in-spanish", { persona: "marta" });
    const task = ask({ sessionId: "in-spanish" });
    remind(task);
    save(task, "17", "Te aviso el sábado.", { sessionId: "in-spanish" });
    expect(shown()[0]!.summary).toBe(
      [
        "**Así está ahora**",
        "Tu recordatorio «Water the basil» está puesto para el sábado, 3 de enero de 2099, 18:00 (UTC).",
        "**lunes, 3 de mayo de 2027, 14:00**",
        "Te aviso el sábado.",
      ].join("\n\n"),
    );
  });

  test("does not repeat what the answer says already", () => {
    const { ask, save, remind, shown } = inbox();
    const task = ask();
    remind(task);
    const text = `Done.\n\n${SET}`;
    save(task, "17", text);
    expect(shown()[0]!.summary).toBe(text);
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
    const message = written("See you at nine.\nBring the charger.");
    noteMade(database, task, { ...draft, message });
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

  test("puts a card that waits for the owner on top of its request until it is over", () => {
    const { ask, save, settle, entries, all } = inbox();
    const task = ask();
    save(task, "17", "I have written to Alex.");
    clock(5);
    const question = { status: "needs_decision" } as const;
    const card = save(task, cardKey("asked-owner:1"), "Which of the two?", question);
    expect(entries()).toEqual([["Which of the two?", `${NOON}\n\nI have written to Alex.`]]);
    // It is still there for what alerts to it or answers it.
    expect(all()[0]!.row).toEqual({ ...card, deepLink: expect.any(String) });

    settle(card, "acted");
    const [{ row, items }, ...others] = all() as [ReturnType<typeof all>[number]];
    expect(others).toEqual([]);
    expect(row.summary).toBe("I have written to Alex.");
    expect(items.map(({ itemId }) => itemId)).toContain(card.itemId);
  });

  test("does the same with a question of a coding job", () => {
    const { ask, code, ledger, database, finish, shown, entries } = inbox();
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
    expect(entries()).toEqual([["Which color?", expect.stringContaining("The build broke.")]]);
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

  test("gives each question of a request an answer of its own", () => {
    const { ask, save, settle, entries } = inbox();
    const question = { status: "needs_decision" } as const;
    const [task, other] = [ask(), ask()];
    save(other, cardKey("3"), "Is that all?", question);
    expect(entries()).toEqual([["Is that all?"]]);

    const first = save(task, cardKey("1"), "Which of the two?", question);
    clock(1);
    const second = save(task, cardKey("2"), "May I send it?", question);
    clock(2);
    save(task, "17", "I have written to Alex.");
    const result = "**Monday, 3 May 2027 at 14:02**\n\nI have written to Alex.";
    expect(entries().toSorted()).toEqual([
      ["Is that all?"],
      ["May I send it?", result],
      ["Which of the two?"],
    ]);
    settle(second, "acted");
    expect(entries().toSorted()).toEqual([["Is that all?"], ["Which of the two?", result]]);
    settle(first, "acted");
    expect(entries().toSorted()).toEqual([["I have written to Alex."], ["Is that all?"]]);
  });

  test("counts a question as unread as long as something below it is", () => {
    const { ask, save, settle, rows, all, shown } = inbox();
    const task = ask();
    const isUnread = () => inboxEntries(shown()).map(isUnreadEntry);
    const card = save(task, cardKey("1"), "Which?", { status: "needs_decision" });
    clock(1);
    const result = save(task, "17", "I have written to Alex.");
    settle(card);
    expect(isUnread()).toEqual([true]);
    expect(rows.read(result.itemId, all())).toBeTrue();
    expect(isUnread()).toEqual([false]);
  });

  test("calls an app by the name that people know, if there is one", () => {
    const names = new Map([["google-mail", "Gmail"]]);
    const { ask, save, database, shown } = inbox((plugin) => names.get(plugin));
    const task = ask();
    noteMade(database, task, { kind: "draft", plugin: "google-mail", id: "1" });
    noteMade(database, task, { kind: "draft", plugin: "work-mail", id: "2" });
    save(task, "17", "Done.");
    const [{ summary }] = shown() as [PhoneInboxItem];
    expect(summary).toContain("A draft is saved in Gmail.");
    expect(summary).toContain("A draft is saved in work mail.");
  });

  test("still says how things are now beside a text that is as long as one can be", () => {
    const { ask, save, remind, database, shown } = inbox();
    const task = ask();
    remind(task);
    const text = "a word ".repeat(JOB_TEXT_MAX / 10);
    noteMade(database, task, { kind: "draft", plugin: "mail", id: "1", message: written(text) });
    save(task, "17", "x".repeat(JOB_TEXT_MAX));
    // The draft is in its app, so its line is enough where its text has no room.
    expect(shown()[0]!.summary).toBe(
      [
        NOW,
        SET,
        "A draft to Alex is saved in mail. It has not been sent.",
        NOON,
        "x".repeat(JOB_TEXT_MAX),
      ].join("\n\n"),
    );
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
    const { ask, save, alerts, items, rows, requests } = inbox();
    const [task, other] = [ask(), ask()];
    save(task, "17", "The charger is in the red bag.");
    save(other, "18", "The train leaves at 9:40.");
    clock(20);
    save(task, "workers", "It is in the shed after all.");
    clock(25);
    // One that alerts nobody does not take its place.
    save(task, "19", "Good luck!", { priority: "normal" });
    const ids = alerts().map(({ itemId }) => itemId);
    expect(items().flatMap(({ itemId, summary }) => (ids.includes(itemId) ? summary : []))).toEqual(
      expect.arrayContaining(["It is in the shed after all.", "The train leaves at 9:40."]),
    );
    expect(ids).toHaveLength(2);

    const idOf = (work: Work) => requests.of(work)[0]!.id;
    expect(rows.has([idOf(other)])).toBeTrue();
    expect(rows.has([idOf(ask())])).toBeFalse();
  });

  test("takes the alert for an earlier result down once there is a newer one", () => {
    const { ask, save, settle, alerts } = inbox();
    const task = ask();
    const first = save(task, "17", "The charger is in the red bag.", { priority: "critical" });
    expect(alerts()).toMatchObject([{ itemId: first.itemId, priority: "critical" }]);
    clock(20);
    const second = save(task, "workers", "It is in the shed after all.");
    // Whatever else is unread there is as urgent as before.
    expect(alerts()).toMatchObject([{ itemId: second.itemId, priority: "critical" }]);
    settle(first);
    expect(alerts()).toMatchObject([{ itemId: second.itemId, priority: "high" }]);
    // They know the newest, so what is older brings no alert of its own back.
    settle(second);
    save(task, "18", "I am looking for it.", { happenedAt: first.createdAt });
    expect(alerts()).toEqual([]);
  });

  test("alerts to another result beside one that has pages", () => {
    const { ask, save, ledger, shown, alerts } = inbox();
    const task = ask();
    const other = save(task, "17", "The charger is in the red bag.");
    clock(10);
    const [page] = saveJobPages(ledger.phoneErrands, {
      sessionId: SESSION,
      dedupeKey: `job:${task.id}:workers`,
      title: "A long list",
      text: "a word ".repeat(PHONE_INBOX_SUMMARY_MAX / 5),
    });
    expect(shown()).toHaveLength(3);
    expect(alerts().map(({ itemId }) => itemId)).toEqual(
      expect.arrayContaining([page!.itemId, other.itemId]),
    );
  });

  describe("is read and removed by what a device showed, and not by what is there by now", () => {
    test("with all of it, also what is newer and quiet", () => {
      const { rows, all, ref, first, second, card, stateOf, shown } = opened();
      expect(rows.read(ref, all())).toBeTrue();
      expect([first, second, card].map(stateOf)).toEqual(["read", "read", "acted"]);
      expect(shown()).toMatchObject([{ state: "read" }]);
      rows.remove(ref, all());
      expect(shown()).toEqual([]);
      expect(rows.read(ref, all())).toBeFalse();
    });

    test.each(["unread", "read"] as const)("without something %s that came after it", (state) => {
      const { rows, all, ref, task, save, settle, first, second, stateOf, items } = opened();
      clock(25);
      const late = save(task, "18:aside", "Alex has it.", { happenedAt: first.createdAt });
      if (state === "read") settle(late);
      rows.read(ref, all());
      expect([first, second, late].map(stateOf)).toEqual(["read", "read", state]);
      rows.remove(ref, all());
      expect(items().map(({ itemId }) => itemId)).toEqual([late.itemId]);
    });

    test("with what a longer result has pushed into a row of its own since", () => {
      const { rows, all, ask, save, shown, items } = inbox();
      const task = ask();
      const [long, other] = ["lime ", "plum "].map((word) =>
        word.repeat(PHONE_INBOX_SUMMARY_MAX / 10),
      ) as [string, string];
      save(task, "17", long);
      clock(20);
      save(task, "workers", "It is in the shed after all.");
      const [{ row }] = all() as [ReturnType<typeof all>[number]];
      clock(25);
      const late = save(task, "18", other);
      expect(shown()).toHaveLength(2);
      rows.remove(inboxRef(row), all());
      expect(items()).toEqual([late]);
    });

    test("and what an older app names is that one item", () => {
      const { rows, all, first, second, stateOf, shown } = opened();
      expect(rows.read(second.itemId, all())).toBeTrue();
      expect([first, second].map(stateOf)).toEqual(["unread", "read"]);
      // The row is unread for as long as any of it is.
      const [row] = shown();
      expect(row).toMatchObject({ itemId: first.itemId, state: "unread", priority: "high" });
      expect(row).not.toHaveProperty("reviewedAt");
    });

    test("also when what it was named after is gone", () => {
      const { rows, all, ref, first, second, stateOf } = opened();
      rows.remove(first.itemId, all());
      expect(rows.read(ref, all())).toBeTrue();
      expect(stateOf(second)).toBe("read");
    });
  });

  test("goes as a whole, so that nothing out of date outlives what replaced it", () => {
    const { ask, save, settle, rows, all, shown, items, ledger } = inbox();
    const task = ask();
    const DAY = 24 * 60;
    settle(save(task, "workers:aside", "Wednesday is free.", { priority: "normal" }));
    clock(1);
    save(task, "17", "Tuesday is free.");
    // It stays unread for three days, and what is below it stays with it.
    expect(items().map(({ expiresAt }) => expiresAt)).toEqual([at(3 * DAY + 1), at(3 * DAY + 1)]);
    clock(60);
    rows.read(inboxRef(shown()[0]!), all());
    expect(items().map(({ expiresAt }) => expiresAt)).toEqual([at(DAY + 60), at(DAY + 60)]);
    ledger.phoneErrands.purgeExpiredInboxItems(at(DAY + 59));
    expect(items()).toHaveLength(2);
    ledger.phoneErrands.purgeExpiredInboxItems(at(DAY + 60));
    expect(items()).toEqual([]);
  });

  test("stays an item that every app can read, however much came of a request", () => {
    const { ask, save, shown } = inbox();
    const task = ask();
    const saved = Array.from({ length: 40 }, (_, count) => {
      clock(count);
      return save(task, `${count}`, `Result ${count}`);
    });
    // A row holds as many as its link can name, and the older ones stand below it by themselves.
    const [row, ...others] = shown();
    expect(PhoneInboxItemSchema.parse(row)).toEqual(row!);
    const held = saved.filter(({ itemId }) => inboxRowOf([row!], itemId));
    expect(held).toEqual(saved.slice(-held.length));
    expect(row!.summary.match(/^Result \d+$/gm)).toHaveLength(held.length);
    expect(held.length).toBeGreaterThan(20);
    expect(held.length + others.length).toBe(saved.length);
  });

  test("stays such an item, however many cards of a request are over", () => {
    const { ask, save, settle, shown } = inbox();
    const task = ask();
    for (let card = 0; card < 40; card += 1) settle(save(task, `card:${card}`, "May I?"), "acted");
    const answer = save(task, "17", "It is sent.");
    const row = shown().find(({ itemId }) => itemId === answer.itemId)!;
    expect(PhoneInboxItemSchema.parse(row)).toEqual(row);
    expect(row.deepLink).toContain("?also=");
  });

  test("leads to the row from the notification of a question that is over", () => {
    const { ask, save, settle, shown } = inbox();
    const task = ask();
    const card = save(task, cardKey("send"), "Shall I send it?", { status: "needs_decision" });
    const answer = save(task, "17", "It is sent.");
    expect(inboxRowOf(shown(), card.itemId)?.itemId).toBe(card.itemId);
    settle(card, "acted");
    expect(inboxRowOf(shown(), card.itemId)?.itemId).toBe(answer.itemId);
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
